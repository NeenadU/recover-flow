import math
import re
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, List, Optional, Tuple

from .api_client import ApiClientError, RecoverFlowApiClient
from .checkpoint_manager import CheckpointManager
from .company_detector import CompanyDetector, TallyCompany
from .config import AgentConfig
from .data_extractor import TallyDataExtractor
from .data_transformer import TallyDataTransformer, normalize_tally_date
from .retry_manager import NonRetryableError, RetryManager

SAFE_SYNC_FAILED_MESSAGE = "Tally sync failed. Check local agent logs for details."
_PERMANENT_RECONCILIATION_ERROR_CODES = frozenset({
    "INVALID_REQUEST",
    "INVALID_RECORD",
    "BALANCE_NOT_REGISTERED",
    "BALANCE_RECORD_MISMATCH",
    "CUSTOMER_MAPPING_MISSING",
    "CUSTOMER_MAPPING_CHANGED",
    "CUSTOMER_NOT_FOUND",
    "RECONCILIATION_INCOMPLETE",
    "SYNC_RUN_NOT_ACTIVE",
    "ENTITY_BATCH_FAILED",
    "TALLY_COMPANY_UNBOUND",
    "TALLY_COMPANY_MISMATCH",
})
_TRANSIENT_RECONCILIATION_ERROR_CODES = frozenset({
    "TRANSIENT_PROCESSING_ERROR",
    "TRANSIENT_FINALIZATION_ERROR",
})


def _customer_balance_batches(
    records: List[Dict[str, Any]],
    configured_batch_size: int,
) -> List[Tuple[List[Dict[str, Any]], bool]]:
    batch_size = min(max(1, configured_batch_size), 500)
    batches = [
        records[index : index + batch_size]
        for index in range(0, len(records), batch_size)
    ] or [[]]
    return [
        (batch, index == len(batches) - 1)
        for index, batch in enumerate(batches)
    ]


def _validate_customer_balance_response(
    response: Any,
    final_batch: bool,
) -> Dict[str, Any]:
    if not isinstance(response, dict):
        raise NonRetryableError("Malformed customer balance reconciliation response")

    count_fields = ("processed", "matched", "mismatched", "resolved", "failed")
    errors = response.get("errors")
    if (
        not isinstance(response.get("ok"), bool)
        or any(
            not isinstance(response.get(field), int)
            or isinstance(response.get(field), bool)
            or response[field] < 0
            for field in count_fields
        )
        or not isinstance(errors, list)
        or not isinstance(response.get("reconciliation_completed"), bool)
    ):
        raise NonRetryableError("Malformed customer balance reconciliation response")

    failed = response["failed"]
    if response["ok"] is True:
        if failed != 0 or errors:
            raise NonRetryableError("Malformed customer balance reconciliation response")
        if final_batch and response["reconciliation_completed"] is not True:
            raise NonRetryableError(
                "Server did not confirm final customer balance reconciliation"
            )
        if not final_batch and response["reconciliation_completed"] is not False:
            raise NonRetryableError(
                "Server unexpectedly completed reconciliation before the final batch"
            )
        return response

    if failed == 0 or not errors or response["reconciliation_completed"]:
        raise NonRetryableError("Malformed customer balance reconciliation response")

    error_codes = []
    for error in errors:
        if (
            not isinstance(error, dict)
            or not isinstance(error.get("code"), str)
            or not isinstance(error.get("message"), str)
        ):
            raise NonRetryableError("Malformed customer balance reconciliation error")
        error_codes.append(error["code"])

    if any(code in _PERMANENT_RECONCILIATION_ERROR_CODES for code in error_codes):
        raise NonRetryableError("Customer balance reconciliation rejected the request")

    if any(code not in _TRANSIENT_RECONCILIATION_ERROR_CODES for code in error_codes):
        raise NonRetryableError("Unknown customer balance reconciliation error code")

    raise ApiClientError("Customer balance reconciliation batch reported failure")


