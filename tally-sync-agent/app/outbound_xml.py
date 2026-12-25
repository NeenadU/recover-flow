from collections import Counter
from datetime import datetime
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import re
from typing import Any, Dict, List, Optional, Tuple
import xml.etree.ElementTree as ET
from xml.sax.saxutils import escape as _xml_escape

_INVALID_XML10_CHARS = re.compile(r"[\x00-\x08\x0B\x0C\x0E-\x1F]")
_ALLOWED_SOURCES = {"manual", "excel", "csv"}
_CORRELATION_TAG_PREFIX = "[RF-KEY:"
_CORRELATION_TAG_SUFFIX = "]"
_RECEIPT_LOOKUP_FETCH = (
    "GUID,MASTERID,ALTERID,REMOTEID,VOUCHERNUMBER,VOUCHERTYPENAME,DATE,"
    "PARTYLEDGERNAME,AMOUNT,ISCANCELLED,ISDELETED,NARRATION,"
    "ALLLEDGERENTRIES.LEDGERNAME,ALLLEDGERENTRIES.ISDEEMEDPOSITIVE,ALLLEDGERENTRIES.AMOUNT,"
    "ALLLEDGERENTRIES.BILLALLOCATIONS.NAME,ALLLEDGERENTRIES.BILLALLOCATIONS.BILLTYPE,"
    "ALLLEDGERENTRIES.BILLALLOCATIONS.AMOUNT"
)


def format_correlation_marker(idempotency_key: str) -> str:
    """Format the deterministic RecoverFlow correlation marker stored in Tally NARRATION."""
    clean = _INVALID_XML10_CHARS.sub("", idempotency_key.strip()).replace("\r", "").replace("\n", "")
    if not clean or "]" in clean:
        raise OutboundValidationError("idempotency_key contains invalid characters for correlation marker.")
    marker = f"{_CORRELATION_TAG_PREFIX}{clean}{_CORRELATION_TAG_SUFFIX}"
    if len(marker) > 500:
        raise OutboundValidationError("idempotency_key exceeds maximum correlation marker length.")
    return marker


class OutboundValidationError(ValueError):
    """Raised when an outbound receipt snapshot fails local accounting validation."""


def escape_xml(value: Any) -> str:
    """Strip forbidden XML 1.0 control characters and escape XML entities."""
    cleaned = _INVALID_XML10_CHARS.sub("", str(value if value is not None else ""))
    return _xml_escape(cleaned, {'"': "&quot;", "'": "&apos;"})


def parse_decimal_2dp(value: Any, field_name: str) -> Decimal:
    try:
        dec = Decimal(str(value).replace(",", "").strip())
    except (InvalidOperation, ValueError, TypeError) as exc:
        raise OutboundValidationError(f"Invalid numeric value for {field_name}: {value!r}") from exc
    if not dec.is_finite():
        raise OutboundValidationError(f"Non-finite numeric value for {field_name}: {value!r}")
    return dec.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def format_tally_date(date_str: str) -> str:
    """Validate YYYY-MM-DD (or YYYYMMDD) calendar date and return YYYYMMDD for TallyPrime."""
    raw = (date_str or "").strip()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", raw):
        dt = datetime.strptime(raw, "%Y-%m-%d")
        return dt.strftime("%Y%m%d")
    if re.fullmatch(r"\d{8}", raw):
        dt = datetime.strptime(raw, "%Y%m%d")
        return dt.strftime("%Y%m%d")
    raise OutboundValidationError(f"Invalid payment_date format: {date_str!r}")


def _company_var(company_name: Optional[str]) -> str:
    if not company_name or not company_name.strip():
        return ""
    return f"<SVCURRENTCOMPANY>{escape_xml(company_name.strip())}</SVCURRENTCOMPANY>"


def _tdl_string_escape(value: str) -> str:
    return value.replace('"', '""').replace("\r", " ").replace("\n", " ").strip()


