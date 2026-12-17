from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from .api_client import ApiClientError, RecoverFlowApiClient
from .checkpoint_manager import CheckpointManager
from .company_detector import CompanyDetector, TallyCompany
from .config import AgentConfig
from .data_extractor import TallyDataExtractor
from .data_transformer import TallyDataTransformer, normalize_tally_date
from .retry_manager import NonRetryableError, RetryManager

SAFE_SYNC_FAILED_MESSAGE = "Tally sync failed. Check local agent logs for details."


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
        totals = {"processed": 0, "created": 0, "updated": 0, "failed": 0}
        if not records:
            return totals

        batches = self._chunk(records)
        all_batches_ok = True

        for idx, batch in enumerate(batches):
            is_last = idx == len(batches) - 1
            batch_ckpt = checkpoint_val if (is_last and all_batches_ok) else None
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
            except NonRetryableError:
                raise
            except Exception as exc:
                all_batches_ok = False
                totals["failed"] += len(batch)
                self.logger.error(f"Persisting failed batch for retry ({entity_type}): {exc}")
                self.checkpoints.enqueue_failed_batch(company_id, entity_type, batch, str(exc))

        if all_batches_ok and checkpoint_val:
            self.checkpoints.set_checkpoint(company_id, entity_type, checkpoint_val)

        return totals

    def _replay_pending_batches(self, sync_log_id: str, company_id: str) -> None:
        pending = self.checkpoints.list_pending_batches(company_id)
        for item in pending:
            try:
                self.api_client.push_batch(
                    sync_log_id=sync_log_id,
                    external_company_id=company_id,
                    entity_type=item["entity_type"],
                    records=item["records"],
                )
                self.checkpoints.mark_batch_succeeded(item["id"])
                self.logger.info(f"Replayed failed batch #{item['id']} ({item['entity_type']})")
            except NonRetryableError:
                raise
            except Exception as exc:
                self.checkpoints.increment_batch_attempt(item["id"], str(exc))
                self.logger.warning(f"Failed to replay batch #{item['id']}: {exc}")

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
            self._replay_pending_batches(sync_log_id, company.id)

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
            ledger_stats = self._push_with_retry_and_recovery(sync_log_id, company.id, "ledgers", ledgers, today_ymd)
            sales_stats = self._push_with_retry_and_recovery(
                sync_log_id,
                company.id,
                "sales_vouchers",
                sales,
                None if is_full_reconcile else today_ymd,
            )
            receipt_stats = self._push_with_retry_and_recovery(
                sync_log_id,
                company.id,
                "receipt_vouchers",
                receipts,
                None if is_full_reconcile else today_ymd,
            )

            reconciliation_failed = False
            # On full initial/reconciliation scans, check for previously synced vouchers missing from Tally
            # and advance voucher checkpoints only after full reconciliation succeeds.
            if is_full_reconcile:
                if sales_stats["failed"] == 0 and receipt_stats["failed"] == 0:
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

            total_failed = ledger_stats["failed"] + sales_stats["failed"] + receipt_stats["failed"]
            final_status = "completed" if (total_failed == 0 and not reconciliation_failed) else "partial"

            self.api_client.complete_sync_run(sync_log_id, status=final_status)
            return {
                "sync_log_id": sync_log_id,
                "company": company.name,
                "status": final_status,
                "ledgers": ledger_stats,
                "sales_vouchers": sales_stats,
                "receipt_vouchers": receipt_stats,
                "reconciliation_failed": reconciliation_failed,
            }
        except Exception:
            try:
                self.api_client.complete_sync_run(
                    sync_log_id,
                    status="failed",
                    error_message=SAFE_SYNC_FAILED_MESSAGE,
                )
            except Exception:
                pass
            raise