def _retry_customer_balance_batch(
    reconcile_call: Callable[[], Any],
    retry_manager: RetryManager,
    logger,
    operation_name: str,
    final_batch: bool,
) -> Dict[str, Any]:
    def send_and_validate() -> Dict[str, Any]:
        response = reconcile_call()
        return _validate_customer_balance_response(response, final_batch)

    return retry_manager.execute(
        send_and_validate,
        retry_exceptions=(ApiClientError,),
        logger=logger,
        operation_name=operation_name,
    )


class SyncEngine:
    """Orchestrates initial & incremental TallyPrime -> RecoverFlow sync with checkpoints and retries."""

    def __init__(
        self,
        config: AgentConfig,
        tally_client,
        api_client: RecoverFlowApiClient,
        checkpoint_manager: CheckpointManager,
        logger,
    ):
        self.config = config
        self.tally_client = tally_client
        self.api_client = api_client
        self.checkpoints = checkpoint_manager
        self.logger = logger
        self.retry_manager = RetryManager(
            max_retries=config.max_retries,
            base_delay_seconds=config.retry_base_delay_seconds,
        )
        self.detector = CompanyDetector(tally_client)
        self.extractor = TallyDataExtractor(tally_client, customer_groups=config.customer_ledger_groups)
        self.transformer = TallyDataTransformer()

    def _chunk(self, items: List[Dict[str, Any]]) -> List[List[Dict[str, Any]]]:
        size = max(1, self.config.batch_size)
        return [items[i : i + size] for i in range(0, len(items), size)]

    def _compute_from_date(self, checkpoint_date: Optional[str]) -> Optional[str]:
        if not checkpoint_date:
            return None
        try:
            dt = datetime.strptime(checkpoint_date, "%Y-%m-%d") - timedelta(days=self.config.overlap_days)
            return dt.strftime("%Y%m%d")
        except ValueError:
            return None

    def _push_with_retry_and_recovery(
        self,
        sync_log_id: str,
        company_id: str,
        entity_type: str,
        records: List[Dict[str, Any]],
        checkpoint_val: Optional[str],
    ) -> Dict[str, int]:
        totals = {"processed": 0, "created": 0, "updated": 0, "failed": 0, "deferred": 0}
        if not records:
            return totals

        batches = self._chunk(records)
        all_batches_ok = True
        has_deferred = False

        for idx, batch in enumerate(batches):
            is_last = idx == len(batches) - 1
            batch_ckpt = checkpoint_val if (is_last and all_batches_ok and not has_deferred) else None
            try:
                resp = self.retry_manager.execute(
                    lambda b=batch, c=batch_ckpt: self.api_client.push_batch(
                        sync_log_id=sync_log_id,
                        external_company_id=company_id,
                        entity_type=entity_type,
                        records=b,
                        checkpoint=c,
                    ),
                    retry_exceptions=(ApiClientError,),
                    logger=self.logger,
                    operation_name=f"push_{entity_type}_batch_{idx + 1}",
                )
                totals["processed"] += int(resp.get("processed", len(batch)))
                totals["created"] += int(resp.get("created", 0))
                totals["updated"] += int(resp.get("updated", 0))
                totals["failed"] += int(resp.get("failed", 0))
                batch_deferred = int(resp.get("deferred", 0))
                totals["deferred"] += batch_deferred
                if batch_deferred > 0:
                    has_deferred = True
            except NonRetryableError:
                raise
            except Exception as exc:
                all_batches_ok = False
                totals["failed"] += len(batch)
                self.logger.error(f"Persisting failed batch for retry ({entity_type}): {exc}")
                self.checkpoints.enqueue_failed_batch(company_id, entity_type, batch, str(exc))

        if all_batches_ok and not has_deferred and checkpoint_val:
            self.checkpoints.set_checkpoint(company_id, entity_type, checkpoint_val)

        return totals

    def _replay_pending_batches(self, sync_log_id: str, company_id: str) -> Dict[str, Any]:
        stats: Dict[str, Any] = {
            "processed": 0,
            "created": 0,
            "updated": 0,
            "failed": 0,
            "replayed_batches": 0,
            "failed_batches": 0,
            "failed_entities": [],
        }
        pending = self.checkpoints.list_pending_batches(company_id)
        for item in pending:
            records = item.get("records") or []
            entity_type = str(item.get("entity_type") or "")
            try:
                resp = self.api_client.push_batch(
                    sync_log_id=sync_log_id,
                    external_company_id=company_id,
                    entity_type=entity_type,
                    records=records,
                )
                batch_failed = int(resp.get("failed", 0)) if isinstance(resp, dict) else 0
                batch_ok = not (isinstance(resp, dict) and resp.get("ok") is False)
                processed_count = (
                    int(resp.get("processed", len(records)))
                    if isinstance(resp, dict)
                    else len(records)
                )
                created_count = int(resp.get("created", 0)) if isinstance(resp, dict) else 0
                updated_count = int(resp.get("updated", 0)) if isinstance(resp, dict) else 0

                stats["processed"] += processed_count
                stats["created"] += created_count
                stats["updated"] += updated_count

                if not batch_ok or batch_failed > 0:
                    err_msg = f"Replay batch #{item['id']} ({entity_type}) reported {batch_failed or 'batch'} failure(s)"
                    self.checkpoints.increment_batch_attempt(item["id"], err_msg)
                    stats["failed"] += batch_failed if batch_failed > 0 else max(1, len(records))
                    stats["failed_batches"] += 1
                    if entity_type not in stats["failed_entities"]:
                        stats["failed_entities"].append(entity_type)
                    self.logger.warning(err_msg)
                else:
                    self.checkpoints.mark_batch_succeeded(item["id"])
                    stats["replayed_batches"] += 1
                    self.logger.info(f"Replayed failed batch #{item['id']} ({entity_type})")
            except NonRetryableError:
                raise
            except Exception as exc:
                self.checkpoints.increment_batch_attempt(item["id"], str(exc))
                stats["processed"] += len(records)
                stats["failed"] += max(1, len(records))
                stats["failed_batches"] += 1
                if entity_type not in stats["failed_entities"]:
                    stats["failed_entities"].append(entity_type)
                self.logger.warning(f"Failed to replay batch #{item['id']}: {exc}")

        return stats

    def run_sync(self, sync_type: str = "incremental") -> Dict[str, Any]:
        # 1. Verify backend binding & active Tally company
        if not self.config.bound_company_id and not self.config.bound_company_name:
            try:
                hb = self.api_client.send_heartbeat()
                if hb.get("external_company_id"):
                    self.config.bound_company_id = str(hb["external_company_id"])
                    self.config.bound_company_name = str(hb.get("external_company_name") or "")
            except Exception as exc:
                self.logger.warning(f"Heartbeat pre-check skipped: {exc}")

        companies = self.detector.list_companies()
        if companies:
            try:
                self.api_client.report_companies([c.to_dict() for c in companies])
            except Exception as exc:
                self.logger.warning(f"Unable to report Tally companies to backend: {exc}")

        company: TallyCompany = self.detector.verify_company(
            bound_company_id=self.config.bound_company_id or None,
            bound_company_name=self.config.bound_company_name or None,
        )

        run_info = self.api_client.start_sync_run(
            external_company_id=company.id,
            external_company_name=company.name,
            sync_type=sync_type,
        )
        sync_log_id = str(run_info["sync_log_id"])

        try:
            # 2. Replay any previously failed batches first
            replay_stats = self._replay_pending_batches(sync_log_id, company.id)
            failed_replay_entities = set(replay_stats["failed_entities"])
            has_unknown_replay_failure = any(
                e not in ("ledgers", "sales_vouchers", "receipt_vouchers")
                for e in failed_replay_entities
            )

            # 3. Extract ledgers & bills outstanding
            raw_ledgers = self.extractor.fetch_ledgers(company.name)
            ledgers = [self.transformer.transform_ledger(l, company.starting_from) for l in raw_ledgers]
            ledger_guid_map = {
                l["name"].lower(): l["external_id"]
                for l in ledgers
                if l.get("name") and l.get("external_id")
            }

            raw_bills = self.extractor.fetch_bills_outstanding(company.name)
            bill_due_map: Dict[str, str] = {}
            for b in raw_bills:
                ref = str(b.get("bill_ref") or "").strip().lower()
                due = normalize_tally_date(b.get("due_date"))
                if ref and due:
                    bill_due_map[ref] = due

            # 4. Extract sales & receipt vouchers (with overlap window if incremental)
            sales_ckpt = self.checkpoints.get_checkpoint(company.id, "sales_vouchers") if sync_type == "incremental" else None
            rcpt_ckpt = self.checkpoints.get_checkpoint(company.id, "receipt_vouchers") if sync_type == "incremental" else None

            raw_sales = self.extractor.fetch_vouchers(
                "Sales",
                company_name=company.name,
                from_date=self._compute_from_date(sales_ckpt),
            )
            raw_receipts = self.extractor.fetch_vouchers(
                "Receipt",
                company_name=company.name,
                from_date=self._compute_from_date(rcpt_ckpt),
            )

            sales = [
                transformed
                for v in raw_sales
                if (transformed := self.transformer.transform_sales_voucher(v, bill_due_map, ledger_guid_map)) is not None
            ]
            receipts = [
                transformed
                for v in raw_receipts
                if (transformed := self.transformer.transform_receipt_voucher(v, ledger_guid_map)) is not None
            ]

            today_ymd = datetime.now(timezone.utc).strftime("%Y-%m-%d")
            is_full_reconcile = sync_type in ("initial", "reconciliation")
            ledger_ckpt_out = (
                None if ("ledgers" in failed_replay_entities or has_unknown_replay_failure) else today_ymd
            )
            sales_ckpt_out = (
                None
                if (is_full_reconcile or "sales_vouchers" in failed_replay_entities or has_unknown_replay_failure)
                else today_ymd
            )
            receipt_ckpt_out = (
                None
                if (is_full_reconcile or "receipt_vouchers" in failed_replay_entities or has_unknown_replay_failure)
                else today_ymd
            )
            ledger_stats = self._push_with_retry_and_recovery(
                sync_log_id, company.id, "ledgers", ledgers, ledger_ckpt_out
            )
            sales_stats = self._push_with_retry_and_recovery(
                sync_log_id,
                company.id,
                "sales_vouchers",
                sales,
                sales_ckpt_out,
            )
            receipt_stats = self._push_with_retry_and_recovery(
                sync_log_id,
                company.id,
                "receipt_vouchers",
                receipts,
                receipt_ckpt_out,
            )

            reconciliation_failed = False
            # On full initial/reconciliation scans, check for previously synced vouchers missing from Tally
            # and advance voucher checkpoints only after full reconciliation succeeds.
            if is_full_reconcile:
                if (
                    replay_stats["failed"] == 0
                    and replay_stats["failed_batches"] == 0
                    and sales_stats["failed"] == 0
                    and sales_stats.get("deferred", 0) == 0
                    and receipt_stats["failed"] == 0
                ):
                    try:
                        # Single combined server-side reconciliation processes both invoices and payments
                        # and persists both backend checkpoints atomically only after both succeed.
                        rec_resp = self.api_client.reconcile_missing(
                            sync_log_id,
                            company.id,
                            [s["external_id"] for s in sales],
                            [r["external_id"] for r in receipts],
                            checkpoint=today_ymd,
                            scan_complete=True,
                        )
                        if isinstance(rec_resp, dict) and rec_resp.get("ok") is False:
                            raise ApiClientError("Combined missing-voucher reconciliation reported failure")

                        self.checkpoints.set_checkpoint(company.id, "sales_vouchers", today_ymd)
                        self.checkpoints.set_checkpoint(company.id, "receipt_vouchers", today_ymd)
                    except NonRetryableError:
                        raise
                    except Exception as rec_exc:
                        reconciliation_failed = True
                        self.logger.error(f"Missing-voucher reconciliation failed: {rec_exc}")
                else:
                    reconciliation_failed = True
                    self.logger.error(
                        "Skipping missing-voucher reconciliation and withholding voucher checkpoints because batch failures occurred"
                    )

            # Compare customer closing balances only after all three entity batches have finished.
            # Replaying this action is safe: it upserts current mismatches and resolves matching ones.
            all_batches_succeeded = (
                replay_stats["failed"] == 0
                and replay_stats["failed_batches"] == 0
                and ledger_stats["failed"] == 0
                and sales_stats["failed"] == 0
                and receipt_stats["failed"] == 0
            )
            balance_records = []
            for ledger in ledgers:
                external_id = str(ledger.get("external_id") or "").strip()
                name = str(ledger.get("name") or external_id or "<unknown>")
                closing_balance = ledger.get("closing_balance")
                closing_direction = ledger.get("closing_direction")
                if (
                    not external_id
                    or not isinstance(closing_balance, (int, float))
                    or isinstance(closing_balance, bool)
                    or not math.isfinite(float(closing_balance))
                    or closing_balance < 0
                    or closing_direction not in ("debit", "credit")
                ):
                    raise ValueError(
                        f"Customer ledger '{name}' cannot be reconciled because its closing balance or external ID is invalid"
                    )
                balance_records.append({
                    "external_id": external_id,
                    "name": name,
                    "closing_balance": closing_balance,
                    "closing_direction": closing_direction,
                })

            if all_batches_succeeded:
                try:
                    # The Edge Function accepts at most 500 records per request.
                    balance_batches = _customer_balance_batches(
                        balance_records,
                        self.config.batch_size,
                    )
                    for batch_index, (balance_batch, final_batch) in enumerate(balance_batches):
                        _retry_customer_balance_batch(
                            lambda b=balance_batch, final=final_batch: self.api_client.reconcile_customer_balances(
                                sync_log_id=sync_log_id,
                                external_company_id=company.id,
                                records=b,
                                final_batch=final,
                            ),
                            self.retry_manager,
                            logger=self.logger,
                            operation_name=f"reconcile_customer_balances_batch_{batch_index + 1}",
                            final_batch=final_batch,
                        )
                except NonRetryableError:
                    raise
                except Exception as balance_exc:
                    reconciliation_failed = True
                    self.logger.error(f"Customer closing-balance reconciliation failed: {balance_exc}")
            elif not all_batches_succeeded:
                reconciliation_failed = True
                self.logger.error(
                    "Skipping customer closing-balance reconciliation because one or more entity batches failed"
                )

            remaining_pending = len(self.checkpoints.list_pending_batches(company.id))
            total_failed = (
                replay_stats["failed"]
                + ledger_stats["failed"]
                + sales_stats["failed"]
                + receipt_stats["failed"]
            )
            final_status = (
                "completed"
                if (
                    total_failed == 0
                    and replay_stats["failed_batches"] == 0
                    and not reconciliation_failed
                    and remaining_pending == 0
                )
                else "partial"
            )

            self.api_client.complete_sync_run(sync_log_id, status=final_status)
            return {
                "sync_log_id": sync_log_id,
                "company": company.name,
                "status": final_status,
                "pending_replay": replay_stats,
                "ledgers": ledger_stats,
                "sales_vouchers": sales_stats,
                "receipt_vouchers": receipt_stats,
                "reconciliation_failed": reconciliation_failed,
            }
        except Exception as sync_error:
            try:
                self.retry_manager.execute(
                    lambda: self.api_client.complete_sync_run(
                        sync_log_id,
                        status="failed",
                        error_message=SAFE_SYNC_FAILED_MESSAGE,
                    ),
                    retry_exceptions=(ApiClientError,),
                    logger=self.logger,
                    operation_name="complete_failed_sync_run",
                )
            except Exception as completion_error:
                self.logger.error(
                    f"Failed to finalize sync run {sync_log_id} after sync error "
                    f"{sync_error.__class__.__name__}: {completion_error}"
                )
            raise

    _GUID_COMPANY_PREFIX_RE = re.compile(
        r"^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-",
        re.IGNORECASE,
    )

    def _push_targeted_single_batch(
        self,
        sync_log_id: str,
        company_id: str,
        entity_type: str,
        record: Dict[str, Any],
    ) -> Dict[str, int]:
        resp = self.retry_manager.execute(
            lambda: self.api_client.push_batch(
                sync_log_id=sync_log_id,
                external_company_id=company_id,
                entity_type=entity_type,
                records=[record],
                checkpoint=None,
            ),
            retry_exceptions=(ApiClientError,),
            logger=self.logger,
            operation_name=f"targeted_push_{entity_type}",
        )
        failed = int(resp.get("failed", 0)) if isinstance(resp, dict) else 0
        ok = not (isinstance(resp, dict) and resp.get("ok") is False)
        if not ok or failed > 0:
            raise NonRetryableError(
                f"Targeted {entity_type} batch reported failure (failed={failed})"
            )
        return {
            "processed": int(resp.get("processed", 1)) if isinstance(resp, dict) else 1,
            "created": int(resp.get("created", 0)) if isinstance(resp, dict) else 0,
            "updated": int(resp.get("updated", 0)) if isinstance(resp, dict) else 0,
            "failed": failed,
        }

    def sync_sales_voucher(self, voucher_guid: str) -> Dict[str, Any]:
        """Targeted inbound sync for a single identified Tally Sales Voucher.

        Never replays pending batches, never fetches/imports Receipt Vouchers,
        never runs company-wide customer balance reconciliation, and never
        advances full-sync checkpoints.
        """
        clean_guid = (voucher_guid or "").strip()
        if not clean_guid:
            raise ValueError("voucher_guid is required for targeted Sales voucher sync")

        # 1. Require persisted Staging/backend company binding via heartbeat when unset.
        if not self.config.bound_company_id:
            hb = self.api_client.send_heartbeat()
            ext_company_id = str(hb.get("external_company_id") or "").strip()
            if not ext_company_id:
                raise NonRetryableError("Tally company binding is required before targeted sync")
            self.config.bound_company_id = ext_company_id
            self.config.bound_company_name = str(hb.get("external_company_name") or "").strip()

        # 2. Verify active TallyPrime company matches bound_company_id/name.
        company: TallyCompany = self.detector.verify_company(
            bound_company_id=self.config.bound_company_id or None,
            bound_company_name=self.config.bound_company_name or None,
        )

        # Fail closed if the GUID encodes a different Tally company UUID prefix.
        prefix_match = self._GUID_COMPANY_PREFIX_RE.match(clean_guid)
        if prefix_match and prefix_match.group(1).lower() != company.id.strip().lower():
            raise NonRetryableError(
                f"Sales voucher GUID {clean_guid} belongs to a different Tally company than bound company {company.id}"
            )

        # 3. Extract ONLY the targeted Sales Voucher from the verified active company.
        voucher_matches = self.extractor.fetch_sales_voucher_by_guid(
            clean_guid,
            company_name=company.name,
        )
        if not voucher_matches:
            raise NonRetryableError(f"Sales voucher not found for GUID {clean_guid}")
        if len(voucher_matches) > 1:
            raise NonRetryableError(
                f"Ambiguous Sales voucher GUID {clean_guid}: found {len(voucher_matches)} matches"
            )

        raw_voucher = voucher_matches[0]
        raw_company_id = str(raw_voucher.get("company_id") or "").strip()
        if raw_company_id and raw_company_id.lower() != company.id.strip().lower():
            raise NonRetryableError(
                f"Sales voucher {clean_guid} belongs to company {raw_company_id}, expected {company.id}"
            )

        party_name = str(raw_voucher.get("party_name") or "").strip()
        if not party_name:
            raise NonRetryableError(f"Sales voucher {clean_guid} is missing party_name")

        # 4. Extract ONLY the single customer ledger required by this voucher.
        ledger_matches = self.extractor.fetch_ledger_by_name(
            party_name,
            company_name=company.name,
        )
        if not ledger_matches:
            raise NonRetryableError(
                f"Customer ledger '{party_name}' not found in Sundry Debtors for {company.name}"
            )
        if len(ledger_matches) > 1:
            raise NonRetryableError(
                f"Ambiguous customer ledger '{party_name}': found {len(ledger_matches)} matches"
            )

        transformed_ledger = self.transformer.transform_ledger(
            ledger_matches[0],
            company.starting_from,
        )
        if not transformed_ledger.get("external_id") or not transformed_ledger.get("name"):
            raise NonRetryableError(f"Customer ledger '{party_name}' has invalid identity")

        ledger_guid_map = {
            transformed_ledger["name"].lower(): transformed_ledger["external_id"]
        }

        # 5. Scoped outstanding bills for due-date resolution of this customer only.
        raw_bills = self.extractor.fetch_bills_outstanding_for_party(
            party_name,
            company_name=company.name,
        )
        bill_due_map: Dict[str, str] = {}
        for b in raw_bills:
            ref = str(b.get("bill_ref") or "").strip().lower()
            due = normalize_tally_date(b.get("due_date"))
            if ref and due:
                bill_due_map[ref] = due

        transformed_sales = self.transformer.transform_sales_voucher(
            raw_voucher,
            bill_due_map,
            ledger_guid_map,
        )
        if transformed_sales is None:
            raise NonRetryableError(
                f"Sales voucher {clean_guid} failed transformation validation"
            )
        if not transformed_sales.get("is_cancelled") and not transformed_sales.get("tally_bill_ref"):
            raise NonRetryableError(
                f"Sales voucher {clean_guid} is missing an unambiguous customer-side New Ref bill reference (tally_bill_ref)"
            )

        # 6. Start a bounded sync run and push ONLY the 1 customer + 1 Sales voucher (checkpoint=None).
        run_info = self.api_client.start_sync_run(
            external_company_id=company.id,
            external_company_name=company.name,
            sync_type="incremental",
        )
        sync_log_id = str(run_info["sync_log_id"])

        try:
            ledger_stats = self._push_targeted_single_batch(
                sync_log_id,
                company.id,
                "ledgers",
                transformed_ledger,
            )
            sales_stats = self._push_targeted_single_batch(
                sync_log_id,
                company.id,
                "sales_vouchers",
                transformed_sales,
            )

            # Complete with status="partial" so sync_complete_run does not require
            # company-wide reconcile_customer_balances, while preserving connection status.
            self.api_client.complete_sync_run(sync_log_id, status="partial")
            return {
                "sync_log_id": sync_log_id,
                "company": company.name,
                "company_id": company.id,
                "voucher_guid": clean_guid,
                "invoice_number": transformed_sales["invoice_number"],
                "tally_bill_ref": transformed_sales.get("tally_bill_ref"),
                "customer_name": transformed_ledger["name"],
                "customer_external_id": transformed_ledger["external_id"],
                "status": "completed",
                "ledgers": ledger_stats,
                "sales_vouchers": sales_stats,
            }
        except Exception as sync_error:
            try:
                self.retry_manager.execute(
                    lambda: self.api_client.complete_sync_run(
                        sync_log_id,
                        status="failed",
                        error_message=SAFE_SYNC_FAILED_MESSAGE,
                    ),
                    retry_exceptions=(ApiClientError,),
                    logger=self.logger,
                    operation_name="complete_failed_targeted_sync_run",
                )
            except Exception as completion_error:
                self.logger.error(
                    f"Failed to finalize targeted sync run {sync_log_id} after "
                    f"{sync_error.__class__.__name__}: {completion_error}"
                )
            raise