def validate_receipt_snapshot(
    snapshot: Dict[str, Any],
    expected_company_id: Optional[str] = None,
) -> Dict[str, Any]:
    """Validate Migration 013 payload_snapshot strictly before generating Tally XML."""
    if not isinstance(snapshot, dict):
        raise OutboundValidationError("Outbound payload_snapshot must be a JSON object.")

    source = str(snapshot.get("source") or "").strip().lower()
    if source not in _ALLOWED_SOURCES:
        raise OutboundValidationError(f"Unsupported payment source for outbound export: {source!r}")

    company_id = str(snapshot.get("external_company_id") or "").strip()
    if not company_id:
        raise OutboundValidationError("Missing external_company_id in payload_snapshot.")
    if expected_company_id and company_id != expected_company_id.strip():
        raise OutboundValidationError(
            f"Company binding mismatch: snapshot={company_id!r}, agent={expected_company_id.strip()!r}"
        )

    idempotency_key = str(snapshot.get("idempotency_key") or "").strip()
    if not idempotency_key:
        raise OutboundValidationError("Missing idempotency_key in payload_snapshot.")

    party_ledger = str(snapshot.get("party_ledger_name") or "").strip()
    if not party_ledger:
        raise OutboundValidationError("Missing party_ledger_name in payload_snapshot.")

    cash_bank_ledger = str(snapshot.get("cash_bank_ledger_name") or "").strip()
    if not cash_bank_ledger:
        raise OutboundValidationError("Missing cash_bank_ledger_name in payload_snapshot.")

    amount = parse_decimal_2dp(snapshot.get("amount"), "amount")
    if amount <= Decimal("0.00"):
        raise OutboundValidationError("Payment amount must be greater than zero.")

    tally_date = format_tally_date(str(snapshot.get("payment_date") or ""))

    raw_allocs = snapshot.get("allocations")
    if not isinstance(raw_allocs, list) or len(raw_allocs) == 0:
        raise OutboundValidationError("Payment must have at least one mapped bill-wise allocation.")

    allocations: List[Dict[str, Any]] = []
    alloc_sum = Decimal("0.00")
    for idx, alloc in enumerate(raw_allocs):
        if not isinstance(alloc, dict):
            raise OutboundValidationError(f"Allocation at index {idx} must be an object.")
        bill_ref = str(alloc.get("tally_bill_ref") or "").strip()
        if not bill_ref:
            raise OutboundValidationError(f"Allocation at index {idx} is missing tally_bill_ref.")
        alloc_amt = parse_decimal_2dp(alloc.get("amount"), f"allocations[{idx}].amount")
        if alloc_amt <= Decimal("0.00"):
            raise OutboundValidationError(f"Allocation at index {idx} must be greater than zero.")
        alloc_sum += alloc_amt
        allocations.append({
            "tally_bill_ref": bill_ref,
            "amount": alloc_amt,
            "invoice_number": str(alloc.get("invoice_number") or "").strip(),
        })

    if alloc_sum.quantize(Decimal("0.01")) != amount:
        raise OutboundValidationError(
            f"Allocation total ({alloc_sum:.2f}) does not equal payment amount ({amount:.2f})."
        )

    payment_id = str(snapshot.get("payment_id") or "").strip()
    tx_ref = str(snapshot.get("transaction_reference") or "").strip()
    notes = str(snapshot.get("notes") or "").strip()
    marker = format_correlation_marker(idempotency_key)
    narration_parts = [marker, f"RecoverFlow Payment {payment_id}" if payment_id else "RecoverFlow Payment"]
    if tx_ref:
        narration_parts.append(f"Ref: {tx_ref}")
    if notes:
        narration_parts.append(notes)

    return {
        "idempotency_key": idempotency_key,
        "payment_id": payment_id,
        "external_company_id": company_id,
        "tally_date": tally_date,
        "amount": amount,
        "party_ledger_name": party_ledger,
        "cash_bank_ledger_name": cash_bank_ledger,
        "narration": " | ".join(narration_parts)[:500],
        "allocations": allocations,
    }


def build_receipt_voucher_import_xml(
    snapshot: Dict[str, Any],
    company_name: Optional[str] = None,
    expected_company_id: Optional[str] = None,
) -> str:
    """Build TallyPrime Import Data XML envelope for a Receipt Voucher with Agst Ref bills."""
    v = validate_receipt_snapshot(snapshot, expected_company_id=expected_company_id)

    bill_xml = "\n".join(
        f"""              <BILLALLOCATIONS.LIST>
                <NAME>{escape_xml(a["tally_bill_ref"])}</NAME>
                <BILLTYPE>Agst Ref</BILLTYPE>
                <AMOUNT>{a["amount"]:.2f}</AMOUNT>
              </BILLALLOCATIONS.LIST>"""
        for a in v["allocations"]
    )

    return f"""<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Import Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>Vouchers</REPORTNAME>
        <STATICVARIABLES>
          {_company_var(company_name)}
        </STATICVARIABLES>
      </REQUESTDESC>
      <REQUESTDATA>
        <TALLYMESSAGE xmlns:UDF="TallyUDF">
          <VOUCHER REMOTEID="{escape_xml(v["idempotency_key"])}" VCHTYPE="Receipt" ACTION="Create">
            <DATE>{v["tally_date"]}</DATE>
            <VOUCHERTYPENAME>Receipt</VOUCHERTYPENAME>
            <PARTYLEDGERNAME>{escape_xml(v["party_ledger_name"])}</PARTYLEDGERNAME>
            <NARRATION>{escape_xml(v["narration"])}</NARRATION>
            <ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>{escape_xml(v["party_ledger_name"])}</LEDGERNAME>
              <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
              <AMOUNT>{v["amount"]:.2f}</AMOUNT>
{bill_xml}
            </ALLLEDGERENTRIES.LIST>
            <ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>{escape_xml(v["cash_bank_ledger_name"])}</LEDGERNAME>
              <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>
              <AMOUNT>-{v["amount"]:.2f}</AMOUNT>
            </ALLLEDGERENTRIES.LIST>
          </VOUCHER>
        </TALLYMESSAGE>
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>"""


