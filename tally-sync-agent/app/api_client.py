import json
import urllib.error
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

from .retry_manager import NonRetryableError


class ApiClientError(Exception):
    """Raised on RecoverFlow backend communication errors."""


class RecoverFlowApiClient:
    """Outbound HTTPS client to RecoverFlow Supabase Edge Functions."""

    def __init__(
        self,
        api_base_url: str,
        supabase_anon_key: str,
        agent_token: Optional[str] = None,
        timeout_seconds: int = 30,
        http_post_fn=None,
    ):
        self.api_base_url = api_base_url.rstrip("/")
        self.supabase_anon_key = supabase_anon_key
        self.agent_token = agent_token
        self.timeout_seconds = timeout_seconds
        self._http_post_fn = http_post_fn

    def _post(
        self,
        function_name: str,
        payload: Dict[str, Any],
        require_agent_auth: bool = True,
        additional_non_retryable_statuses: Tuple[int, ...] = (),
    ) -> Dict[str, Any]:
        url = f"{self.api_base_url}/{function_name}"
        headers: Dict[str, str] = {
            "Content-Type": "application/json",
            "apikey": self.supabase_anon_key,
        }
        if require_agent_auth:
            if not self.agent_token:
                raise NonRetryableError("Agent is not paired. Run 'pair' first.")
            headers["Authorization"] = f"Bearer {self.agent_token}"

        if self._http_post_fn is not None:
            return self._http_post_fn(url, headers, payload, self.timeout_seconds)

        req = urllib.request.Request(
            url,
            data=json.dumps(payload).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout_seconds) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as exc:
            err_body = exc.read().decode("utf-8", errors="replace")
            if exc.code in (401, 403, 409) or exc.code in additional_non_retryable_statuses:
                raise NonRetryableError(f"HTTP {exc.code}: {err_body}") from exc
            raise ApiClientError(f"HTTP {exc.code}: {err_body}") from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise ApiClientError(f"Network error contacting RecoverFlow API: {exc}") from exc

    def exchange_pairing_code(
        self,
        pairing_code: str,
        agent_name: str,
        agent_version: str,
        machine_info: Dict[str, Any],
    ) -> Dict[str, Any]:
        return self._post(
            "tally-pair",
            {
                "action": "exchange",
                "pairing_code": pairing_code,
                "agent_name": agent_name,
                "agent_version": agent_version,
                "machine_info": machine_info,
            },
            require_agent_auth=False,
        )

    def send_heartbeat(self, machine_info: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        return self._post(
            "tally-pair",
            {
                "action": "heartbeat",
                "machine_info": machine_info or {},
            },
        )

    def report_companies(self, companies: List[Dict[str, Any]]) -> Dict[str, Any]:
        return self._post(
            "tally-pair",
            {
                "action": "report_companies",
                "companies": companies,
            },
        )

    def start_sync_run(
        self,
        external_company_id: str,
        external_company_name: str,
        sync_type: str = "incremental",
    ) -> Dict[str, Any]:
        return self._post(
            "tally-sync",
            {
                "action": "start_run",
                "external_company_id": external_company_id,
                "external_company_name": external_company_name,
                "sync_type": sync_type,
            },
        )

    def push_batch(
        self,
        sync_log_id: str,
        external_company_id: str,
        entity_type: str,
        records: List[Dict[str, Any]],
        checkpoint: Optional[str] = None,
    ) -> Dict[str, Any]:
        return self._post(
            "tally-sync",
            {
                "action": "push_batch",
                "sync_log_id": sync_log_id,
                "external_company_id": external_company_id,
                "entity_type": entity_type,
                "records": records,
                "checkpoint": checkpoint,
            },
        )

    def reconcile_customer_balances(
        self,
        sync_log_id: str,
        external_company_id: str,
        records: List[Dict[str, Any]],
        final_batch: bool = True,
    ) -> Dict[str, Any]:
        """Compare Tally closing balances after all ledger and voucher batches finish."""
        return self._post(
            "tally-sync",
            {
                "action": "reconcile_customer_balances",
                "sync_log_id": sync_log_id,
                "external_company_id": external_company_id,
                "records": records,
                "final_batch": final_batch,
            },
            additional_non_retryable_statuses=(400, 404, 405, 413, 415, 422),
        )

    def complete_sync_run(
        self,
        sync_log_id: str,
        status: str = "completed",
        error_message: Optional[str] = None,
    ) -> Dict[str, Any]:
        return self._post(
            "tally-sync",
            {
                "action": "complete_run",
                "sync_log_id": sync_log_id,
                "status": status,
                "error_message": error_message,
            },
        )

    def reconcile_missing(
        self,
        sync_log_id: str,
        external_company_id: str,
        seen_invoice_external_ids: List[str],
        seen_payment_external_ids: List[str],
        checkpoint: str,
        scan_complete: bool = True,
    ) -> Dict[str, Any]:
        return self._post(
            "tally-sync",
            {
                "action": "reconcile_missing",
                "sync_log_id": sync_log_id,
                "external_company_id": external_company_id,
                "seen_invoice_external_ids": seen_invoice_external_ids,
                "seen_payment_external_ids": seen_payment_external_ids,
                "checkpoint": checkpoint,
                "scan_complete": bool(scan_complete),
            },
        )
