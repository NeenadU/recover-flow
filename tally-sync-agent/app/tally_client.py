
import json
import re
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from typing import Any, Dict


_NUMERIC_CHAR_REF_PATTERN = re.compile(
    r"&#(?:([0-9]+)|[xX]([0-9A-Fa-f]+));"
)


def _is_valid_xml10_character(codepoint: int) -> bool:
    return (
        codepoint in (0x9, 0xA, 0xD)
        or 0x20 <= codepoint <= 0xD7FF
        or 0xE000 <= codepoint <= 0xFFFD
        or 0x10000 <= codepoint <= 0x10FFFF
    )


def _find_invalid_numeric_character_references(raw: str):
    invalid = []

    for match in _NUMERIC_CHAR_REF_PATTERN.finditer(raw):
        decimal_value, hexadecimal_value = match.groups()

        try:
            codepoint = (
                int(decimal_value, 10)
                if decimal_value is not None
                else int(hexadecimal_value, 16)
            )
        except ValueError:
            continue

        if not _is_valid_xml10_character(codepoint):
            invalid.append({
                "reference": match.group(0),
                "codepoint": codepoint,
            })

    return invalid


def _sanitize_invalid_numeric_character_references(raw: str) -> str:
    """Remove only numeric references forbidden by XML 1.0."""

    def replace_invalid_reference(match):
        decimal_value, hexadecimal_value = match.groups()

        try:
            codepoint = (
                int(decimal_value, 10)
                if decimal_value is not None
                else int(hexadecimal_value, 16)
            )
        except ValueError:
            return match.group(0)

        if _is_valid_xml10_character(codepoint):
            return match.group(0)

        return ""

    return _NUMERIC_CHAR_REF_PATTERN.sub(
        replace_invalid_reference,
        raw,
    )


def _get_ledger_name(element: ET.Element) -> str:
    name = (element.get("NAME") or "").strip()

    if not name:
        name = (element.findtext("NAME") or "").strip()

    return name or "<ledger name unavailable>"