def build_find_receipt_by_remote_id_xml(
    remote_id: str,
    company_name: Optional[str] = None,
) -> str:
    """Build TDL Export Collection query to look up a Receipt voucher by correlation marker.

    Uses the live-verified `$Narration Containing "[RF-KEY:<id>]"` predicate because stock
    TallyPrime overwrites Create-time REMOTEID and fails combined `$RemoteID OR $Narration` filters.
    Explicit dotted FETCH paths are required so nested BILLALLOCATIONS.LIST returns NAME and BILLTYPE.
    """
    clean_id = _tdl_string_escape(remote_id)
    if not clean_id:
        raise OutboundValidationError("remote_id is required for Tally lookup.")
    marker = _tdl_string_escape(format_correlation_marker(clean_id))
    escaped_marker = escape_xml(marker)

    return f"""<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>RecoverFlowReceiptLookup</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
        {_company_var(company_name)}
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="RecoverFlowReceiptLookup">
            <TYPE>Voucher</TYPE>
            <FILTER>RecoverFlowRemoteIdFilter</FILTER>
            <FETCH>{_RECEIPT_LOOKUP_FETCH}</FETCH>
          </COLLECTION>
          <SYSTEM TYPE="Formulae" NAME="RecoverFlowRemoteIdFilter">$Narration Containing "{escaped_marker}"</SYSTEM>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>"""


def _parse_int_tag(root: ET.Element, tag: str) -> int:
    raw = (root.findtext(f".//{tag}") or "0").strip()
    try:
        return int(raw)
    except ValueError:
        return 0


def parse_import_response_xml(root: ET.Element) -> Dict[str, Any]:
    """Parse TallyPrime Import Data response counters and error diagnostics."""
    return {
        "created": _parse_int_tag(root, "CREATED"),
        "altered": _parse_int_tag(root, "ALTERED"),
        "deleted": _parse_int_tag(root, "DELETED"),
        "ignored": _parse_int_tag(root, "IGNORED"),
        "errors": _parse_int_tag(root, "ERRORS"),
        "exceptions": _parse_int_tag(root, "EXCEPTIONS"),
        "last_vch_id": (root.findtext(".//LASTVCHID") or "").strip() or None,
        "last_vch_master_id": (root.findtext(".//LASTVCHMASTERID") or "").strip() or None,
        "line_error": (root.findtext(".//LINEERROR") or "").strip() or None,
    }


