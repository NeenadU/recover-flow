from typing import Any, Dict, List, Optional, Tuple

from .api_client import ApiClientError, RecoverFlowApiClient
from .company_detector import CompanyDetector, CompanyMismatchError
from .config import AgentConfig
from .outbound_xml import (
    OutboundValidationError,
    build_receipt_voucher_import_xml,
    validate_receipt_snapshot,
    verify_receipt_voucher,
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
    ) -> None:
        try:
            self.api.fail_outbound_operation(
                operation_id=op_id,
                claim_token=claim_token,
                error_code=error_code,
                error_message=error_message,
                permanent=permanent,
                retry_after_seconds=retry_after_seconds,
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
            self._safe_fail(
                op_id,
                claim_token,
                "voucher_verification_mismatch",
                f"Existing Tally voucher did not match expected snapshot: {', '.join(reasons)}",
                permanent=True,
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
