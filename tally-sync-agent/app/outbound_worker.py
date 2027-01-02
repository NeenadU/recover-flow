from typing import Any, Dict, List, Optional, Tuple

from .api_client import ApiClientError, RecoverFlowApiClient
from .company_detector import CompanyDetector, CompanyMismatchError
from .config import AgentConfig
from .data_extractor import TallyDataExtractor
from .outbound_xml import (
    OutboundValidationError,
    build_customer_ledger_import_xml,
    build_receipt_voucher_import_xml,
    build_sales_voucher_cancel_xml,
    build_sales_voucher_import_xml,
    validate_customer_snapshot,
    validate_invoice_snapshot,
    validate_receipt_snapshot,
    validate_sales_cancel_snapshot,
    verify_bill_cleared_after_cancel,
    verify_bill_wise_outstanding_for_cancel,
    verify_customer_ledger,
    verify_existing_receipt_for_reconciliation,
    verify_receipt_voucher,
    verify_sales_voucher,
    verify_sales_voucher_post_cancel,
    verify_sales_voucher_pre_cancel,
)
from .retry_manager import NonRetryableError
from .tally_client import (
    TallyClient,
    TallyCompanyUnavailableError,
    TallyConnectionError,
    TallyProtocolError,
)


class OutboundReceiptWorker:
    """Processes RecoverFlow -> TallyPrime Receipt Voucher outbound operations.

    Strictly isolated from inbound sync_engine.py and SQLite checkpoints.
    Relies on Migration 013 server-side state machine and fail-closed entitlement.
    """

    def __init__(
        self,
        config: AgentConfig,
        tally_client: TallyClient,
        api_client: RecoverFlowApiClient,
        logger=None,
    ):
        self.config = config
        self.tally = tally_client
        self.api = api_client
        self.logger = logger

    def _safe_fail(
        self,
        op_id: str,
        claim_token: str,
        error_code: str,
        error_message: str,
        permanent: bool = False,
        retry_after_seconds: int = 60,
        details: Optional[Dict[str, Any]] = None,
    ) -> None:
        try:
            self.api.fail_outbound_operation(
                operation_id=op_id,
                claim_token=claim_token,
                error_code=error_code,
                error_message=error_message,
                permanent=permanent,
                retry_after_seconds=retry_after_seconds,
                details=details,
            )
        except Exception as exc:
            if self.logger:
                self.logger.warning(f"Failed to report outbound failure for {op_id}: {exc}")

    def _lookup_and_ack_existing(
        self,
        op_id: str,
        claim_token: str,
        remote_id: str,
        snapshot: Dict[str, Any],
        company_name: str,
        created_in_tally: bool,
    ) -> str:
        """Read back voucher by REMOTEID, verify accounting fields, and acknowledge.

        Returns one of: 'succeeded', 'not_found', 'ambiguous', 'conflict'.
        """
        try:
            matches = self.tally.find_receipt_voucher_by_remote_id(remote_id, company_name=company_name)
        except (TallyConnectionError, TimeoutError, OSError) as exc:
            self._safe_fail(
                op_id,
                claim_token,
                "ambiguous_timeout",
                f"Tally lookup timed out or failed: {exc}",
                permanent=False,
            )
            return "ambiguous"
        except (TallyCompanyUnavailableError, TallyProtocolError) as exc:
            self._safe_fail(
                op_id,
                claim_token,
                "tally_lookup_error",
                str(exc),
                permanent=False,
            )
            return "ambiguous"

        if not matches:
            return "not_found"

        if len(matches) > 1:
            self._safe_fail(
                op_id,
                claim_token,
                "duplicate_voucher_conflict",
                f"Multiple Tally vouchers ({len(matches)}) found for REMOTEID {remote_id}. Manual review required.",
                permanent=True,
            )
            return "conflict"

        voucher = matches[0]
        ok, reasons = verify_receipt_voucher(
            voucher,
            snapshot,
            expected_company_id=self.config.bound_company_id or None,
        )
        if not ok:
            diag = {
                "matched_voucher_guid": str(voucher.get("guid") or ""),
                "master_id": str(voucher.get("master_id") or ""),
                "voucher_number": str(voucher.get("voucher_number") or ""),
                "reasons": reasons,
                "marker_matched": bool(voucher.get("matched_by_correlation_marker")),
                "expected_bill_refs": [
                    {
                        "tally_bill_ref": str(a.get("tally_bill_ref") or "").strip(),
                        "bill_type": "Agst Ref",
                        "amount": str(a.get("amount") or ""),
                    }
                    for a in (snapshot.get("allocations") or [])
                ],
                "actual_bill_refs": [
                    {
                        "tally_bill_ref": str(a.get("tally_bill_ref") or "").strip(),
                        "bill_type": str(a.get("bill_type") or "").strip(),
                        "amount": str(a.get("amount") or ""),
                    }
                    for a in (voucher.get("bill_allocations") or [])
                ],
            }
            self._safe_fail(
                op_id,
                claim_token,
                "voucher_verification_mismatch",
                f"Existing Tally voucher did not match expected snapshot: {', '.join(reasons)}",
                permanent=True,
                details=diag,
            )
            return "conflict"

        try:
            self.api.ack_outbound_operation(
                operation_id=op_id,
                claim_token=claim_token,
                tally_voucher_guid=str(voucher["guid"]),
                tally_voucher_master_id=voucher.get("master_id"),
                tally_voucher_number=voucher.get("voucher_number"),
                created_in_tally=created_in_tally,
                verified_in_tally=True,
            )
            return "succeeded"
        except (ApiClientError, NonRetryableError) as exc:
            if self.logger:
                self.logger.error(f"Ack failed after verified Tally voucher {voucher['guid']}: {exc}")
            # Leave lease/state for safe recovery: next attempt will rediscover via REMOTEID.
            return "ambiguous"

    def _lookup_and_ack_existing_customer(
        self,
        op_id: str,
        claim_token: str,
        idempotency_key: str,
        snapshot: Dict[str, Any],
        company_name: str,
        created_in_tally: bool,
    ) -> str:
        """Read back Customer Ledger by NARRATION marker, verify identity/parent, and acknowledge."""
        try:
            matches = self.tally.find_customer_ledger_by_marker(idempotency_key, company_name=company_name)
        except (TallyConnectionError, TimeoutError, OSError) as exc:
            self._safe_fail(
                op_id,
                claim_token,
                "ambiguous_timeout",
                f"Tally ledger lookup timed out or failed: {exc}",
                permanent=False,
            )
            return "ambiguous"
        except (TallyCompanyUnavailableError, TallyProtocolError) as exc:
            self._safe_fail(
                op_id,
                claim_token,
                "tally_lookup_error",
                str(exc),
                permanent=False,
            )
            return "ambiguous"

        if not matches:
            return "not_found"

        if len(matches) > 1:
            self._safe_fail(
                op_id,
                claim_token,
                "duplicate_ledger_conflict",
                f"Multiple Tally ledgers ({len(matches)}) found for marker {idempotency_key}. Manual review required.",
                permanent=True,
            )
            return "conflict"

        ledger = matches[0]
        ok, reasons = verify_customer_ledger(
            ledger,
            snapshot,
            expected_company_id=self.config.bound_company_id or None,
        )
        if not ok:
            self._safe_fail(
                op_id,
                claim_token,
                "ledger_verification_mismatch",
                f"Existing Tally ledger did not match expected snapshot: {', '.join(reasons)}",
                permanent=True,
            )
            return "conflict"

        try:
            self.api.ack_outbound_operation(
                operation_id=op_id,
                claim_token=claim_token,
                tally_voucher_guid=str(ledger["guid"]),
                tally_voucher_master_id=None,
                tally_voucher_number=str(ledger["name"]),
                created_in_tally=created_in_tally,
                verified_in_tally=True,
            )
            return "succeeded"
        except (ApiClientError, NonRetryableError) as exc:
            if self.logger:
                self.logger.error(f"Ack failed after verified Tally ledger {ledger['guid']}: {exc}")
            return "ambiguous"

    def _process_customer_operation(
        self,
        op_id: str,
        claim_token: str,
        requires_lookup: bool,
        snapshot: Dict[str, Any],
        company_name: str,
    ) -> str:
        """Execute a single create_customer_ledger operation with marker-based idempotency."""
        try:
            validated = validate_customer_snapshot(
                snapshot,
                expected_company_id=self.config.bound_company_id,
            )
        except OutboundValidationError as exc:
            self._safe_fail(op_id, claim_token, "snapshot_validation_failed", str(exc), permanent=True)
            return "failed"

        idempotency_key = validated["idempotency_key"]

        if requires_lookup:
            lookup_outcome = self._lookup_and_ack_existing_customer(
                op_id=op_id,
                claim_token=claim_token,
                idempotency_key=idempotency_key,
                snapshot=snapshot,
                company_name=company_name,
                created_in_tally=False,
            )
            if lookup_outcome != "not_found":
                return lookup_outcome

        # Pre-export name collision check across ALL Tally ledger groups:
        # never silently adopt or alter an unrelated ledger (customer or non-customer).
        try:
            extractor = TallyDataExtractor(self.tally)
            existing_by_name = extractor.fetch_ledger_by_name(
                validated["name"],
                company_name=company_name or None,
                filter_customer_group=False,
            )
            if existing_by_name:
                self._safe_fail(
                    op_id,
                    claim_token,
                    "ledger_name_conflict",
                    f"Tally ledger named {validated['name']!r} already exists without matching RecoverFlow marker.",
                    permanent=True,
                )
                return "conflict"
        except (TallyConnectionError, TimeoutError, OSError) as exc:
            self._safe_fail(
                op_id,
                claim_token,
                "ambiguous_timeout",
                f"Tally pre-check timed out or failed: {exc}",
                permanent=False,
            )
            return "ambiguous"
        except (TallyCompanyUnavailableError, TallyProtocolError, ValueError) as exc:
            self._safe_fail(
                op_id,
                claim_token,
                "tally_lookup_error",
                str(exc),
                permanent=False,
            )
            return "ambiguous"

        try:
            xml_payload = build_customer_ledger_import_xml(
                snapshot,
                company_name=company_name or None,
                expected_company_id=self.config.bound_company_id,
            )
            import_res = self.tally.import_customer_ledger(xml_payload)
        except (TallyConnectionError, TimeoutError, OSError) as exc:
            self._safe_fail(
                op_id,
                claim_token,
                "ambiguous_timeout",
                f"Tally ledger import connection dropped or timed out: {exc}",
                permanent=False,
            )
            return "ambiguous"
        except TallyCompanyUnavailableError as exc:
            self._safe_fail(op_id, claim_token, "company_unavailable", str(exc), permanent=False)
            return "failed"
        except TallyProtocolError as exc:
            self._safe_fail(op_id, claim_token, "tally_protocol_error", str(exc), permanent=False)
            return "ambiguous"

        if import_res.get("errors", 0) > 0 or import_res.get("exceptions", 0) > 0 or import_res.get("line_error"):
            probe = self._lookup_and_ack_existing_customer(
                op_id=op_id,
                claim_token=claim_token,
                idempotency_key=idempotency_key,
                snapshot=snapshot,
                company_name=company_name,
                created_in_tally=True,
            )
            if probe != "not_found":
                return probe
            msg = import_res.get("line_error") or f"Tally reported errors={import_res.get('errors')}"
            self._safe_fail(op_id, claim_token, "tally_import_rejected", msg, permanent=True)
            return "failed"

        verify_outcome = self._lookup_and_ack_existing_customer(
            op_id=op_id,
            claim_token=claim_token,
            idempotency_key=idempotency_key,
            snapshot=snapshot,
            company_name=company_name,
            created_in_tally=True,
        )
        if verify_outcome == "not_found":
            self._safe_fail(
                op_id,
                claim_token,
                "ledger_not_found_after_import",
                "Tally reported ledger import success, but marker lookup found no matching ledger.",
                permanent=False,
            )
            return "ambiguous"
        return verify_outcome

    def _lookup_and_ack_existing_invoice(
        self,
        op_id: str,
        claim_token: str,
        remote_id: str,
        snapshot: Dict[str, Any],
        company_name: str,
        created_in_tally: bool,
    ) -> str:
        """Read back Sales voucher by REMOTEID/marker, verify accounting fields, and acknowledge.

        Returns one of: 'succeeded', 'not_found', 'ambiguous', 'conflict', 'failed'.
        """
        try:
            matches = self.tally.find_sales_voucher_by_remote_id(remote_id, company_name=company_name)
        except (TallyConnectionError, TimeoutError, OSError) as exc:
            self._safe_fail(
                op_id,
                claim_token,
                "ambiguous_timeout",
                f"Tally Sales voucher lookup timed out or failed: {exc}",
                permanent=False,
            )
            return "ambiguous"
        except (TallyCompanyUnavailableError, TallyProtocolError) as exc:
            self._safe_fail(
                op_id,
                claim_token,
                "tally_lookup_error",
                str(exc),
                permanent=False,
            )
            return "ambiguous"

        if not matches:
            return "not_found"

        if len(matches) > 1:
            self._safe_fail(
                op_id,
                claim_token,
                "duplicate_voucher_conflict",
                f"Multiple Tally Sales vouchers ({len(matches)}) found for marker {remote_id}. Manual review required.",
                permanent=True,
            )
            return "conflict"

        voucher = matches[0]
        ok, reasons = verify_sales_voucher(
            voucher,
            snapshot,
            expected_company_id=self.config.bound_company_id or None,
        )
        if not ok:
            self._safe_fail(
                op_id,
                claim_token,
                "tally_verification_mismatch",
                f"Tally Sales voucher verification failed: {', '.join(reasons)}",
                permanent=True,
                details={"verification_reasons": reasons},
            )
            return "conflict"

        evidence = {
            "voucher_type": voucher.get("voucher_type"),
            "date": voucher.get("date"),
            "party_ledger_name": voucher.get("party_ledger_name"),
            "sales_ledger_name": voucher.get("sales_ledger_name"),
            "amount": f"{voucher['amount']:.2f}" if voucher.get("amount") is not None else None,
            "bill_allocations": [
                {
                    "tally_bill_ref": b.get("tally_bill_ref"),
                    "bill_type": b.get("bill_type"),
                    "amount": f"{b['amount']:.2f}" if b.get("amount") is not None else None,
                }
                for b in voucher.get("bill_allocations", [])
            ],
            "matched_by_correlation_marker": bool(voucher.get("matched_by_correlation_marker")),
        }

        try:
            self.api.ack_outbound_operation(
                operation_id=op_id,
                claim_token=claim_token,
                tally_voucher_guid=str(voucher["guid"]),
                tally_voucher_master_id=voucher.get("master_id"),
                tally_voucher_number=voucher.get("voucher_number"),
                created_in_tally=created_in_tally,
                verified_in_tally=True,
                verification_evidence=evidence,
            )
            return "succeeded"
        except NonRetryableError as exc:
            self._safe_fail(op_id, claim_token, "ack_rejected", str(exc), permanent=True)
            return "failed"
        except ApiClientError as exc:
            self._safe_fail(op_id, claim_token, "ack_failed", str(exc), permanent=False)
            return "failed"

    def _process_invoice_operation(
        self,
        op_id: str,
        claim_token: str,
        snapshot: Dict[str, Any],
        company_name: str,
    ) -> str:
        """Process one create_sales_voucher operation safely with authoritative pre-lookup and read-back."""
        try:
            validated = validate_invoice_snapshot(
                snapshot,
                expected_company_id=self.config.bound_company_id,
            )
        except OutboundValidationError as exc:
            self._safe_fail(op_id, claim_token, "snapshot_validation_failed", str(exc), permanent=True)
            return "failed"

        remote_id = validated["idempotency_key"]

        # Authoritative existence lookup before ANY creation attempt.
        pre_outcome = self._lookup_and_ack_existing_invoice(
            op_id=op_id,
            claim_token=claim_token,
            remote_id=remote_id,
            snapshot=snapshot,
            company_name=company_name,
            created_in_tally=False,
        )
        if pre_outcome != "not_found":
            return pre_outcome

        try:
            xml_payload = build_sales_voucher_import_xml(
                snapshot,
                company_name=company_name or None,
                expected_company_id=self.config.bound_company_id,
            )
            import_res = self.tally.import_sales_voucher(xml_payload)
        except (TallyConnectionError, TimeoutError, OSError) as exc:
            self._safe_fail(
                op_id,
                claim_token,
                "ambiguous_timeout",
                f"Tally Sales voucher import connection dropped or timed out: {exc}",
                permanent=False,
            )
            return "ambiguous"
        except TallyCompanyUnavailableError as exc:
            self._safe_fail(op_id, claim_token, "company_unavailable", str(exc), permanent=False)
            return "failed"
        except TallyProtocolError as exc:
            self._safe_fail(op_id, claim_token, "tally_protocol_error", str(exc), permanent=False)
            return "ambiguous"

        if import_res.get("errors", 0) > 0 or import_res.get("exceptions", 0) > 0 or import_res.get("line_error"):
            probe = self._lookup_and_ack_existing_invoice(
                op_id=op_id,
                claim_token=claim_token,
                remote_id=remote_id,
                snapshot=snapshot,
                company_name=company_name,
                created_in_tally=True,
            )
            if probe != "not_found":
                return probe
            msg = import_res.get("line_error") or f"Tally reported errors={import_res.get('errors')}"
            self._safe_fail(op_id, claim_token, "tally_import_rejected", msg, permanent=True)
            return "failed"

        verify_outcome = self._lookup_and_ack_existing_invoice(
            op_id=op_id,
            claim_token=claim_token,
            remote_id=remote_id,
            snapshot=snapshot,
            company_name=company_name,
            created_in_tally=True,
        )
        if verify_outcome == "not_found":
            self._safe_fail(
                op_id,
                claim_token,
                "voucher_not_found_after_import",
                "Tally reported Sales voucher import success, but marker lookup found no matching voucher.",
                permanent=False,
            )
            return "ambiguous"
        return verify_outcome

    def _ack_verified_sales_cancel(
        self,
        op_id: str,
        claim_token: str,
        voucher: Dict[str, Any],
        snapshot: Dict[str, Any],
        min_alter_id: Optional[int] = None,
    ) -> str:
        company_name = self.config.bound_company_name or ""
        try:
            validated = validate_sales_cancel_snapshot(
                snapshot,
                expected_company_id=self.config.bound_company_id or None,
            )
            bills = self.tally.find_bill_outstanding_for_cancel(
                validated["tally_bill_ref"],
                validated["party_ledger_name"],
                company_name=company_name,
            )
        except (TallyConnectionError, TimeoutError, OSError) as exc:
            self._safe_fail(
                op_id,
                claim_token,
                "ambiguous_timeout",
                f"Post-cancel bill outstanding lookup timed out or failed: {exc}",
                permanent=False,
            )
            return "ambiguous"
        except (TallyCompanyUnavailableError, TallyProtocolError) as exc:
            self._safe_fail(op_id, claim_token, "tally_lookup_error", str(exc), permanent=False)
            return "ambiguous"
        except OutboundValidationError as exc:
            self._safe_fail(op_id, claim_token, "snapshot_validation_failed", str(exc), permanent=True)
            return "failed"

        bill_cleared_ok, bill_cleared_reasons = verify_bill_cleared_after_cancel(
            bills,
            snapshot,
            expected_company_id=self.config.bound_company_id or None,
        )
        if not bill_cleared_ok:
            self._safe_fail(
                op_id,
                claim_token,
                "bill_outstanding_not_cleared",
                f"Original bill still has remaining or ambiguous outstanding after cancellation: {', '.join(bill_cleared_reasons)}",
                permanent=True,
                details={"verification_reasons": bill_cleared_reasons},
            )
            return "conflict"

        ok, reasons, evidence = verify_sales_voucher_post_cancel(
            voucher,
            snapshot,
            expected_company_id=self.config.bound_company_id or None,
            min_alter_id=min_alter_id,
            bill_outstanding_verified_cleared=True,
        )
        if not ok:
            self._safe_fail(
                op_id,
                claim_token,
                "tally_verification_mismatch",
                f"Tally Sales voucher cancellation verification failed: {', '.join(reasons)}",
                permanent=True,
                details={"verification_reasons": reasons},
            )
            return "conflict"

        try:
            self.api.ack_outbound_operation(
                operation_id=op_id,
                claim_token=claim_token,
                tally_voucher_guid=str(voucher["guid"]),
                tally_voucher_master_id=voucher.get("master_id"),
                tally_voucher_number=voucher.get("voucher_number"),
                created_in_tally=False,
                verified_in_tally=True,
                verification_evidence=evidence,
            )
            return "succeeded"
        except NonRetryableError as exc:
            self._safe_fail(op_id, claim_token, "ack_rejected", str(exc), permanent=True)
            return "failed"
        except ApiClientError as exc:
            self._safe_fail(op_id, claim_token, "ack_failed", str(exc), permanent=False)
            return "failed"

    def _process_sales_cancel_operation(
        self,
        op_id: str,
        claim_token: str,
        snapshot: Dict[str, Any],
        company_name: str,
        was_previously_attempted: bool = False,
        verify_only: bool = False,
    ) -> str:
        """Process one cancel_sales_voucher operation safely with pre/post GUID read-back."""
        try:
            validated = validate_sales_cancel_snapshot(
                snapshot,
                expected_company_id=self.config.bound_company_id,
            )
        except OutboundValidationError as exc:
            self._safe_fail(op_id, claim_token, "snapshot_validation_failed", str(exc), permanent=True)
            return "failed"

        voucher_guid = validated["tally_voucher_guid"]

        # 1. Pre-cancellation read-back by exact GUID
        try:
            pre_matches = self.tally.find_sales_voucher_by_guid(voucher_guid, company_name=company_name)
        except (TallyConnectionError, TimeoutError, OSError) as exc:
            self._safe_fail(
                op_id,
                claim_token,
                "ambiguous_timeout",
                f"Tally Sales voucher GUID lookup timed out or failed: {exc}",
                permanent=False,
            )
            return "ambiguous"
        except (TallyCompanyUnavailableError, TallyProtocolError) as exc:
            self._safe_fail(op_id, claim_token, "tally_lookup_error", str(exc), permanent=False)
            return "ambiguous"

        if not pre_matches:
            self._safe_fail(
                op_id,
                claim_token,
                "voucher_not_found",
                f"Sales voucher GUID {voucher_guid} not found in TallyPrime for cancellation.",
                permanent=True,
            )
            return "failed"

        if len(pre_matches) > 1:
            self._safe_fail(
                op_id,
                claim_token,
                "duplicate_voucher_conflict",
                f"Multiple Tally Sales vouchers ({len(pre_matches)}) matched GUID {voucher_guid}.",
                permanent=True,
            )
            return "conflict"

        pre_voucher = pre_matches[0]
        # Safe recovery ONLY for previously attempted cancellations; on a fresh unattempted op,
        # an already-cancelled voucher in Tally is an external cancellation conflict.
        if pre_voucher.get("is_cancelled_flag") and not pre_voucher.get("is_deleted_flag"):
            if was_previously_attempted:
                return self._ack_verified_sales_cancel(
                    op_id=op_id,
                    claim_token=claim_token,
                    voucher=pre_voucher,
                    snapshot=snapshot,
                )
            self._safe_fail(
                op_id,
                claim_token,
                "external_cancellation_conflict",
                "Sales voucher was already cancelled externally in TallyPrime before RecoverFlow attempted cancellation.",
                permanent=True,
                details={"matched_voucher_guid": str(pre_voucher.get("guid") or "")},
            )
            return "conflict"

        pre_ok, pre_reasons = verify_sales_voucher_pre_cancel(
            pre_voucher,
            snapshot,
            expected_company_id=self.config.bound_company_id or None,
        )
        if not pre_ok:
            self._safe_fail(
                op_id,
                claim_token,
                "tally_verification_mismatch",
                f"Pre-cancellation Sales voucher verification failed: {', '.join(pre_reasons)}",
                permanent=True,
                details={"verification_reasons": pre_reasons},
            )
            return "conflict"

        pre_alter_raw = str(pre_voucher.get("alter_id") or "").strip()
        pre_alter_id = int(pre_alter_raw) if pre_alter_raw.isdigit() else None
        pre_master_id = str(pre_voucher.get("master_id") or "").strip()

        # 1b. Verify actual Tally bill-wise outstanding equals original unpaid invoice amount
        try:
            bills = self.tally.find_bill_outstanding_for_cancel(
                validated["tally_bill_ref"],
                validated["party_ledger_name"],
                company_name=company_name,
            )
        except (TallyConnectionError, TimeoutError, OSError) as exc:
            self._safe_fail(
                op_id,
                claim_token,
                "ambiguous_timeout",
                f"Tally bill-wise outstanding lookup timed out or failed: {exc}",
                permanent=False,
            )
            return "ambiguous"
        except (TallyCompanyUnavailableError, TallyProtocolError) as exc:
            self._safe_fail(op_id, claim_token, "tally_lookup_error", str(exc), permanent=False)
            return "ambiguous"

        bill_ok, bill_reasons = verify_bill_wise_outstanding_for_cancel(
            bills,
            snapshot,
            expected_company_id=self.config.bound_company_id or None,
        )
        if not bill_ok:
            self._safe_fail(
                op_id,
                claim_token,
                "bill_outstanding_mismatch",
                f"Tally bill-wise outstanding check failed before cancellation: {', '.join(bill_reasons)}",
                permanent=True,
                details={"verification_reasons": bill_reasons},
            )
            return "conflict"

        if verify_only:
            self._safe_fail(
                op_id,
                claim_token,
                "cancel_disabled_verify_only",
                "Sales Voucher cancellation is disabled; skipping new Cancel write after verifying voucher is still active.",
                permanent=False,
            )
            return "failed"

        # 2. Send ACTION='Cancel' XML using verified MASTER ID selector
        try:
            cancel_xml = build_sales_voucher_cancel_xml(
                snapshot,
                master_id=pre_master_id,
                company_name=company_name or None,
                expected_company_id=self.config.bound_company_id,
            )
            cancel_res = self.tally.cancel_sales_voucher(cancel_xml)
        except (TallyConnectionError, TimeoutError, OSError) as exc:
            self._safe_fail(
                op_id,
                claim_token,
                "ambiguous_timeout",
                f"Tally Sales voucher cancel connection dropped or timed out: {exc}",
                permanent=False,
            )
            return "ambiguous"
        except TallyCompanyUnavailableError as exc:
            self._safe_fail(op_id, claim_token, "company_unavailable", str(exc), permanent=False)
            return "failed"
        except TallyProtocolError as exc:
            self._safe_fail(op_id, claim_token, "tally_protocol_error", str(exc), permanent=False)
            return "ambiguous"

        if cancel_res.get("errors", 0) > 0 or cancel_res.get("exceptions", 0) > 0 or cancel_res.get("line_error"):
            try:
                probe_matches = self.tally.find_sales_voucher_by_guid(voucher_guid, company_name=company_name)
            except (TallyConnectionError, TallyCompanyUnavailableError, TallyProtocolError, TimeoutError, OSError):
                probe_matches = []
            if len(probe_matches) == 1 and probe_matches[0].get("is_cancelled_flag") and not probe_matches[0].get("is_deleted_flag"):
                return self._ack_verified_sales_cancel(
                    op_id=op_id,
                    claim_token=claim_token,
                    voucher=probe_matches[0],
                    snapshot=snapshot,
                    min_alter_id=pre_alter_id,
                )
            msg = cancel_res.get("line_error") or f"Tally reported errors={cancel_res.get('errors')}"
            self._safe_fail(op_id, claim_token, "tally_cancel_rejected", msg, permanent=True)
            return "failed"

        # 3. Post-cancellation read-back of the same voucher
        try:
            post_matches = self.tally.find_sales_voucher_by_guid(voucher_guid, company_name=company_name)
        except (TallyConnectionError, TimeoutError, OSError) as exc:
            self._safe_fail(
                op_id,
                claim_token,
                "ambiguous_timeout",
                f"Post-cancellation Tally lookup timed out or failed: {exc}",
                permanent=False,
            )
            return "ambiguous"
        except (TallyCompanyUnavailableError, TallyProtocolError) as exc:
            self._safe_fail(op_id, claim_token, "tally_lookup_error", str(exc), permanent=False)
            return "ambiguous"

        if not post_matches:
            self._safe_fail(
                op_id,
                claim_token,
                "voucher_not_found_after_cancel",
                f"Tally accepted cancellation but GUID {voucher_guid} was not found during read-back.",
                permanent=False,
            )
            return "ambiguous"

        if len(post_matches) > 1:
            self._safe_fail(
                op_id,
                claim_token,
                "duplicate_voucher_conflict",
                f"Multiple Tally Sales vouchers ({len(post_matches)}) matched GUID {voucher_guid} after cancel.",
                permanent=True,
            )
            return "conflict"

        return self._ack_verified_sales_cancel(
            op_id=op_id,
            claim_token=claim_token,
            voucher=post_matches[0],
            snapshot=snapshot,
            min_alter_id=pre_alter_id,
        )

    def _hydrate_company_binding(self, force_heartbeat: bool = False) -> Optional[str]:
        """Populate bound_company_id/name from authenticated heartbeat when missing or required."""
        if self.config.bound_company_id and not force_heartbeat:
            return None

        try:
            hb = self.api.send_heartbeat()
        except NonRetryableError:
            return "disabled_or_unauthorized"
        except ApiClientError:
            return "heartbeat_failed"

        ext_company_id = str(hb.get("external_company_id") or "").strip()
        if ext_company_id:
            if force_heartbeat and self.config.bound_company_id and self.config.bound_company_id.strip() != ext_company_id:
                return "company_binding_mismatch"
            self.config.bound_company_id = ext_company_id
            self.config.bound_company_name = str(hb.get("external_company_name") or "").strip()
        elif force_heartbeat:
            return "skipped_unbound_company"

        if not self.config.bound_company_id:
            return "skipped_unbound_company"
        return None

    def _verify_active_company(self) -> Tuple[Optional[Any], Optional[str], Optional[str]]:
        """Verify active TallyPrime company matches bound_company_id before claiming or lookup."""
        detector = CompanyDetector(self.tally)
        try:
            company = detector.verify_company(
                bound_company_id=self.config.bound_company_id,
                bound_company_name=self.config.bound_company_name or None,
            )
            return company, None, None
        except (CompanyMismatchError, TallyCompanyUnavailableError, TallyConnectionError, TallyProtocolError) as exc:
            err_status = "company_mismatch" if isinstance(exc, CompanyMismatchError) else "tally_unavailable"
            return None, err_status, str(exc)

    def dry_run(self, snapshot: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """Read-only outbound readiness check.

        NEVER calls claim_outbound_operations, begin_outbound_export,
        ack_outbound_operation, fail_outbound_operation, or import_receipt_voucher.
        """
        result: Dict[str, Any] = {
            "status": "blocked",
            "dry_run": True,
            "mutations_performed": False,
            "bound_company_id": self.config.bound_company_id or None,
            "bound_company_name": self.config.bound_company_name or None,
            "errors": [],
        }

        hb_error = self._hydrate_company_binding(force_heartbeat=True)
        if hb_error:
            result["status"] = hb_error
            result["errors"].append(f"Company binding check failed: {hb_error}")
            return result

        result["bound_company_id"] = self.config.bound_company_id
        result["bound_company_name"] = self.config.bound_company_name

        company, err_status, err_msg = self._verify_active_company()
        if err_status or company is None:
            result["status"] = err_status or "tally_unavailable"
            if err_msg:
                result["errors"].append(err_msg)
            return result

        result["active_company_id"] = company.id
        result["active_company_name"] = company.name

        if snapshot is None:
            result["status"] = "ready"
            result["snapshot_checked"] = False
            return result

        result["snapshot_checked"] = True
        try:
            validated = validate_receipt_snapshot(
                snapshot,
                expected_company_id=self.config.bound_company_id,
            )
            xml_payload = build_receipt_voucher_import_xml(
                snapshot,
                company_name=company.name,
                expected_company_id=self.config.bound_company_id,
            )
        except OutboundValidationError as exc:
            result["status"] = "blocked"
            result["errors"].append(str(exc))
            return result

        remote_id = validated["idempotency_key"]
        result["remote_id"] = remote_id
        result["xml_bytes"] = len(xml_payload.encode("utf-8"))

        try:
            matches = self.tally.find_receipt_voucher_by_remote_id(remote_id, company_name=company.name)
        except (TallyConnectionError, TallyCompanyUnavailableError, TallyProtocolError, TimeoutError, OSError) as exc:
            result["status"] = "blocked"
            result["errors"].append(f"Read-only REMOTEID lookup failed: {exc}")
            return result

        if not matches:
            result["status"] = "ready"
            return result

        if len(matches) > 1:
            result["status"] = "blocked"
            result["errors"].append(f"Multiple Tally vouchers ({len(matches)}) found for REMOTEID {remote_id}.")
            return result

        ok, reasons = verify_receipt_voucher(
            matches[0],
            snapshot,
            expected_company_id=self.config.bound_company_id,
        )
        if ok:
            result["status"] = "already_exists"
            result["tally_voucher_guid"] = matches[0].get("guid")
            result["tally_voucher_number"] = matches[0].get("voucher_number")
        else:
            result["status"] = "blocked"
            result["errors"].append(f"Existing voucher conflicts with snapshot: {', '.join(reasons)}")
        return result

    def run_once(self, limit: int = 5, lease_seconds: int = 120, dry_run: bool = False) -> Dict[str, Any]:
        if dry_run:
            return self.dry_run()

        summary: Dict[str, Any] = {
            "status": "ok",
            "claimed": 0,
            "succeeded": 0,
            "skipped": 0,
            "failed": 0,
            "conflicts": 0,
            "ambiguous": 0,
            "errors": [],
        }

        hb_error = self._hydrate_company_binding(force_heartbeat=False)
        if hb_error:
            summary["status"] = hb_error
            if hb_error != "skipped_unbound_company":
                summary["errors"].append(f"Company binding hydration failed: {hb_error}")
            return summary

        company, err_status, err_msg = self._verify_active_company()
        if err_status or company is None:
            summary["status"] = err_status or "tally_unavailable"
            if err_msg:
                summary["errors"].append(err_msg)
            return summary

        try:
            claim_resp = self.api.claim_outbound_operations(
                limit=limit,
                lease_seconds=lease_seconds,
                external_company_id=self.config.bound_company_id,
            )
        except NonRetryableError as exc:
            summary["status"] = "disabled_or_unauthorized"
            summary["errors"].append(str(exc))
            return summary
        except ApiClientError as exc:
            summary["status"] = "claim_failed"
            summary["errors"].append(str(exc))
            return summary

        operations: List[Dict[str, Any]] = claim_resp.get("operations") or []
        summary["claimed"] = len(operations)

        company_name = self.config.bound_company_name or ""

        for op in operations:
            op_id = str(op.get("operation_id") or "")
            claim_token = str(op.get("claim_token") or "")
            requires_lookup = bool(op.get("requires_tally_lookup"))
            was_previously_attempted = requires_lookup

            # Mandatory pre-export gate (claimed -> verifying) before ANY Tally write.
            try:
                gate = self.api.begin_outbound_export(
                    operation_id=op_id,
                    claim_token=claim_token,
                    lease_seconds=lease_seconds,
                    external_company_id=self.config.bound_company_id,
                )
            except (NonRetryableError, ApiClientError) as exc:
                summary["skipped"] += 1
                summary["errors"].append(f"{op_id}: pre-export gate error: {exc}")
                continue

            if not gate.get("allowed"):
                summary["skipped"] += 1
                continue

            snapshot = gate.get("payload_snapshot") or {}
            requires_lookup = requires_lookup or bool(gate.get("requires_tally_lookup"))
            op_type = str(op.get("operation_type") or gate.get("operation_type") or "create_receipt_voucher")

            if op_type == "create_customer_ledger":
                outcome = self._process_customer_operation(
                    op_id=op_id,
                    claim_token=claim_token,
                    requires_lookup=requires_lookup,
                    snapshot=snapshot,
                    company_name=company_name,
                )
                if outcome == "succeeded":
                    summary["succeeded"] += 1
                elif outcome == "conflict":
                    summary["conflicts"] += 1
                elif outcome == "ambiguous":
                    summary["ambiguous"] += 1
                else:
                    summary["failed"] += 1
                continue

            if op_type == "create_sales_voucher":
                outcome = self._process_invoice_operation(
                    op_id=op_id,
                    claim_token=claim_token,
                    snapshot=snapshot,
                    company_name=company_name,
                )
                if outcome == "succeeded":
                    summary["succeeded"] += 1
                elif outcome == "conflict":
                    summary["conflicts"] += 1
                elif outcome == "ambiguous":
                    summary["ambiguous"] += 1
                else:
                    summary["failed"] += 1
                continue

            if op_type == "cancel_sales_voucher":
                outcome = self._process_sales_cancel_operation(
                    op_id=op_id,
                    claim_token=claim_token,
                    snapshot=snapshot,
                    company_name=company_name,
                    was_previously_attempted=was_previously_attempted,
                    verify_only=bool(gate.get("verify_only")),
                )
                if outcome == "succeeded":
                    summary["succeeded"] += 1
                elif outcome == "conflict":
                    summary["conflicts"] += 1
                elif outcome == "ambiguous":
                    summary["ambiguous"] += 1
                else:
                    summary["failed"] += 1
                continue

            try:
                validated = validate_receipt_snapshot(
                    snapshot,
                    expected_company_id=self.config.bound_company_id,
                )
            except OutboundValidationError as exc:
                self._safe_fail(op_id, claim_token, "snapshot_validation_failed", str(exc), permanent=True)
                summary["failed"] += 1
                summary["errors"].append(f"{op_id}: {exc}")
                continue

            remote_id = validated["idempotency_key"]

            # Critical duplicate-prevention rule: always query Tally by REMOTEID first
            # when recovering from an ambiguous timeout or retrying a verifying op.
            if requires_lookup:
                lookup_outcome = self._lookup_and_ack_existing(
                    op_id=op_id,
                    claim_token=claim_token,
                    remote_id=remote_id,
                    snapshot=snapshot,
                    company_name=company_name,
                    created_in_tally=False,
                )
                if lookup_outcome == "succeeded":
                    summary["succeeded"] += 1
                    continue
                if lookup_outcome == "conflict":
                    summary["conflicts"] += 1
                    continue
                if lookup_outcome == "ambiguous":
                    summary["ambiguous"] += 1
                    continue

            # Only send Import Data Create when lookup confirmed voucher absence.
            try:
                xml_payload = build_receipt_voucher_import_xml(
                    snapshot,
                    company_name=company_name or None,
                    expected_company_id=self.config.bound_company_id,
                )
                import_res = self.tally.import_receipt_voucher(xml_payload)
            except (TallyConnectionError, TimeoutError, OSError) as exc:
                self._safe_fail(
                    op_id,
                    claim_token,
                    "ambiguous_timeout",
                    f"Tally import connection dropped or timed out: {exc}",
                    permanent=False,
                )
                summary["ambiguous"] += 1
                continue
            except TallyCompanyUnavailableError as exc:
                self._safe_fail(op_id, claim_token, "company_unavailable", str(exc), permanent=False)
                summary["failed"] += 1
                continue
            except TallyProtocolError as exc:
                self._safe_fail(op_id, claim_token, "tally_protocol_error", str(exc), permanent=False)
                summary["ambiguous"] += 1
                continue

            if import_res.get("errors", 0) > 0 or import_res.get("exceptions", 0) > 0 or import_res.get("line_error"):
                # Even on an error response, check whether Tally actually committed the voucher.
                probe = self._lookup_and_ack_existing(
                    op_id=op_id,
                    claim_token=claim_token,
                    remote_id=remote_id,
                    snapshot=snapshot,
                    company_name=company_name,
                    created_in_tally=True,
                )
                if probe == "succeeded":
                    summary["succeeded"] += 1
                    continue
                if probe == "conflict":
                    summary["conflicts"] += 1
                    continue
                if probe == "not_found":
                    msg = import_res.get("line_error") or f"Tally reported errors={import_res.get('errors')}"
                    self._safe_fail(op_id, claim_token, "tally_import_rejected", msg, permanent=True)
                    summary["failed"] += 1
                else:
                    summary["ambiguous"] += 1
                continue

            # Mandatory read-back verification after import response.
            verify_outcome = self._lookup_and_ack_existing(
                op_id=op_id,
                claim_token=claim_token,
                remote_id=remote_id,
                snapshot=snapshot,
                company_name=company_name,
                created_in_tally=True,
            )
            if verify_outcome == "succeeded":
                summary["succeeded"] += 1
            elif verify_outcome == "conflict":
                summary["conflicts"] += 1
            elif verify_outcome == "not_found":
                self._safe_fail(
                    op_id,
                    claim_token,
                    "ambiguous_timeout",
                    "Tally accepted import request but voucher was not found during read-back verification.",
                    permanent=False,
                )
                summary["ambiguous"] += 1
            else:
                summary["ambiguous"] += 1

        return summary

    def reconcile_dead_letter_operation(
        self,
        operation_id: str,
        snapshot: Dict[str, Any],
        expected_voucher_guid: str,
        expected_master_id: str,
        expected_voucher_number: str,
        reconciliation_reason: str = "historical_bill_ref_correction",
    ) -> Dict[str, Any]:
        """Independently verify an existing Tally Receipt voucher and reconcile a dead-letter op.

        NEVER calls import_receipt_voucher() and NEVER creates a new Receipt voucher.
        """
        hb_error = self._hydrate_company_binding(force_heartbeat=True)
        if hb_error:
            return {"status": hb_error, "reconciled": False, "reasons": [hb_error]}

        company, err_status, err_msg = self._verify_active_company()
        if err_status or company is None:
            return {
                "status": err_status or "tally_unavailable",
                "reconciled": False,
                "reasons": [err_msg or "Active Tally company unavailable"],
            }

        try:
            validated = validate_receipt_snapshot(
                snapshot,
                expected_company_id=self.config.bound_company_id,
            )
        except OutboundValidationError as exc:
            return {"status": "snapshot_invalid", "reconciled": False, "reasons": [str(exc)]}

        try:
            matches = self.tally.find_receipt_voucher_by_remote_id(
                validated["idempotency_key"],
                company_name=company.name,
            )
        except (TallyConnectionError, TallyCompanyUnavailableError, TallyProtocolError, TimeoutError, OSError) as exc:
            return {"status": "lookup_failed", "reconciled": False, "reasons": [str(exc)]}

        ok, reasons, evidence = verify_existing_receipt_for_reconciliation(
            matches=matches,
            snapshot=snapshot,
            expected_company_id=self.config.bound_company_id,
            expected_voucher_guid=expected_voucher_guid,
            expected_master_id=expected_master_id,
            expected_voucher_number=expected_voucher_number,
        )
        if not ok:
            return {
                "status": "verification_failed",
                "reconciled": False,
                "reasons": reasons,
                "verification_evidence": evidence,
            }

        resp = self.api.reconcile_dead_letter_operation(
            operation_id=operation_id,
            payment_id=validated["payment_id"],
            tally_voucher_guid=expected_voucher_guid,
            tally_voucher_master_id=expected_master_id,
            tally_voucher_number=expected_voucher_number,
            verification_evidence=evidence,
            reconciliation_reason=reconciliation_reason,
            external_company_id=self.config.bound_company_id,
        )
        return {
            "status": "reconciled",
            "reconciled": True,
            "verification_evidence": evidence,
            "backend_response": resp,
        }

    def reconcile_dead_letter_sales_cancel(
        self,
        operation_id: str,
        snapshot: Dict[str, Any],
        reconciliation_reason: str = "post_cancel_tally_verification_recovery",
    ) -> Dict[str, Any]:
        """Verification-only recovery for a dead-letter cancel_sales_voucher operation.

        NEVER calls cancel_sales_voucher() and NEVER sends ACTION='Cancel'.
        """
        hb_error = self._hydrate_company_binding(force_heartbeat=True)
        if hb_error:
            return {"status": hb_error, "reconciled": False, "reasons": [hb_error]}

        company, err_status, err_msg = self._verify_active_company()
        if err_status or company is None:
            return {
                "status": err_status or "tally_unavailable",
                "reconciled": False,
                "reasons": [err_msg or "Active Tally company unavailable"],
            }

        try:
            validated = validate_sales_cancel_snapshot(
                snapshot,
                expected_company_id=self.config.bound_company_id,
            )
        except OutboundValidationError as exc:
            return {"status": "snapshot_invalid", "reconciled": False, "reasons": [str(exc)]}

        try:
            vch_matches = self.tally.find_sales_voucher_by_guid(
                validated["tally_voucher_guid"],
                company_name=company.name,
            )
            bills = self.tally.find_bill_outstanding_for_cancel(
                validated["tally_bill_ref"],
                validated["party_ledger_name"],
                company_name=company.name,
            )
        except (TallyConnectionError, TallyCompanyUnavailableError, TallyProtocolError, TimeoutError, OSError) as exc:
            return {"status": "lookup_failed", "reconciled": False, "reasons": [str(exc)]}

        if len(vch_matches) != 1:
            return {
                "status": "verification_failed",
                "reconciled": False,
                "reasons": [f"expected_single_voucher_got_{len(vch_matches)}"],
            }

        bill_ok, bill_reasons = verify_bill_cleared_after_cancel(
            bills,
            snapshot,
            expected_company_id=self.config.bound_company_id,
        )
        if not bill_ok:
            return {
                "status": "verification_failed",
                "reconciled": False,
                "reasons": bill_reasons,
            }

        voucher = vch_matches[0]
        ok, reasons, evidence = verify_sales_voucher_post_cancel(
            voucher,
            snapshot,
            expected_company_id=self.config.bound_company_id,
            bill_outstanding_verified_cleared=True,
        )
        if not ok:
            return {
                "status": "verification_failed",
                "reconciled": False,
                "reasons": reasons,
                "verification_evidence": evidence,
            }

        resp = self.api.reconcile_dead_letter_sales_cancel(
            operation_id=operation_id,
            invoice_id=validated["invoice_id"],
            tally_voucher_guid=str(voucher["guid"]),
            tally_voucher_master_id=str(voucher["master_id"]),
            tally_voucher_number=str(voucher.get("voucher_number") or validated["tally_voucher_number"] or ""),
            verification_evidence=evidence,
            reconciliation_reason=reconciliation_reason,
            external_company_id=self.config.bound_company_id,
        )
        return {
            "status": "reconciled",
            "reconciled": True,
            "verification_evidence": evidence,
            "backend_response": resp,
        }