def parse_receipt_lookup_xml(root: ET.Element, remote_id: str) -> List[Dict[str, Any]]:
    """Parse TDL lookup XML for vouchers matching the exact RecoverFlow identifier.

    Accepts a voucher only when REMOTEID, GUID, or the deterministic [RF-KEY:<id>] marker
    in NARRATION matches ``remote_id`` exactly. Vouchers missing all identifiers or carrying
    a different identifier are ignored safely.
    """
    target = remote_id.strip()
    marker = format_correlation_marker(target)
    matches: List[Dict[str, Any]] = []

    for vch in root.findall(".//VOUCHER"):
        vch_remote_id = (vch.get("REMOTEID") or vch.findtext("REMOTEID") or "").strip()
        guid = (vch.findtext("GUID") or "").strip()
        master_id = (vch.findtext("MASTERID") or "").strip() or None
        narration = (vch.findtext("NARRATION") or "").strip()

        id_matched = (
            (vch_remote_id and vch_remote_id == target)
            or (guid and guid == target)
            or (marker in narration)
        )
        if not id_matched:
            continue

        vch_num = (vch.findtext("VOUCHERNUMBER") or "").strip() or None
        vch_type = (vch.get("VCHTYPE") or vch.findtext("VOUCHERTYPENAME") or "").strip()
        date_raw = (vch.findtext("DATE") or "").strip()
        party = (vch.findtext("PARTYLEDGERNAME") or "").strip()
        is_cancelled = (vch.findtext("ISCANCELLED") or "No").strip().lower() == "yes"
        is_deleted = (vch.findtext("ISDELETED") or "No").strip().lower() == "yes"

        party_amount: Optional[Decimal] = None
        cash_bank_ledger: Optional[str] = None
        bill_allocs: List[Dict[str, Any]] = []

        for entry in vch.findall(".//ALLLEDGERENTRIES.LIST"):
            ledger_name = (entry.findtext("LEDGERNAME") or "").strip()
            amt_raw = (entry.findtext("AMOUNT") or "").strip()
            is_deemed_pos = (entry.findtext("ISDEEMEDPOSITIVE") or "").strip().lower() == "yes"

            if ledger_name and ledger_name.lower() == party.lower() and amt_raw:
                try:
                    party_amount = abs(parse_decimal_2dp(amt_raw, "party_amount"))
                except OutboundValidationError:
                    party_amount = None
                for bill in entry.findall(".//BILLALLOCATIONS.LIST"):
                    b_name = (bill.findtext("NAME") or "").strip()
                    b_type = (bill.findtext("BILLTYPE") or "").strip()
                    b_amt_raw = (bill.findtext("AMOUNT") or "").strip()
                    if b_name and b_amt_raw:
                        try:
                            b_amt = abs(parse_decimal_2dp(b_amt_raw, "bill_amount"))
                            bill_allocs.append({
                                "tally_bill_ref": b_name,
                                "bill_type": b_type,
                                "amount": b_amt,
                            })
                        except OutboundValidationError:
                            pass
            elif ledger_name and is_deemed_pos:
                cash_bank_ledger = ledger_name

        if party_amount is None:
            raw_vch_amt = (vch.findtext("AMOUNT") or "").strip()
            if raw_vch_amt:
                try:
                    party_amount = abs(parse_decimal_2dp(raw_vch_amt, "amount"))
                except OutboundValidationError:
                    party_amount = None

        if guid or master_id:
            matches.append({
                "guid": guid or master_id,
                "master_id": master_id,
                "voucher_number": vch_num,
                "voucher_type": vch_type,
                "remote_id": vch_remote_id or target,
                "date": date_raw,
                "party_ledger_name": party,
                "cash_bank_ledger_name": cash_bank_ledger,
                "amount": party_amount,
                "bill_allocations": bill_allocs,
                "is_cancelled": is_cancelled or is_deleted,
                "narration": narration,
                "matched_by_correlation_marker": marker in narration,
            })

    return matches


def verify_receipt_voucher(
    voucher: Dict[str, Any],
    snapshot: Dict[str, Any],
    expected_company_id: Optional[str] = None,
) -> Tuple[bool, List[str]]:
    """Verify read-back voucher from TallyPrime matches the validated outbound snapshot."""
    v = validate_receipt_snapshot(snapshot, expected_company_id=expected_company_id)
    reasons: List[str] = []

    if voucher.get("is_cancelled"):
        reasons.append("voucher_cancelled_or_deleted")

    if str(voucher.get("voucher_type") or "").strip().lower() != "receipt":
        reasons.append(f"voucher_type_mismatch:{voucher.get('voucher_type')!r}")

    if str(voucher.get("date") or "").strip() != v["tally_date"]:
        reasons.append(f"date_mismatch:{voucher.get('date')!r}!={v['tally_date']!r}")

    if str(voucher.get("party_ledger_name") or "").strip().lower() != v["party_ledger_name"].lower():
        reasons.append(f"party_ledger_mismatch:{voucher.get('party_ledger_name')!r}!={v['party_ledger_name']!r}")

    if str(voucher.get("cash_bank_ledger_name") or "").strip().lower() != v["cash_bank_ledger_name"].lower():
        reasons.append(
            f"cash_bank_ledger_mismatch:{voucher.get('cash_bank_ledger_name')!r}!={v['cash_bank_ledger_name']!r}"
        )

    vch_amt = voucher.get("amount")
    if vch_amt is None or vch_amt != v["amount"]:
        reasons.append(f"amount_mismatch:{vch_amt!r}!={v['amount']!r}")

    expected_bills = Counter(
        (a["tally_bill_ref"].strip().lower(), f"{a['amount']:.2f}")
        for a in v["allocations"]
    )
    actual_bills = Counter(
        (str(a.get("tally_bill_ref") or "").strip().lower(), f"{a['amount']:.2f}")
        for a in voucher.get("bill_allocations", [])
        if str(a.get("bill_type") or "").strip().lower() == "agst ref"
    )
    if actual_bills != expected_bills:
        reasons.append("bill_allocations_mismatch")

    return (len(reasons) == 0, reasons)
