from dataclasses import dataclass, asdict
from typing import Any, Dict, Optional

from .api_client import RecoverFlowApiClient
from .company_detector import CompanyDetector
from .tally_client import TallyClient


@dataclass
class HealthStatus:
    tally_reachable: bool
    tally_error: Optional[str]
    active_company: Optional[str]
    backend_reachable: bool
    backend_error: Optional[str]
    connection_status: Optional[str]

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


class HealthMonitor:
    def __init__(
        self,
        tally_client: TallyClient,
        api_client: Optional[RecoverFlowApiClient] = None,
        bound_company_id: str = "",
        bound_company_name: str = "",
    ):
        self.tally_client = tally_client
        self.api_client = api_client
        self.bound_company_id = bound_company_id
        self.bound_company_name = bound_company_name

    def check(self) -> HealthStatus:
        tally_ok = False
        tally_err = None
        active_company = None
        try:
            self.tally_client.test_connection()
            tally_ok = True
            detector = CompanyDetector(self.tally_client)
            comp = detector.verify_company(
                bound_company_id=self.bound_company_id or None,
                bound_company_name=self.bound_company_name or None,
            )
            active_company = comp.name
        except Exception as exc:
            tally_err = str(exc)

        backend_ok = False
        backend_err = None
        conn_status = None
        if self.api_client and self.api_client.agent_token:
            try:
                hb = self.api_client.send_heartbeat()
                backend_ok = bool(hb.get("ok"))
                conn_status = hb.get("connection_status")
            except Exception as exc:
                backend_err = str(exc)
        else:
            backend_err = "Agent not paired"

        return HealthStatus(
            tally_reachable=tally_ok,
            tally_error=tally_err,
            active_company=active_company,
            backend_reachable=backend_ok,
            backend_error=backend_err,
            connection_status=conn_status,
        )