def _diagnose_invalid_xml_elements(raw: str, invalid_references) -> str:
    diagnostic_xml = raw
    markers = {}

    for index, item in enumerate(invalid_references):
        marker = f"RECOVERFLOW_INVALID_XML_CHAR_{index}_"
        markers[marker] = item
        diagnostic_xml = diagnostic_xml.replace(
            item["reference"],
            marker,
            1,
        )

    try:
        root = ET.fromstring(diagnostic_xml.strip())
    except ET.ParseError:
        return "Unable to determine the containing XML element safely."

    findings = []

    def walk(element, path, current_ledger_name=None):
        tag = str(element.tag).split("}")[-1]
        current_path = f"{path}/{tag}" if path else tag

        if tag.upper() == "LEDGER":
            current_ledger_name = _get_ledger_name(element)

        if element.text:
            for marker, item in markers.items():
                if marker in element.text:
                    ledger_context = (
                        f", ledger '{current_ledger_name}'"
                        if current_ledger_name
                        else ""
                    )
                    findings.append(
                        f"{item['reference']} (U+{item['codepoint']:04X}) "
                        f"in element text at {current_path}"
                        f"{ledger_context}"
                    )

        for attribute_name, attribute_value in element.attrib.items():
            for marker, item in markers.items():
                if marker in attribute_value:
                    ledger_context = (
                        f", ledger '{current_ledger_name}'"
                        if current_ledger_name
                        else ""
                    )
                    findings.append(
                        f"{item['reference']} (U+{item['codepoint']:04X}) "
                        f"in attribute '{attribute_name}' at {current_path}"
                        f"{ledger_context}"
                    )

        for child in element:
            walk(child, current_path, current_ledger_name)

    walk(root, "")

    if not findings:
        return (
            "Invalid reference detected, but its containing element "
            "was not identified."
        )

    return "; ".join(findings[:10])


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
            return self._transport_fn(
                self.base_url,
                payload,
                self.timeout_seconds,
            )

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
            with urllib.request.urlopen(
                req,
                timeout=self.timeout_seconds,
            ) as resp:
                return resp.read().decode("utf-8", errors="replace")

        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise TallyConnectionError(
                f"Unable to reach TallyPrime at {self.base_url}: {exc}"
            ) from exc

    def request_xml(
        self,
        xml_payload: str,
        operation: str = "XML request",
    ) -> ET.Element:
        raw = self.send_raw(xml_payload)

        # TallyPrime can emit invalid XML 1.0 numeric references in
        # built-in system-ledger fields, for example &#4; in PARENT.
        # Remove only those forbidden references before parsing.
        sanitized_raw = _sanitize_invalid_numeric_character_references(raw)

        try:
            root = ET.fromstring(sanitized_raw.strip())

        except ET.ParseError as exc:
            diagnostic = ""
            invalid_references = (
                _find_invalid_numeric_character_references(raw)
            )

            if invalid_references:
                diagnostic = (
                    "\nXML diagnostic: "
                    + _diagnose_invalid_xml_elements(
                        raw,
                        invalid_references,
                    )
                )

            raise TallyProtocolError(
                f"Invalid XML returned by TallyPrime during "
                f"'{operation}': {exc}.{diagnostic}"
            ) from exc

        line_error = root.findtext(".//LINEERROR")

        if line_error:
            if (
                "no company" in line_error.lower()
                or "company not" in line_error.lower()
            ):
                raise TallyCompanyUnavailableError(line_error.strip())

            raise TallyProtocolError(
                f"TallyPrime error during '{operation}': "
                f"{line_error.strip()}"
            )

        return root

    def request_json(self, json_payload: Dict[str, Any]) -> Dict[str, Any]:
        raw = self.send_raw(json.dumps(json_payload))

        try:
            data = json.loads(raw)

        except json.JSONDecodeError as exc:
            raise TallyProtocolError(
                f"Invalid JSON returned by TallyPrime: {exc}"
            ) from exc

        if isinstance(data, dict) and data.get("error"):
            raise TallyProtocolError(
                f"TallyPrime JSON error: {data['error']}"
            )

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
            return {
                "reachable": True,
                "protocol": "json",
                "raw": data,
            }

        root = self.request_xml(
            ping_xml,
            operation="connection test",
        )
        companies = root.findall(".//COMPANY")

        return {
            "reachable": True,
            "protocol": "xml",
            "companies_detected": len(companies),
        }

    def import_receipt_voucher(self, xml_payload: str) -> Dict[str, Any]:
        """Submit a Receipt Voucher Import Data XML envelope and parse Tally response tags."""
        from .outbound_xml import parse_import_response_xml

        raw = self.send_raw(xml_payload)
        sanitized_raw = _sanitize_invalid_numeric_character_references(raw)
        try:
            root = ET.fromstring(sanitized_raw.strip())
        except ET.ParseError as exc:
            raise TallyProtocolError(
                f"Invalid XML returned by TallyPrime during 'receipt voucher import': {exc}"
            ) from exc

        return parse_import_response_xml(root)

    def find_bill_outstanding_for_cancel(
        self,
        bill_ref: str,
        party_name: str,
        company_name: str = "",
    ) -> list[Dict[str, Any]]:
        """Query TallyPrime for exact bill-wise outstanding before Sales Voucher cancellation."""
        from .outbound_xml import build_find_bill_outstanding_xml, parse_bill_outstanding_xml

        query_xml = build_find_bill_outstanding_xml(
            bill_ref=bill_ref,
            party_name=party_name,
            company_name=company_name or None,
        )
        root = self.request_xml(query_xml, operation="bill outstanding lookup")
        return parse_bill_outstanding_xml(root, bill_ref=bill_ref, party_name=party_name)

    def find_receipt_voucher_by_remote_id(
        self,
        remote_id: str,
        company_name: str = "",
    ) -> list[Dict[str, Any]]:
        """Query TallyPrime for existing Receipt voucher(s) matching deterministic REMOTEID."""
        from .outbound_xml import build_find_receipt_by_remote_id_xml, parse_receipt_lookup_xml

        query_xml = build_find_receipt_by_remote_id_xml(
            remote_id=remote_id,
            company_name=company_name or None,
        )
        root = self.request_xml(query_xml, operation="receipt voucher lookup")
        return parse_receipt_lookup_xml(root, remote_id=remote_id)

    def import_customer_ledger(self, xml_payload: str) -> Dict[str, Any]:
        """Submit a Customer Ledger Import Data XML envelope and parse Tally response tags."""
        from .outbound_xml import parse_import_response_xml

        raw = self.send_raw(xml_payload)
        sanitized_raw = _sanitize_invalid_numeric_character_references(raw)
        try:
            root = ET.fromstring(sanitized_raw.strip())
        except ET.ParseError as exc:
            raise TallyProtocolError(
                f"Invalid XML returned by TallyPrime during 'customer ledger import': {exc}"
            ) from exc

        return parse_import_response_xml(root)

    def find_bill_outstanding_for_cancel(
        self,
        bill_ref: str,
        party_name: str,
        company_name: str = "",
    ) -> list[Dict[str, Any]]:
        """Query TallyPrime for exact bill-wise outstanding before Sales Voucher cancellation."""
        from .outbound_xml import build_find_bill_outstanding_xml, parse_bill_outstanding_xml

        query_xml = build_find_bill_outstanding_xml(
            bill_ref=bill_ref,
            party_name=party_name,
            company_name=company_name or None,
        )
        root = self.request_xml(query_xml, operation="bill outstanding lookup")
        return parse_bill_outstanding_xml(root, bill_ref=bill_ref, party_name=party_name)

    def find_customer_ledger_by_marker(
        self,
        idempotency_key: str,
        company_name: str = "",
    ) -> list[Dict[str, Any]]:
        """Query TallyPrime for existing Customer Ledger(s) matching deterministic NARRATION marker."""
        from .outbound_xml import build_find_ledger_by_marker_xml, parse_ledger_marker_lookup_xml

        query_xml = build_find_ledger_by_marker_xml(
            idempotency_key=idempotency_key,
            company_name=company_name or None,
        )
        root = self.request_xml(query_xml, operation="customer ledger marker lookup")
        return parse_ledger_marker_lookup_xml(root, idempotency_key=idempotency_key)

    def import_sales_voucher(self, xml_payload: str) -> Dict[str, Any]:
        """Submit a Sales Voucher Import Data XML envelope and parse Tally response tags."""
        from .outbound_xml import parse_import_response_xml

        raw = self.send_raw(xml_payload)
        sanitized_raw = _sanitize_invalid_numeric_character_references(raw)
        try:
            root = ET.fromstring(sanitized_raw.strip())
        except ET.ParseError as exc:
            raise TallyProtocolError(
                f"Invalid XML returned by TallyPrime during 'sales voucher import': {exc}"
            ) from exc

        return parse_import_response_xml(root)

    def find_bill_outstanding_for_cancel(
        self,
        bill_ref: str,
        party_name: str,
        company_name: str = "",
    ) -> list[Dict[str, Any]]:
        """Query TallyPrime for exact bill-wise outstanding before Sales Voucher cancellation."""
        from .outbound_xml import build_find_bill_outstanding_xml, parse_bill_outstanding_xml

        query_xml = build_find_bill_outstanding_xml(
            bill_ref=bill_ref,
            party_name=party_name,
            company_name=company_name or None,
        )
        root = self.request_xml(query_xml, operation="bill outstanding lookup")
        return parse_bill_outstanding_xml(root, bill_ref=bill_ref, party_name=party_name)

    def find_sales_voucher_by_remote_id(
        self,
        remote_id: str,
        company_name: str = "",
    ) -> list[Dict[str, Any]]:
        """Query TallyPrime for existing Sales voucher(s) matching deterministic REMOTEID/marker."""
        from .outbound_xml import build_find_sales_voucher_by_remote_id_xml, parse_sales_voucher_lookup_xml

        query_xml = build_find_sales_voucher_by_remote_id_xml(
            remote_id=remote_id,
            company_name=company_name or None,
        )
        root = self.request_xml(query_xml, operation="sales voucher lookup")
        return parse_sales_voucher_lookup_xml(root, remote_id=remote_id)

    def find_sales_voucher_by_guid(
        self,
        voucher_guid: str,
        company_name: str = "",
    ) -> list[Dict[str, Any]]:
        """Query TallyPrime for a single Sales voucher by exact GUID."""
        from .outbound_xml import build_find_sales_voucher_by_guid_xml, parse_sales_voucher_by_guid_xml

        query_xml = build_find_sales_voucher_by_guid_xml(
            voucher_guid=voucher_guid,
            company_name=company_name or None,
        )
        root = self.request_xml(query_xml, operation="sales voucher GUID lookup")
        return parse_sales_voucher_by_guid_xml(root, voucher_guid=voucher_guid)

    def cancel_sales_voucher(self, xml_payload: str) -> Dict[str, Any]:
        """Submit an ACTION='Cancel' Sales Voucher Import Data XML envelope and parse Tally response."""
        from .outbound_xml import parse_import_response_xml

        raw = self.send_raw(xml_payload)
        sanitized_raw = _sanitize_invalid_numeric_character_references(raw)
        try:
            root = ET.fromstring(sanitized_raw.strip())
        except ET.ParseError as exc:
            raise TallyProtocolError(
                f"Invalid XML returned by TallyPrime during 'sales voucher cancel': {exc}"
            ) from exc

        return parse_import_response_xml(root)

    def find_bill_outstanding_for_cancel(
        self,
        bill_ref: str,
        party_name: str,
        company_name: str = "",
    ) -> list[Dict[str, Any]]:
        """Query TallyPrime for exact bill-wise outstanding before Sales Voucher cancellation."""
        from .outbound_xml import build_find_bill_outstanding_xml, parse_bill_outstanding_xml

        query_xml = build_find_bill_outstanding_xml(
            bill_ref=bill_ref,
            party_name=party_name,
            company_name=company_name or None,
        )
        root = self.request_xml(query_xml, operation="bill outstanding lookup")
        return parse_bill_outstanding_xml(root, bill_ref=bill_ref, party_name=party_name)
