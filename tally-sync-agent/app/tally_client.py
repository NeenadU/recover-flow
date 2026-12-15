import json
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from typing import Any, Dict, Optional


class TallyConnectionError(Exception):
    """Raised when TallyPrime cannot be reached at the configured host/port."""


class TallyProtocolError(Exception):
    """Raised when TallyPrime returns malformed XML/JSON or an unexpected error envelope."""


class TallyCompanyUnavailableError(Exception):
    """Raised when no active Tally company is loaded or the requested company is closed."""


class TallyClient:
    """Configurable local HTTP client for TallyPrime XML/HTTP and JSON interfaces."""

    def __init__(
        self,
        host: str = "localhost",
        port: int = 9000,
        protocol: str = "xml",
        timeout_seconds: int = 30,
        transport_fn=None,
    ):
        self.host = host
        self.port = port
        self.protocol = protocol.lower()
        self.timeout_seconds = timeout_seconds
        self.base_url = f"http://{host}:{port}"
        self._transport_fn = transport_fn

    def send_raw(self, payload: str) -> str:
        if self._transport_fn is not None:
            return self._transport_fn(self.base_url, payload, self.timeout_seconds)

        headers = {
            "Content-Type": "application/json; charset=utf-8"
            if self.protocol == "json"
            else "application/xml; charset=utf-8"
        }
        req = urllib.request.Request(
            self.base_url,
            data=payload.encode("utf-8"),
            headers=headers,
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout_seconds) as resp:
                return resp.read().decode("utf-8", errors="replace")
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise TallyConnectionError(
                f"Unable to reach TallyPrime at {self.base_url}: {exc}"
            ) from exc

    def request_xml(self, xml_payload: str) -> ET.Element:
        raw = self.send_raw(xml_payload)
        try:
            root = ET.fromstring(raw.strip())
        except ET.ParseError as exc:
            raise TallyProtocolError(f"Invalid XML returned by TallyPrime: {exc}") from exc

        line_error = root.findtext(".//LINEERROR")
        if line_error:
            if "no company" in line_error.lower() or "company not" in line_error.lower():
                raise TallyCompanyUnavailableError(line_error.strip())
            raise TallyProtocolError(f"TallyPrime error: {line_error.strip()}")
        return root

    def request_json(self, json_payload: Dict[str, Any]) -> Dict[str, Any]:
        raw = self.send_raw(json.dumps(json_payload))
        try:
            data = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise TallyProtocolError(f"Invalid JSON returned by TallyPrime: {exc}") from exc
        if isinstance(data, dict) and data.get("error"):
            raise TallyProtocolError(f"TallyPrime JSON error: {data['error']}")
        return data

    def test_connection(self) -> Dict[str, Any]:
        """Tests whether TallyPrime HTTP server is reachable and responding."""
        ping_xml = """<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>List of Companies</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="List of Companies">
            <TYPE>Company</TYPE>
            <FETCH>NAME,GUID</FETCH>
          </COLLECTION>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>"""
        if self.protocol == "json":
            data = self.request_json({"request": "ListOfCompanies"})
            return {"reachable": True, "protocol": "json", "raw": data}

        root = self.request_xml(ping_xml)
        companies = root.findall(".//COMPANY")
        return {
            "reachable": True,
            "protocol": "xml",
            "companies_detected": len(companies),
        }
