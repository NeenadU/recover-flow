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
        alter_id_raw = (vch.findtext("ALTERID") or "").strip() or None
        is_cancelled_flag = (vch.findtext("ISCANCELLED") or "No").strip().lower() == "yes"
        is_deleted_flag = (vch.findtext("ISDELETED") or "No").strip().lower() == "yes"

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
                "is_cancelled": is_cancelled_flag or is_deleted_flag,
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


def validate_sales_cancel_snapshot(
    snapshot: Dict[str, Any],
    expected_company_id: Optional[str] = None,
) -> Dict[str, Any]:
    """Validate Migration 022 cancel_sales_voucher payload_snapshot before querying or cancelling in Tally."""
    if not isinstance(snapshot, dict):
        raise OutboundValidationError("Outbound sales cancellation payload_snapshot must be a JSON object.")

    company_id = str(snapshot.get("external_company_id") or "").strip()
    if not company_id:
        raise OutboundValidationError("Missing external_company_id in sales cancellation payload_snapshot.")
    if expected_company_id and company_id != expected_company_id.strip():
        raise OutboundValidationError(
            f"Company binding mismatch: snapshot={company_id!r}, agent={expected_company_id.strip()!r}"
        )

    idempotency_key = str(snapshot.get("idempotency_key") or "").strip()
    if not idempotency_key:
        raise OutboundValidationError("Missing idempotency_key in sales cancellation payload_snapshot.")

    invoice_id = str(snapshot.get("invoice_id") or "").strip()
    if not invoice_id:
        raise OutboundValidationError("Missing invoice_id in sales cancellation payload_snapshot.")

    invoice_number = str(snapshot.get("invoice_number") or "").strip()
    if not invoice_number:
        raise OutboundValidationError("Missing invoice_number in sales cancellation payload_snapshot.")

    tally_date = format_tally_date(str(snapshot.get("invoice_date") or ""))
    total_amount = parse_decimal_2dp(snapshot.get("total_amount"), "total_amount")
    if total_amount <= Decimal("0.00"):
        raise OutboundValidationError("total_amount must be > 0 for sales cancellation.")

    tally_voucher_guid = str(snapshot.get("tally_voucher_guid") or "").strip()
    if not tally_voucher_guid:
        raise OutboundValidationError("Missing tally_voucher_guid in sales cancellation payload_snapshot.")

    tally_voucher_number = str(snapshot.get("tally_voucher_number") or "").strip() or None

    tally_bill_ref = str(snapshot.get("tally_bill_ref") or "").strip()
    if not tally_bill_ref:
        raise OutboundValidationError("Missing tally_bill_ref in sales cancellation payload_snapshot.")

    party_ledger_name = str(snapshot.get("party_ledger_name") or "").strip()
    if not party_ledger_name:
        raise OutboundValidationError("Missing party_ledger_name in sales cancellation payload_snapshot.")

    reason = str(snapshot.get("cancellation_reason") or "").strip()
    if len(reason) < 3 or len(reason) > 500:
        raise OutboundValidationError("cancellation_reason must be 3-500 characters.")

    expected_version_raw = snapshot.get("external_version")
    expected_version: Optional[int] = None
    if expected_version_raw is not None and str(expected_version_raw).strip() != "":
        try:
            expected_version = int(str(expected_version_raw).strip())
        except ValueError as exc:
            raise OutboundValidationError(f"Invalid external_version in snapshot: {expected_version_raw!r}") from exc
        if expected_version < 0:
            raise OutboundValidationError("external_version cannot be negative.")

    return {
        "idempotency_key": idempotency_key,
        "external_company_id": company_id,
        "invoice_id": invoice_id,
        "invoice_number": invoice_number,
        "tally_date": tally_date,
        "total_amount": total_amount,
        "tally_voucher_guid": tally_voucher_guid,
        "tally_voucher_number": tally_voucher_number,
        "tally_bill_ref": tally_bill_ref,
        "party_ledger_name": party_ledger_name,
        "party_ledger_guid": str(snapshot.get("party_ledger_guid") or "").strip() or None,
        "cancellation_reason": reason,
        "expected_external_version": expected_version,
    }


def build_find_sales_voucher_by_guid_xml(
    voucher_guid: str,
    company_name: Optional[str] = None,
) -> str:
    """Build TDL Export Collection query to fetch a single Sales voucher by exact GUID."""
    clean_guid = _tdl_string_escape(voucher_guid)
    if not clean_guid:
        raise OutboundValidationError("voucher_guid is required for Sales voucher GUID lookup.")
    escaped_guid = escape_xml(clean_guid)

    return f"""<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>RecoverFlowSalesGuidLookup</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
        {_company_var(company_name)}
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="RecoverFlowSalesGuidLookup">
            <TYPE>Voucher</TYPE>
            <FILTER>RecoverFlowSalesGuidFilter</FILTER>
            <FETCH>{_SALES_LOOKUP_FETCH}</FETCH>
          </COLLECTION>
          <SYSTEM TYPE="Formulae" NAME="RecoverFlowSalesGuidFilter">$VoucherTypeName = "Sales" AND $Guid = "{escaped_guid}"</SYSTEM>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>"""


def parse_sales_voucher_by_guid_xml(root: ET.Element, voucher_guid: str) -> List[Dict[str, Any]]:
    """Parse TDL GUID lookup XML for Sales vouchers matching exact GUID."""
    target = voucher_guid.strip()
    matches: List[Dict[str, Any]] = []

    for vch in root.findall(".//DATA/COLLECTION/VOUCHER"):
        guid = (vch.findtext("GUID") or "").strip()
        if not guid or guid != target:
            continue

        master_id = (vch.findtext("MASTERID") or "").strip() or None
        alter_id_raw = (vch.findtext("ALTERID") or "").strip() or None
        vch_remote_id = (vch.get("REMOTEID") or vch.findtext("REMOTEID") or "").strip()
        vch_num = (vch.findtext("VOUCHERNUMBER") or "").strip() or None
        vch_type = (vch.get("VCHTYPE") or vch.findtext("VOUCHERTYPENAME") or "").strip()
        date_raw = (vch.findtext("DATE") or "").strip()
        party = (vch.findtext("PARTYLEDGERNAME") or "").strip()
        narration = (vch.findtext("NARRATION") or "").strip()
        is_cancelled_flag = (vch.findtext("ISCANCELLED") or "No").strip().lower() == "yes"
        is_deleted_flag = (vch.findtext("ISDELETED") or "No").strip().lower() == "yes"

        party_amount: Optional[Decimal] = None
        bill_allocs: List[Dict[str, Any]] = []
        for entry in vch.findall(".//ALLLEDGERENTRIES.LIST"):
            ledger_name = (entry.findtext("LEDGERNAME") or "").strip()
            amt_raw = (entry.findtext("AMOUNT") or "").strip()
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

        matches.append({
            "guid": guid,
            "master_id": master_id,
            "alter_id": alter_id_raw,
            "voucher_number": vch_num,
            "voucher_type": vch_type,
            "remote_id": vch_remote_id,
            "date": date_raw,
            "party_ledger_name": party,
            "amount": party_amount,
            "bill_allocations": bill_allocs,
            "is_cancelled": is_cancelled_flag or is_deleted_flag,
            "is_cancelled_flag": is_cancelled_flag,
            "is_deleted_flag": is_deleted_flag,
            "narration": narration,
        })

    return matches


def build_find_bill_outstanding_xml(
    bill_ref: str,
    party_name: str,
    company_name: Optional[str] = None,
) -> str:
    """Build TDL Export Collection query for a single bill-wise outstanding record."""
    clean_bill = _tdl_string_escape(bill_ref)
    clean_party = _tdl_string_escape(party_name)
    if not clean_bill or not clean_party:
        raise OutboundValidationError("bill_ref and party_name are required for bill outstanding lookup.")

    return f"""<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>RecoverFlowCancelBillCheck</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
        {_company_var(company_name)}
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="RecoverFlowCancelBillCheck">
            <TYPE>Bill</TYPE>
            <FILTER>RecoverFlowCancelBillFilter</FILTER>
            <FETCH>NAME,PARENT,BILLDATE,BILLDUE,OPENINGBALANCE,CLOSINGBALANCE</FETCH>
          </COLLECTION>
          <SYSTEM TYPE="Formulae" NAME="RecoverFlowCancelBillFilter">$Name = "{escape_xml(clean_bill)}" AND $Parent = "{escape_xml(clean_party)}"</SYSTEM>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>"""


def parse_bill_outstanding_xml(
    root: ET.Element,
    bill_ref: str,
    party_name: str,
) -> List[Dict[str, Any]]:
    """Parse TDL Bill Collection XML for exact bill_ref + party_name."""
    if root.find(".//DATA/COLLECTION") is None:
        raise OutboundValidationError("Malformed Tally bill outstanding response: missing DATA/COLLECTION.")
    target_bill = bill_ref.strip().lower()
    target_party = party_name.strip().lower()
    matches: List[Dict[str, Any]] = []

    for elem in root.findall(".//DATA/COLLECTION/BILL"):
        name = (elem.findtext("NAME") or "").strip()
        parent = (elem.findtext("PARENT") or "").strip()
        if not name or name.lower() != target_bill or parent.lower() != target_party:
            continue

        closing_raw = (elem.findtext("CLOSINGBALANCE") or "").strip()
        opening_raw = (elem.findtext("OPENINGBALANCE") or "").strip()
        closing_amt: Optional[Decimal] = None
        opening_amt: Optional[Decimal] = None
        if closing_raw:
            try:
                closing_amt = abs(parse_decimal_2dp(closing_raw, "closing_balance"))
            except OutboundValidationError:
                closing_amt = None
        if opening_raw:
            try:
                opening_amt = abs(parse_decimal_2dp(opening_raw, "opening_balance"))
            except OutboundValidationError:
                opening_amt = None

        matches.append({
            "name": name,
            "parent": parent,
            "opening_balance": opening_amt,
            "closing_balance": closing_amt,
        })

    return matches


def verify_bill_wise_outstanding_for_cancel(
    bills: List[Dict[str, Any]],
    snapshot: Dict[str, Any],
    expected_company_id: Optional[str] = None,
) -> Tuple[bool, List[str]]:
    """Verify Tally bill-wise outstanding equals the original unpaid invoice amount."""
    v = validate_sales_cancel_snapshot(snapshot, expected_company_id=expected_company_id)
    if not bills:
        return (False, ["bill_outstanding_not_found"])
    if len(bills) > 1:
        return (False, [f"ambiguous_bill_outstanding:{len(bills)}"])

    bill = bills[0]
    reasons: List[str] = []
    closing_amt = bill.get("closing_balance")
    opening_amt = bill.get("opening_balance")
    if closing_amt is None:
        reasons.append("missing_bill_closing_balance")
    elif closing_amt != v["total_amount"]:
        reasons.append(f"bill_closing_balance_mismatch:{closing_amt}!={v['total_amount']}")

    if opening_amt is not None and opening_amt != v["total_amount"]:
        reasons.append(f"bill_opening_balance_mismatch:{opening_amt}!={v['total_amount']}")

    return (len(reasons) == 0, reasons)


def build_sales_voucher_cancel_xml(
    snapshot: Dict[str, Any],
    master_id: Optional[str] = None,
    company_name: Optional[str] = None,
    expected_company_id: Optional[str] = None,
) -> str:
    """Build documented TallyPrime Import XML with ACTION='Cancel' and TAGNAME='MASTER ID'.

    Never deletes or recreates the voucher.
    """
    v = validate_sales_cancel_snapshot(snapshot, expected_company_id=expected_company_id)
    raw_master_id = str(master_id if master_id is not None else snapshot.get("tally_voucher_master_id") or "").strip()
    if not raw_master_id or not raw_master_id.isdigit():
        raise OutboundValidationError("Verified numeric MASTER ID is required for Sales Voucher cancellation XML.")

    expected_snapshot_master = str(snapshot.get("tally_voucher_master_id") or "").strip()
    if expected_snapshot_master and raw_master_id != expected_snapshot_master:
        raise OutboundValidationError(
            f"MASTER ID mismatch: voucher={raw_master_id!r}, snapshot={expected_snapshot_master!r}"
        )

    tally_dd_mmm_yyyy = datetime.strptime(v["tally_date"], "%Y%m%d").strftime("%d-%b-%Y")

    return f"""<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Import</TALLYREQUEST>
    <TYPE>Data</TYPE>
    <ID>Vouchers</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        {_company_var(company_name)}
      </STATICVARIABLES>
    </DESC>
    <DATA>
      <TALLYMESSAGE>
        <VOUCHER DATE="{tally_dd_mmm_yyyy}" TAGNAME="MASTER ID" TAGVALUE="{escape_xml(raw_master_id)}" ACTION="Cancel" VCHTYPE="Sales">
          <NARRATION>{escape_xml(v["cancellation_reason"])}</NARRATION>
        </VOUCHER>
      </TALLYMESSAGE>
    </DATA>
  </BODY>
</ENVELOPE>"""


def _parse_alter_id(raw_alter_id: Any) -> Optional[int]:
    if raw_alter_id is None:
        return None
    text = str(raw_alter_id).strip()
    if not text:
        return None
    if not text.isdigit():
        return -1
    return int(text)


def verify_sales_voucher_pre_cancel(
    voucher: Dict[str, Any],
    snapshot: Dict[str, Any],
    expected_company_id: Optional[str] = None,
) -> Tuple[bool, List[str]]:
    """Verify an active Sales voucher in TallyPrime before sending ACTION='Cancel'."""
    v = validate_sales_cancel_snapshot(snapshot, expected_company_id=expected_company_id)
    reasons: List[str] = []

    if voucher.get("is_deleted_flag"):
        reasons.append("voucher_deleted_in_tally")
    elif voucher.get("is_cancelled_flag") or voucher.get("is_cancelled"):
        reasons.append("voucher_already_cancelled")

    guid = str(voucher.get("guid") or "").strip()
    if guid != v["tally_voucher_guid"]:
        reasons.append(f"guid_mismatch:{guid!r}!={v['tally_voucher_guid']!r}")

    master_id = str(voucher.get("master_id") or "").strip()
    if not master_id or not master_id.isdigit():
        reasons.append("missing_or_invalid_master_id")
    else:
        expected_master = str(snapshot.get("tally_voucher_master_id") or "").strip()
        if expected_master and master_id != expected_master:
            reasons.append(f"master_id_mismatch:{master_id!r}!={expected_master!r}")

    if str(voucher.get("voucher_type") or "").strip().lower() != "sales":
        reasons.append(f"voucher_type_mismatch:{voucher.get('voucher_type')!r}")

    if str(voucher.get("date") or "").strip() != v["tally_date"]:
        reasons.append(f"date_mismatch:{voucher.get('date')!r}!={v['tally_date']!r}")

    if str(voucher.get("party_ledger_name") or "").strip().lower() != v["party_ledger_name"].lower():
        reasons.append(f"party_ledger_mismatch:{voucher.get('party_ledger_name')!r}!={v['party_ledger_name']!r}")

    vch_num = str(voucher.get("voucher_number") or "").strip()
    if v["tally_voucher_number"] and vch_num != v["tally_voucher_number"]:
        reasons.append(f"voucher_number_mismatch:{vch_num!r}!={v['tally_voucher_number']!r}")

    alter_id = _parse_alter_id(voucher.get("alter_id"))
    if alter_id is not None and alter_id < 0:
        reasons.append(f"invalid_alter_id:{voucher.get('alter_id')!r}")
    elif v["expected_external_version"] is not None:
        if alter_id is None:
            reasons.append("missing_alter_id_for_version_check")
        elif alter_id != v["expected_external_version"]:
            reasons.append(f"alter_id_mismatch:{alter_id}!={v['expected_external_version']}")

    vch_amt = voucher.get("amount")
    if vch_amt is None or vch_amt != v["total_amount"]:
        reasons.append(f"amount_mismatch:{vch_amt!r}!={v['total_amount']!r}")

    bill_allocs = voucher.get("bill_allocations") or []
    expected_bills = Counter([(v["tally_bill_ref"].strip().lower(), f"{v['total_amount']:.2f}")])
    actual_new_refs = Counter(
        (str(a.get("tally_bill_ref") or "").strip().lower(), f"{a['amount']:.2f}")
        for a in bill_allocs
        if str(a.get("bill_type") or "").strip().lower() == "new ref"
    )
    other_allocs = [
        a for a in bill_allocs if str(a.get("bill_type") or "").strip().lower() != "new ref"
    ]
    if other_allocs:
        reasons.append("unexpected_non_new_ref_allocations")
    if actual_new_refs != expected_bills:
        reasons.append("bill_allocations_mismatch")

    return (len(reasons) == 0, reasons)


def verify_bill_cleared_after_cancel(
    bills: List[Dict[str, Any]],
    snapshot: Dict[str, Any],
    expected_company_id: Optional[str] = None,
) -> Tuple[bool, List[str]]:
    """Verify original Tally bill has zero remaining outstanding after Sales Voucher cancellation."""
    validate_sales_cancel_snapshot(snapshot, expected_company_id=expected_company_id)
    if not bills:
        return (True, [])
    if len(bills) > 1:
        return (False, [f"ambiguous_bill_outstanding:{len(bills)}"])

    closing_amt = bills[0].get("closing_balance")
    if closing_amt is not None and closing_amt != Decimal("0.00"):
        return (False, [f"bill_still_has_outstanding:{closing_amt}"])
    return (True, [])


def verify_sales_voucher_post_cancel(
    voucher: Dict[str, Any],
    snapshot: Dict[str, Any],
    expected_company_id: Optional[str] = None,
    min_alter_id: Optional[int] = None,
    bill_outstanding_verified_cleared: bool = False,
) -> Tuple[bool, List[str], Dict[str, Any]]:
    """Verify read-back Sales voucher is cancelled in TallyPrime and build actual ack evidence."""
    v = validate_sales_cancel_snapshot(snapshot, expected_company_id=expected_company_id)
    reasons: List[str] = []

    if voucher.get("is_deleted_flag"):
        reasons.append("voucher_deleted_instead_of_cancelled")
    elif not voucher.get("is_cancelled_flag"):
        reasons.append("voucher_not_cancelled")

    guid = str(voucher.get("guid") or "").strip()
    if guid != v["tally_voucher_guid"]:
        reasons.append(f"guid_mismatch:{guid!r}!={v['tally_voucher_guid']!r}")

    master_id = str(voucher.get("master_id") or "").strip()
    if not master_id or not master_id.isdigit():
        reasons.append("missing_or_invalid_master_id")
    else:
        expected_master = str(snapshot.get("tally_voucher_master_id") or "").strip()
        if expected_master and master_id != expected_master:
            reasons.append(f"master_id_mismatch:{master_id!r}!={expected_master!r}")

    if str(voucher.get("voucher_type") or "").strip().lower() != "sales":
        reasons.append(f"voucher_type_mismatch:{voucher.get('voucher_type')!r}")

    if str(voucher.get("date") or "").strip() != v["tally_date"]:
        reasons.append(f"date_mismatch:{voucher.get('date')!r}!={v['tally_date']!r}")

    # TallyPrime clears PARTYLEDGERNAME on cancelled vouchers; allow empty but reject mismatched non-empty party.
    actual_party = str(voucher.get("party_ledger_name") or "").strip()
    if actual_party and actual_party.lower() != v["party_ledger_name"].lower():
        reasons.append(f"party_ledger_mismatch:{actual_party!r}!={v['party_ledger_name']!r}")

    vch_amt = voucher.get("amount")
    if vch_amt is not None and vch_amt != Decimal("0.00"):
        reasons.append(f"non_zero_cancelled_amount:{vch_amt!r}")
    if voucher.get("bill_allocations"):
        reasons.append("non_empty_cancelled_bill_allocations")

    vch_num = str(voucher.get("voucher_number") or "").strip()
    if v["tally_voucher_number"] and vch_num != v["tally_voucher_number"]:
        reasons.append(f"voucher_number_mismatch:{vch_num!r}!={v['tally_voucher_number']!r}")

    alter_id = _parse_alter_id(voucher.get("alter_id"))
    if alter_id is not None and alter_id < 0:
        reasons.append(f"invalid_alter_id:{voucher.get('alter_id')!r}")
    elif alter_id is not None:
        if min_alter_id is not None and alter_id < min_alter_id:
            reasons.append(f"stale_alter_id:{alter_id}<{min_alter_id}")
        if v["expected_external_version"] is not None and alter_id < v["expected_external_version"]:
            reasons.append(f"stale_alter_id:{alter_id}<{v['expected_external_version']}")

    if not bill_outstanding_verified_cleared:
        reasons.append("bill_outstanding_not_verified_cleared")

    evidence: Dict[str, Any] = {
        "voucher_type": voucher.get("voucher_type"),
        "is_cancelled": bool(voucher.get("is_cancelled_flag")) and not bool(voucher.get("is_deleted_flag")),
        "date": voucher.get("date"),
        "party_ledger_name": actual_party,
        "tally_voucher_guid": guid,
        "tally_voucher_master_id": master_id or None,
        "tally_voucher_number": vch_num or None,
        "bill_outstanding_verified_cleared": bool(bill_outstanding_verified_cleared),
    }
    if alter_id is not None and alter_id >= 0:
        evidence["alter_id"] = str(alter_id)

    return (len(reasons) == 0, reasons, evidence)


def verify_existing_receipt_for_reconciliation(
    matches: List[Dict[str, Any]],
    snapshot: Dict[str, Any],
    expected_company_id: str,
    expected_voucher_guid: str,
    expected_master_id: str,
    expected_voucher_number: str,
) -> Tuple[bool, List[str], Dict[str, Any]]:
    """Strictly verify an existing Tally Receipt voucher for dead-letter reconciliation."""
    reasons: List[str] = []
    v = validate_receipt_snapshot(snapshot, expected_company_id=expected_company_id)

    if len(matches) == 0:
        reasons.append("voucher_not_found")
        return (False, reasons, {"verified": False, "match_count": 0})
    if len(matches) > 1:
        reasons.append(f"duplicate_voucher_matches:{len(matches)}")
        return (False, reasons, {"verified": False, "match_count": len(matches)})

    voucher = matches[0]
    actual_guid = str(voucher.get("guid") or "").strip()
    actual_master = str(voucher.get("master_id") or "").strip()
    actual_num = str(voucher.get("voucher_number") or "").strip()
    marker_matched = bool(voucher.get("matched_by_correlation_marker"))

    if not marker_matched:
        reasons.append("correlation_marker_not_matched")
    if actual_guid != expected_voucher_guid.strip():
        reasons.append(f"guid_mismatch:{actual_guid!r}!={expected_voucher_guid.strip()!r}")
    if actual_master != expected_master_id.strip():
        reasons.append(f"master_id_mismatch:{actual_master!r}!={expected_master_id.strip()!r}")
    if actual_num != expected_voucher_number.strip():
        reasons.append(f"voucher_number_mismatch:{actual_num!r}!={expected_voucher_number.strip()!r}")

    ok_vch, vch_reasons = verify_receipt_voucher(
        voucher,
        snapshot,
        expected_company_id=expected_company_id,
    )
    if not ok_vch:
        reasons.extend(vch_reasons)

    actual_bills = [
        {
            "tally_bill_ref": str(a.get("tally_bill_ref") or "").strip(),
            "bill_type": str(a.get("bill_type") or "").strip(),
            "amount": f"{a['amount']:.2f}",
        }
        for a in voucher.get("bill_allocations", [])
    ]
    all_agst_ref = bool(actual_bills) and all(
        b["bill_type"].lower() == "agst ref" for b in actual_bills
    )

    evidence = {
        "verified": len(reasons) == 0,
        "match_count": 1,
        "marker_matched": marker_matched,
        "bill_type_agst_ref": all_agst_ref,
        "tally_voucher_guid": actual_guid,
        "master_id": actual_master,
        "voucher_number": actual_num,
        "expected_company_id": expected_company_id.strip(),
        "expected_bill_refs": [
            {"tally_bill_ref": a["tally_bill_ref"], "bill_type": "Agst Ref", "amount": f"{a['amount']:.2f}"}
            for a in v["allocations"]
        ],
        "actual_bill_refs": actual_bills,
    }
    return (len(reasons) == 0, reasons, evidence)


_CUSTOMER_MARKER_PREFIX = "[RF-CUST-KEY:"
_CUSTOMER_LEDGER_LOOKUP_FETCH = "NAME,GUID,PARENT,NARRATION,LEDGERMOBILE,LEDGERPHONE,EMAIL"


def format_customer_correlation_marker(idempotency_key: str) -> str:
    """Format deterministic RecoverFlow correlation marker stored in Tally LEDGER.NARRATION."""
    clean = _INVALID_XML10_CHARS.sub("", idempotency_key.strip()).replace("\r", "").replace("\n", "")
    if not clean or "]" in clean:
        raise OutboundValidationError("idempotency_key contains invalid characters for customer correlation marker.")
    marker = f"{_CUSTOMER_MARKER_PREFIX}{clean}{_CORRELATION_TAG_SUFFIX}"
    if len(marker) > 500:
        raise OutboundValidationError("idempotency_key exceeds maximum customer correlation marker length.")
    return marker


def validate_customer_snapshot(
    snapshot: Dict[str, Any],
    expected_company_id: Optional[str] = None,
) -> Dict[str, Any]:
    """Validate Migration 019 customer payload_snapshot strictly before generating Tally XML."""
    if not isinstance(snapshot, dict):
        raise OutboundValidationError("Outbound customer payload_snapshot must be a JSON object.")

    company_id = str(snapshot.get("external_company_id") or "").strip()
    if not company_id:
        raise OutboundValidationError("Missing external_company_id in customer payload_snapshot.")
    if expected_company_id and company_id != expected_company_id.strip():
        raise OutboundValidationError(
            f"Company binding mismatch: snapshot={company_id!r}, agent={expected_company_id.strip()!r}"
        )

    idempotency_key = str(snapshot.get("idempotency_key") or "").strip()
    if not idempotency_key:
        raise OutboundValidationError("Missing idempotency_key in customer payload_snapshot.")

    name = str(snapshot.get("name") or "").strip()
    if not name:
        raise OutboundValidationError("Missing customer name in customer payload_snapshot.")

    phone = str(snapshot.get("phone") or "").strip()
    if not phone:
        raise OutboundValidationError("Missing customer phone in customer payload_snapshot.")

    email = str(snapshot.get("email") or "").strip() or None
    parent_group = str(snapshot.get("parent_group") or "Sundry Debtors").strip() or "Sundry Debtors"

    return {
        "external_company_id": company_id,
        "idempotency_key": idempotency_key,
        "name": name,
        "phone": phone,
        "email": email,
        "parent_group": parent_group,
    }


def build_customer_ledger_import_xml(
    snapshot: Dict[str, Any],
    company_name: Optional[str] = None,
    expected_company_id: Optional[str] = None,
) -> str:
    """Build TallyPrime Import Data XML (All Masters) for a Sundry Debtors Customer Ledger."""
    c = validate_customer_snapshot(snapshot, expected_company_id=expected_company_id)
    marker = format_customer_correlation_marker(c["idempotency_key"])
    email_xml = f"\n            <EMAIL>{escape_xml(c['email'])}</EMAIL>" if c["email"] else ""

    return f"""<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Import Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>All Masters</REPORTNAME>
        <STATICVARIABLES>
          {_company_var(company_name)}
        </STATICVARIABLES>
      </REQUESTDESC>
      <REQUESTDATA>
        <TALLYMESSAGE xmlns:UDF="TallyUDF">
          <LEDGER NAME="{escape_xml(c["name"])}" ACTION="Create">
            <NAME.LIST>
              <NAME>{escape_xml(c["name"])}</NAME>
            </NAME.LIST>
            <PARENT>{escape_xml(c["parent_group"])}</PARENT>
            <LEDGERMOBILE>{escape_xml(c["phone"])}</LEDGERMOBILE>{email_xml}
            <NARRATION>{escape_xml(marker)}</NARRATION>
          </LEDGER>
        </TALLYMESSAGE>
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>"""


def build_find_ledger_by_marker_xml(
    idempotency_key: str,
    company_name: Optional[str] = None,
) -> str:
    """Build TDL Collection Export query to locate a Customer Ledger by NARRATION marker."""
    clean_id = _tdl_string_escape(idempotency_key)
    if not clean_id:
        raise OutboundValidationError("idempotency_key is required for Tally ledger lookup.")
    marker = _tdl_string_escape(format_customer_correlation_marker(clean_id))
    escaped_marker = escape_xml(marker)

    return f"""<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>RecoverFlowLedgerMarkerLookup</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
        {_company_var(company_name)}
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="RecoverFlowLedgerMarkerLookup">
            <TYPE>Ledger</TYPE>
            <FILTER>RecoverFlowLedgerMarkerFilter</FILTER>
            <FETCH>{_CUSTOMER_LEDGER_LOOKUP_FETCH}</FETCH>
          </COLLECTION>
          <SYSTEM TYPE="Formulae" NAME="RecoverFlowLedgerMarkerFilter">$Narration Containing "{escaped_marker}"</SYSTEM>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>"""


def parse_ledger_marker_lookup_xml(root: ET.Element, idempotency_key: str) -> List[Dict[str, Any]]:
    """Parse TDL Ledger lookup XML, accepting only Ledgers with exact [RF-CUST-KEY:<id>] in NARRATION."""
    target = idempotency_key.strip()
    marker = format_customer_correlation_marker(target)
    matches: List[Dict[str, Any]] = []

    for elem in root.findall(".//LEDGER"):
        narration = (elem.findtext("NARRATION") or "").strip()
        if marker not in narration:
            continue
        name = (elem.get("NAME") or elem.findtext("NAME") or "").strip()
        guid = (elem.findtext("GUID") or "").strip()
        parent = (elem.findtext("PARENT") or "").strip()
        phone = (elem.findtext("LEDGERMOBILE") or elem.findtext("LEDGERPHONE") or "").strip()
        email = (elem.findtext("EMAIL") or "").strip() or None
        matches.append({
            "name": name,
            "guid": guid,
            "parent": parent,
            "narration": narration,
            "phone": phone,
            "email": email,
            "matched_by_correlation_marker": True,
        })

    return matches


def _normalize_phone_for_compare(raw_phone: Any) -> str:
    return re.sub(r"[\s\-()]+", "", str(raw_phone or "").strip())


def _normalize_email_for_compare(raw_email: Any) -> Optional[str]:
    clean = str(raw_email or "").strip().lower()
    return clean or None


def verify_customer_ledger(
    ledger: Dict[str, Any],
    snapshot: Dict[str, Any],
    expected_company_id: Optional[str] = None,
) -> Tuple[bool, List[str]]:
    """Verify read-back Tally Customer Ledger against expected snapshot and marker."""
    reasons: List[str] = []
    c = validate_customer_snapshot(snapshot, expected_company_id=expected_company_id)

    guid = str(ledger.get("guid") or "").strip()
    if not guid:
        reasons.append("missing_ledger_guid")

    if not ledger.get("matched_by_correlation_marker"):
        marker = format_customer_correlation_marker(c["idempotency_key"])
        narration = str(ledger.get("narration") or "")
        if marker not in narration:
            reasons.append("correlation_marker_mismatch")

    actual_name = str(ledger.get("name") or "").strip()
    if actual_name.lower() != c["name"].lower():
        reasons.append(f"ledger_name_mismatch:{actual_name!r}!={c['name']!r}")

    actual_parent = str(ledger.get("parent") or "").strip()
    if actual_parent.lower() != c["parent_group"].lower():
        reasons.append(f"parent_group_mismatch:{actual_parent!r}!={c['parent_group']!r}")

    expected_phone = _normalize_phone_for_compare(c["phone"])
    actual_phone = _normalize_phone_for_compare(ledger.get("phone"))
    if not actual_phone:
        reasons.append("missing_ledger_phone")
    elif actual_phone != expected_phone:
        reasons.append(f"ledger_phone_mismatch:{actual_phone!r}!={expected_phone!r}")

    expected_email = _normalize_email_for_compare(c["email"])
    actual_email = _normalize_email_for_compare(ledger.get("email"))
    if expected_email is not None:
        if actual_email is None:
            reasons.append("missing_ledger_email")
        elif actual_email != expected_email:
            reasons.append(f"ledger_email_mismatch:{actual_email!r}!={expected_email!r}")
    elif actual_email is not None:
        reasons.append(f"unexpected_ledger_email:{actual_email!r}")

    return (len(reasons) == 0, reasons)


# ----------------------------------------------------------------------------
# Outbound Sales Voucher (Invoice) XML & Read-Back Verification (Phase 2C)
# ----------------------------------------------------------------------------

_SALES_CORRELATION_TAG_PREFIX = "[RF-INV-KEY:"
_SALES_LOOKUP_FETCH = (
    "GUID,MASTERID,ALTERID,REMOTEID,VOUCHERNUMBER,VOUCHERTYPENAME,DATE,"
    "PARTYLEDGERNAME,AMOUNT,ISCANCELLED,ISDELETED,NARRATION,"
    "ALLLEDGERENTRIES.LEDGERNAME,ALLLEDGERENTRIES.ISDEEMEDPOSITIVE,"
    "ALLLEDGERENTRIES.ISPARTYLEDGER,ALLLEDGERENTRIES.AMOUNT,"
    "ALLLEDGERENTRIES.BILLALLOCATIONS.NAME,ALLLEDGERENTRIES.BILLALLOCATIONS.BILLTYPE,"
    "ALLLEDGERENTRIES.BILLALLOCATIONS.AMOUNT"
)


def format_invoice_correlation_marker(idempotency_key: str) -> str:
    """Format the deterministic RecoverFlow invoice correlation marker stored in Tally NARRATION."""
    clean = _INVALID_XML10_CHARS.sub("", idempotency_key.strip()).replace("\r", "").replace("\n", "")
    if not clean or "]" in clean:
        raise OutboundValidationError("idempotency_key contains invalid characters for invoice marker.")
    marker = f"{_SALES_CORRELATION_TAG_PREFIX}{clean}{_CORRELATION_TAG_SUFFIX}"
    if len(marker) > 500:
        raise OutboundValidationError("idempotency_key exceeds maximum invoice marker length.")
    return marker


def validate_invoice_snapshot(
    snapshot: Dict[str, Any],
    expected_company_id: Optional[str] = None,
) -> Dict[str, Any]:
    """Validate Migration 020 invoice payload_snapshot strictly before generating Tally XML."""
    if not isinstance(snapshot, dict):
        raise OutboundValidationError("Outbound invoice payload_snapshot must be a JSON object.")

    source = str(snapshot.get("source") or "").strip().lower()
    if source != "manual":
        raise OutboundValidationError(f"Unsupported invoice source for Phase 2 outbound export: {source!r}")

    company_id = str(snapshot.get("external_company_id") or "").strip()
    if not company_id:
        raise OutboundValidationError("Missing external_company_id in invoice payload_snapshot.")
    if expected_company_id and company_id != expected_company_id.strip():
        raise OutboundValidationError(
            f"Company binding mismatch: snapshot={company_id!r}, agent={expected_company_id.strip()!r}"
        )

    idempotency_key = str(snapshot.get("idempotency_key") or "").strip()
    if not idempotency_key:
        raise OutboundValidationError("Missing idempotency_key in invoice payload_snapshot.")
    marker = format_invoice_correlation_marker(idempotency_key)

    invoice_number = str(snapshot.get("invoice_number") or "").strip()
    if not invoice_number:
        raise OutboundValidationError("Missing invoice_number in invoice payload_snapshot.")

    tally_date = format_tally_date(str(snapshot.get("invoice_date") or ""))

    due_date_raw = snapshot.get("due_date")
    due_tally_date: Optional[str] = None
    if due_date_raw is not None and str(due_date_raw).strip():
        due_tally_date = format_tally_date(str(due_date_raw))

    party_ledger_name = str(snapshot.get("party_ledger_name") or "").strip()
    if not party_ledger_name:
        raise OutboundValidationError("Missing party_ledger_name in invoice payload_snapshot.")

    party_ledger_guid = str(snapshot.get("party_ledger_guid") or "").strip()
    if not party_ledger_guid:
        raise OutboundValidationError("Missing party_ledger_guid in invoice payload_snapshot.")

    sales_ledger_name = str(snapshot.get("sales_ledger_name") or "").strip()
    if not sales_ledger_name:
        raise OutboundValidationError("Missing sales_ledger_name in invoice payload_snapshot.")

    tally_bill_ref = str(snapshot.get("tally_bill_ref") or "").strip()
    if not tally_bill_ref:
        raise OutboundValidationError("Missing tally_bill_ref in invoice payload_snapshot.")

    total_amount = parse_decimal_2dp(snapshot.get("total_amount"), "total_amount")
    if total_amount <= Decimal("0.00"):
        raise OutboundValidationError("Invoice total_amount must be greater than zero.")

    subtotal = parse_decimal_2dp(snapshot.get("subtotal"), "subtotal")
    discount = parse_decimal_2dp(snapshot.get("discount", "0"), "discount")
    tax_amount = parse_decimal_2dp(snapshot.get("tax_amount", "0"), "tax_amount")

    if tax_amount != Decimal("0.00"):
        raise OutboundValidationError("Taxed invoices are not supported for outbound export in Phase 2.")
    if discount != Decimal("0.00"):
        raise OutboundValidationError("Discounted invoices are not supported for outbound export in Phase 2.")
    if subtotal != total_amount:
        raise OutboundValidationError(f"Invoice subtotal {subtotal} must equal total_amount {total_amount}.")

    raw_item_count = snapshot.get("item_count", 0)
    try:
        item_count = int(raw_item_count) if raw_item_count is not None else 0
    except (ValueError, TypeError) as exc:
        raise OutboundValidationError(f"Invalid item_count: {raw_item_count!r}") from exc
    if item_count < 0 or item_count > 1:
        raise OutboundValidationError("Multi-line itemized invoices are not supported in Phase 2.")
    if item_count == 1:
        qty = parse_decimal_2dp(snapshot.get("item_quantity"), "item_quantity")
        unit_price = parse_decimal_2dp(snapshot.get("item_unit_price"), "item_unit_price")
        if qty <= Decimal("0.00") or unit_price < Decimal("0.00"):
            raise OutboundValidationError("Invalid single-line invoice item quantity or unit_price.")

    desc = str(snapshot.get("description") or "").strip()
    narration_parts = [marker, f"RecoverFlow Invoice {invoice_number}"]
    if desc:
        narration_parts.append(desc)
    narration = " | ".join(narration_parts)[:500]

    return {
        "idempotency_key": idempotency_key,
        "marker": marker,
        "external_company_id": company_id,
        "invoice_number": invoice_number,
        "tally_date": tally_date,
        "due_date": str(due_date_raw).strip() if due_tally_date else None,
        "due_tally_date": due_tally_date,
        "party_ledger_name": party_ledger_name,
        "party_ledger_guid": party_ledger_guid,
        "sales_ledger_name": sales_ledger_name,
        "sales_ledger_guid": str(snapshot.get("sales_ledger_guid") or "").strip() or None,
        "tally_bill_ref": tally_bill_ref,
        "total_amount": total_amount,
        "subtotal": subtotal,
        "discount": discount,
        "tax_amount": tax_amount,
        "narration": narration,
    }


def build_sales_voucher_import_xml(
    snapshot: Dict[str, Any],
    company_name: Optional[str] = None,
    expected_company_id: Optional[str] = None,
) -> str:
    """Build TallyPrime Import Data XML envelope for an untaxed Sales Voucher (Accounting Voucher View)."""
    v = validate_invoice_snapshot(snapshot, expected_company_id=expected_company_id)

    due_xml = ""
    if v["due_date"]:
        due_dt = datetime.strptime(v["due_date"], "%Y-%m-%d").strftime("%d-%b-%Y")
        due_xml = f"\n                <BILLCREDITPERIOD>{escape_xml(due_dt)}</BILLCREDITPERIOD>"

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
          <VOUCHER REMOTEID="{escape_xml(v["idempotency_key"])}" VCHTYPE="Sales" ACTION="Create" OBJVIEW="Accounting Voucher View">
            <DATE>{v["tally_date"]}</DATE>
            <VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
            <PARTYLEDGERNAME>{escape_xml(v["party_ledger_name"])}</PARTYLEDGERNAME>
            <PERSISTEDVIEW>Accounting Voucher View</PERSISTEDVIEW>
            <NARRATION>{escape_xml(v["narration"])}</NARRATION>
            <ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>{escape_xml(v["party_ledger_name"])}</LEDGERNAME>
              <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>
              <ISPARTYLEDGER>Yes</ISPARTYLEDGER>
              <AMOUNT>-{v["total_amount"]:.2f}</AMOUNT>
              <BILLALLOCATIONS.LIST>
                <NAME>{escape_xml(v["tally_bill_ref"])}</NAME>
                <BILLTYPE>New Ref</BILLTYPE>{due_xml}
                <AMOUNT>-{v["total_amount"]:.2f}</AMOUNT>
              </BILLALLOCATIONS.LIST>
            </ALLLEDGERENTRIES.LIST>
            <ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>{escape_xml(v["sales_ledger_name"])}</LEDGERNAME>
              <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
              <ISPARTYLEDGER>No</ISPARTYLEDGER>
              <AMOUNT>{v["total_amount"]:.2f}</AMOUNT>
            </ALLLEDGERENTRIES.LIST>
          </VOUCHER>
        </TALLYMESSAGE>
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>"""


def build_find_sales_voucher_by_remote_id_xml(
    remote_id: str,
    company_name: Optional[str] = None,
) -> str:
    """Build TDL Export Collection query to look up a Sales voucher by [RF-INV-KEY:<id>] marker."""
    clean_id = _tdl_string_escape(remote_id)
    if not clean_id:
        raise OutboundValidationError("remote_id is required for Sales voucher lookup.")
    marker = _tdl_string_escape(format_invoice_correlation_marker(clean_id))
    escaped_marker = escape_xml(marker)

    return f"""<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>RecoverFlowSalesLookup</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
        {_company_var(company_name)}
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="RecoverFlowSalesLookup">
            <TYPE>Voucher</TYPE>
            <FILTER>RecoverFlowSalesMarkerFilter</FILTER>
            <FETCH>{_SALES_LOOKUP_FETCH}</FETCH>
          </COLLECTION>
          <SYSTEM TYPE="Formulae" NAME="RecoverFlowSalesMarkerFilter">$Narration Containing "{escaped_marker}"</SYSTEM>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>"""


def parse_sales_voucher_lookup_xml(root: ET.Element, remote_id: str) -> List[Dict[str, Any]]:
    """Parse TDL lookup XML for Sales vouchers matching the exact RecoverFlow invoice marker/REMOTEID."""
    target = remote_id.strip()
    marker = format_invoice_correlation_marker(target)
    matches: List[Dict[str, Any]] = []

    for vch in root.findall(".//DATA/COLLECTION/VOUCHER"):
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
        alter_id_raw = (vch.findtext("ALTERID") or "").strip() or None
        is_cancelled_flag = (vch.findtext("ISCANCELLED") or "No").strip().lower() == "yes"
        is_deleted_flag = (vch.findtext("ISDELETED") or "No").strip().lower() == "yes"

        party_amount: Optional[Decimal] = None
        sales_ledgers: List[Tuple[str, Decimal]] = []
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
            elif ledger_name and not is_deemed_pos and amt_raw:
                try:
                    sales_amt = abs(parse_decimal_2dp(amt_raw, "sales_amount"))
                    sales_ledgers.append((ledger_name, sales_amt))
                except OutboundValidationError:
                    pass

        sales_ledger_name = sales_ledgers[0][0] if len(sales_ledgers) == 1 else None

        if guid:
            matches.append({
                "guid": guid,
                "master_id": master_id,
                "alter_id": alter_id_raw,
                "voucher_number": vch_num,
                "voucher_type": vch_type,
                "remote_id": vch_remote_id or target,
                "date": date_raw,
                "party_ledger_name": party,
                "sales_ledger_name": sales_ledger_name,
                "sales_ledger_count": len(sales_ledgers),
                "amount": party_amount,
                "bill_allocations": bill_allocs,
                "is_cancelled": is_cancelled_flag or is_deleted_flag,
                "is_cancelled_flag": is_cancelled_flag,
                "is_deleted_flag": is_deleted_flag,
                "narration": narration,
                "matched_by_correlation_marker": marker in narration,
            })

    return matches


def verify_sales_voucher(
    voucher: Dict[str, Any],
    snapshot: Dict[str, Any],
    expected_company_id: Optional[str] = None,
) -> Tuple[bool, List[str]]:
    """Verify read-back Sales voucher from TallyPrime matches the validated outbound invoice snapshot."""
    v = validate_invoice_snapshot(snapshot, expected_company_id=expected_company_id)
    reasons: List[str] = []

    if voucher.get("is_cancelled"):
        reasons.append("voucher_cancelled_or_deleted")

    guid = str(voucher.get("guid") or "").strip()
    if not guid:
        reasons.append("missing_voucher_guid")

    if not voucher.get("matched_by_correlation_marker"):
        narration = str(voucher.get("narration") or "")
        if v["marker"] not in narration:
            reasons.append("missing_correlation_marker")

    vch_num = str(voucher.get("voucher_number") or "").strip()
    if not vch_num:
        reasons.append("missing_voucher_number")

    if str(voucher.get("voucher_type") or "").strip().lower() != "sales":
        reasons.append(f"voucher_type_mismatch:{voucher.get('voucher_type')!r}")

    if str(voucher.get("date") or "").strip() != v["tally_date"]:
        reasons.append(f"date_mismatch:{voucher.get('date')!r}!={v['tally_date']!r}")

    if str(voucher.get("party_ledger_name") or "").strip().lower() != v["party_ledger_name"].lower():
        reasons.append(f"party_ledger_mismatch:{voucher.get('party_ledger_name')!r}!={v['party_ledger_name']!r}")

    if voucher.get("sales_ledger_count", 1) != 1 or (
        str(voucher.get("sales_ledger_name") or "").strip().lower() != v["sales_ledger_name"].lower()
    ):
        reasons.append(
            f"sales_ledger_mismatch:{voucher.get('sales_ledger_name')!r}!={v['sales_ledger_name']!r}"
        )

    vch_amt = voucher.get("amount")
    if vch_amt is None or vch_amt != v["total_amount"]:
        reasons.append(f"amount_mismatch:{vch_amt!r}!={v['total_amount']!r}")

    expected_bills = Counter([(v["tally_bill_ref"].strip().lower(), f"{v['total_amount']:.2f}")])
    actual_bills = Counter(
        (str(a.get("tally_bill_ref") or "").strip().lower(), f"{a['amount']:.2f}")
        for a in voucher.get("bill_allocations", [])
        if str(a.get("bill_type") or "").strip().lower() == "new ref"
    )
    if actual_bills != expected_bills:
        reasons.append("bill_allocations_mismatch")

    return (len(reasons) == 0, reasons)


def validate_sales_cancel_snapshot(
    snapshot: Dict[str, Any],
    expected_company_id: Optional[str] = None,
) -> Dict[str, Any]:
    """Validate Migration 022 cancel_sales_voucher payload_snapshot before querying or cancelling in Tally."""
    if not isinstance(snapshot, dict):
        raise OutboundValidationError("Outbound sales cancellation payload_snapshot must be a JSON object.")

    company_id = str(snapshot.get("external_company_id") or "").strip()
    if not company_id:
        raise OutboundValidationError("Missing external_company_id in sales cancellation payload_snapshot.")
    if expected_company_id and company_id != expected_company_id.strip():
        raise OutboundValidationError(
            f"Company binding mismatch: snapshot={company_id!r}, agent={expected_company_id.strip()!r}"
        )

    idempotency_key = str(snapshot.get("idempotency_key") or "").strip()
    if not idempotency_key:
        raise OutboundValidationError("Missing idempotency_key in sales cancellation payload_snapshot.")

    invoice_id = str(snapshot.get("invoice_id") or "").strip()
    if not invoice_id:
        raise OutboundValidationError("Missing invoice_id in sales cancellation payload_snapshot.")

    invoice_number = str(snapshot.get("invoice_number") or "").strip()
    if not invoice_number:
        raise OutboundValidationError("Missing invoice_number in sales cancellation payload_snapshot.")

    tally_date = format_tally_date(str(snapshot.get("invoice_date") or ""))
    total_amount = parse_decimal_2dp(snapshot.get("total_amount"), "total_amount")
    if total_amount <= Decimal("0.00"):
        raise OutboundValidationError("total_amount must be > 0 for sales cancellation.")

    tally_voucher_guid = str(snapshot.get("tally_voucher_guid") or "").strip()
    if not tally_voucher_guid:
        raise OutboundValidationError("Missing tally_voucher_guid in sales cancellation payload_snapshot.")

    tally_voucher_number = str(snapshot.get("tally_voucher_number") or "").strip() or None

    tally_bill_ref = str(snapshot.get("tally_bill_ref") or "").strip()
    if not tally_bill_ref:
        raise OutboundValidationError("Missing tally_bill_ref in sales cancellation payload_snapshot.")

    party_ledger_name = str(snapshot.get("party_ledger_name") or "").strip()
    if not party_ledger_name:
        raise OutboundValidationError("Missing party_ledger_name in sales cancellation payload_snapshot.")

    reason = str(snapshot.get("cancellation_reason") or "").strip()
    if len(reason) < 3 or len(reason) > 500:
        raise OutboundValidationError("cancellation_reason must be 3-500 characters.")

    expected_version_raw = snapshot.get("external_version")
    expected_version: Optional[int] = None
    if expected_version_raw is not None and str(expected_version_raw).strip() != "":
        try:
            expected_version = int(str(expected_version_raw).strip())
        except ValueError as exc:
            raise OutboundValidationError(f"Invalid external_version in snapshot: {expected_version_raw!r}") from exc
        if expected_version < 0:
            raise OutboundValidationError("external_version cannot be negative.")

    return {
        "idempotency_key": idempotency_key,
        "external_company_id": company_id,
        "invoice_id": invoice_id,
        "invoice_number": invoice_number,
        "tally_date": tally_date,
        "total_amount": total_amount,
        "tally_voucher_guid": tally_voucher_guid,
        "tally_voucher_number": tally_voucher_number,
        "tally_bill_ref": tally_bill_ref,
        "party_ledger_name": party_ledger_name,
        "party_ledger_guid": str(snapshot.get("party_ledger_guid") or "").strip() or None,
        "cancellation_reason": reason,
        "expected_external_version": expected_version,
    }


def build_find_sales_voucher_by_guid_xml(
    voucher_guid: str,
    company_name: Optional[str] = None,
) -> str:
    """Build TDL Export Collection query to fetch a single Sales voucher by exact GUID."""
    clean_guid = _tdl_string_escape(voucher_guid)
    if not clean_guid:
        raise OutboundValidationError("voucher_guid is required for Sales voucher GUID lookup.")
    escaped_guid = escape_xml(clean_guid)

    return f"""<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>RecoverFlowSalesGuidLookup</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
        {_company_var(company_name)}
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="RecoverFlowSalesGuidLookup">
            <TYPE>Voucher</TYPE>
            <FILTER>RecoverFlowSalesGuidFilter</FILTER>
            <FETCH>{_SALES_LOOKUP_FETCH}</FETCH>
          </COLLECTION>
          <SYSTEM TYPE="Formulae" NAME="RecoverFlowSalesGuidFilter">$VoucherTypeName = "Sales" AND $Guid = "{escaped_guid}"</SYSTEM>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>"""


def parse_sales_voucher_by_guid_xml(root: ET.Element, voucher_guid: str) -> List[Dict[str, Any]]:
    """Parse TDL GUID lookup XML for Sales vouchers matching exact GUID."""
    target = voucher_guid.strip()
    matches: List[Dict[str, Any]] = []

    for vch in root.findall(".//DATA/COLLECTION/VOUCHER"):
        guid = (vch.findtext("GUID") or "").strip()
        if not guid or guid != target:
            continue

        master_id = (vch.findtext("MASTERID") or "").strip() or None
        alter_id_raw = (vch.findtext("ALTERID") or "").strip() or None
        vch_remote_id = (vch.get("REMOTEID") or vch.findtext("REMOTEID") or "").strip()
        vch_num = (vch.findtext("VOUCHERNUMBER") or "").strip() or None
        vch_type = (vch.get("VCHTYPE") or vch.findtext("VOUCHERTYPENAME") or "").strip()
        date_raw = (vch.findtext("DATE") or "").strip()
        party = (vch.findtext("PARTYLEDGERNAME") or "").strip()
        narration = (vch.findtext("NARRATION") or "").strip()
        is_cancelled_flag = (vch.findtext("ISCANCELLED") or "No").strip().lower() == "yes"
        is_deleted_flag = (vch.findtext("ISDELETED") or "No").strip().lower() == "yes"

        party_amount: Optional[Decimal] = None
        bill_allocs: List[Dict[str, Any]] = []
        for entry in vch.findall(".//ALLLEDGERENTRIES.LIST"):
            ledger_name = (entry.findtext("LEDGERNAME") or "").strip()
            amt_raw = (entry.findtext("AMOUNT") or "").strip()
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

        matches.append({
            "guid": guid,
            "master_id": master_id,
            "alter_id": alter_id_raw,
            "voucher_number": vch_num,
            "voucher_type": vch_type,
            "remote_id": vch_remote_id,
            "date": date_raw,
            "party_ledger_name": party,
            "amount": party_amount,
            "bill_allocations": bill_allocs,
            "is_cancelled": is_cancelled_flag or is_deleted_flag,
            "is_cancelled_flag": is_cancelled_flag,
            "is_deleted_flag": is_deleted_flag,
            "narration": narration,
        })

    return matches


def build_find_bill_outstanding_xml(
    bill_ref: str,
    party_name: str,
    company_name: Optional[str] = None,
) -> str:
    """Build TDL Export Collection query for a single bill-wise outstanding record."""
    clean_bill = _tdl_string_escape(bill_ref)
    clean_party = _tdl_string_escape(party_name)
    if not clean_bill or not clean_party:
        raise OutboundValidationError("bill_ref and party_name are required for bill outstanding lookup.")

    return f"""<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>RecoverFlowCancelBillCheck</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
        {_company_var(company_name)}
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="RecoverFlowCancelBillCheck">
            <TYPE>Bill</TYPE>
            <FILTER>RecoverFlowCancelBillFilter</FILTER>
            <FETCH>NAME,PARENT,BILLDATE,BILLDUE,OPENINGBALANCE,CLOSINGBALANCE</FETCH>
          </COLLECTION>
          <SYSTEM TYPE="Formulae" NAME="RecoverFlowCancelBillFilter">$Name = "{escape_xml(clean_bill)}" AND $Parent = "{escape_xml(clean_party)}"</SYSTEM>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>"""


def parse_bill_outstanding_xml(
    root: ET.Element,
    bill_ref: str,
    party_name: str,
) -> List[Dict[str, Any]]:
    """Parse TDL Bill Collection XML for exact bill_ref + party_name."""
    if root.find(".//DATA/COLLECTION") is None:
        raise OutboundValidationError("Malformed Tally bill outstanding response: missing DATA/COLLECTION.")
    target_bill = bill_ref.strip().lower()
    target_party = party_name.strip().lower()
    matches: List[Dict[str, Any]] = []

    for elem in root.findall(".//DATA/COLLECTION/BILL"):
        name = (elem.findtext("NAME") or "").strip()
        parent = (elem.findtext("PARENT") or "").strip()
        if not name or name.lower() != target_bill or parent.lower() != target_party:
            continue

        closing_raw = (elem.findtext("CLOSINGBALANCE") or "").strip()
        opening_raw = (elem.findtext("OPENINGBALANCE") or "").strip()
        closing_amt: Optional[Decimal] = None
        opening_amt: Optional[Decimal] = None
        if closing_raw:
            try:
                closing_amt = abs(parse_decimal_2dp(closing_raw, "closing_balance"))
            except OutboundValidationError:
                closing_amt = None
        if opening_raw:
            try:
                opening_amt = abs(parse_decimal_2dp(opening_raw, "opening_balance"))
            except OutboundValidationError:
                opening_amt = None

        matches.append({
            "name": name,
            "parent": parent,
            "opening_balance": opening_amt,
            "closing_balance": closing_amt,
        })

    return matches


def verify_bill_wise_outstanding_for_cancel(
    bills: List[Dict[str, Any]],
    snapshot: Dict[str, Any],
    expected_company_id: Optional[str] = None,
) -> Tuple[bool, List[str]]:
    """Verify Tally bill-wise outstanding equals the original unpaid invoice amount."""
    v = validate_sales_cancel_snapshot(snapshot, expected_company_id=expected_company_id)
    if not bills:
        return (False, ["bill_outstanding_not_found"])
    if len(bills) > 1:
        return (False, [f"ambiguous_bill_outstanding:{len(bills)}"])

    bill = bills[0]
    reasons: List[str] = []
    closing_amt = bill.get("closing_balance")
    opening_amt = bill.get("opening_balance")
    if closing_amt is None:
        reasons.append("missing_bill_closing_balance")
    elif closing_amt != v["total_amount"]:
        reasons.append(f"bill_closing_balance_mismatch:{closing_amt}!={v['total_amount']}")

    if opening_amt is not None and opening_amt != v["total_amount"]:
        reasons.append(f"bill_opening_balance_mismatch:{opening_amt}!={v['total_amount']}")

    return (len(reasons) == 0, reasons)


def build_sales_voucher_cancel_xml(
    snapshot: Dict[str, Any],
    master_id: Optional[str] = None,
    company_name: Optional[str] = None,
    expected_company_id: Optional[str] = None,
) -> str:
    """Build documented TallyPrime Import XML with ACTION='Cancel' and TAGNAME='MASTER ID'.

    Never deletes or recreates the voucher.
    """
    v = validate_sales_cancel_snapshot(snapshot, expected_company_id=expected_company_id)
    raw_master_id = str(master_id if master_id is not None else snapshot.get("tally_voucher_master_id") or "").strip()
    if not raw_master_id or not raw_master_id.isdigit():
        raise OutboundValidationError("Verified numeric MASTER ID is required for Sales Voucher cancellation XML.")

    expected_snapshot_master = str(snapshot.get("tally_voucher_master_id") or "").strip()
    if expected_snapshot_master and raw_master_id != expected_snapshot_master:
        raise OutboundValidationError(
            f"MASTER ID mismatch: voucher={raw_master_id!r}, snapshot={expected_snapshot_master!r}"
        )

    tally_dd_mmm_yyyy = datetime.strptime(v["tally_date"], "%Y%m%d").strftime("%d-%b-%Y")

    return f"""<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Import</TALLYREQUEST>
    <TYPE>Data</TYPE>
    <ID>Vouchers</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        {_company_var(company_name)}
      </STATICVARIABLES>
    </DESC>
    <DATA>
      <TALLYMESSAGE>
        <VOUCHER DATE="{tally_dd_mmm_yyyy}" TAGNAME="MASTER ID" TAGVALUE="{escape_xml(raw_master_id)}" ACTION="Cancel" VCHTYPE="Sales">
          <NARRATION>{escape_xml(v["cancellation_reason"])}</NARRATION>
        </VOUCHER>
      </TALLYMESSAGE>
    </DATA>
  </BODY>
</ENVELOPE>"""


def _parse_alter_id(raw_alter_id: Any) -> Optional[int]:
    if raw_alter_id is None:
        return None
    text = str(raw_alter_id).strip()
    if not text:
        return None
    if not text.isdigit():
        return -1
    return int(text)


def verify_sales_voucher_pre_cancel(
    voucher: Dict[str, Any],
    snapshot: Dict[str, Any],
    expected_company_id: Optional[str] = None,
) -> Tuple[bool, List[str]]:
    """Verify an active Sales voucher in TallyPrime before sending ACTION='Cancel'."""
    v = validate_sales_cancel_snapshot(snapshot, expected_company_id=expected_company_id)
    reasons: List[str] = []

    if voucher.get("is_deleted_flag"):
        reasons.append("voucher_deleted_in_tally")
    elif voucher.get("is_cancelled_flag") or voucher.get("is_cancelled"):
        reasons.append("voucher_already_cancelled")

    guid = str(voucher.get("guid") or "").strip()
    if guid != v["tally_voucher_guid"]:
        reasons.append(f"guid_mismatch:{guid!r}!={v['tally_voucher_guid']!r}")

    master_id = str(voucher.get("master_id") or "").strip()
    if not master_id or not master_id.isdigit():
        reasons.append("missing_or_invalid_master_id")
    else:
        expected_master = str(snapshot.get("tally_voucher_master_id") or "").strip()
        if expected_master and master_id != expected_master:
            reasons.append(f"master_id_mismatch:{master_id!r}!={expected_master!r}")

    if str(voucher.get("voucher_type") or "").strip().lower() != "sales":
        reasons.append(f"voucher_type_mismatch:{voucher.get('voucher_type')!r}")

    if str(voucher.get("date") or "").strip() != v["tally_date"]:
        reasons.append(f"date_mismatch:{voucher.get('date')!r}!={v['tally_date']!r}")

    if str(voucher.get("party_ledger_name") or "").strip().lower() != v["party_ledger_name"].lower():
        reasons.append(f"party_ledger_mismatch:{voucher.get('party_ledger_name')!r}!={v['party_ledger_name']!r}")

    vch_num = str(voucher.get("voucher_number") or "").strip()
    if v["tally_voucher_number"] and vch_num != v["tally_voucher_number"]:
        reasons.append(f"voucher_number_mismatch:{vch_num!r}!={v['tally_voucher_number']!r}")

    alter_id = _parse_alter_id(voucher.get("alter_id"))
    if alter_id is not None and alter_id < 0:
        reasons.append(f"invalid_alter_id:{voucher.get('alter_id')!r}")
    elif v["expected_external_version"] is not None:
        if alter_id is None:
            reasons.append("missing_alter_id_for_version_check")
        elif alter_id != v["expected_external_version"]:
            reasons.append(f"alter_id_mismatch:{alter_id}!={v['expected_external_version']}")

    vch_amt = voucher.get("amount")
    if vch_amt is None or vch_amt != v["total_amount"]:
        reasons.append(f"amount_mismatch:{vch_amt!r}!={v['total_amount']!r}")

    bill_allocs = voucher.get("bill_allocations") or []
    expected_bills = Counter([(v["tally_bill_ref"].strip().lower(), f"{v['total_amount']:.2f}")])
    actual_new_refs = Counter(
        (str(a.get("tally_bill_ref") or "").strip().lower(), f"{a['amount']:.2f}")
        for a in bill_allocs
        if str(a.get("bill_type") or "").strip().lower() == "new ref"
    )
    other_allocs = [
        a for a in bill_allocs if str(a.get("bill_type") or "").strip().lower() != "new ref"
    ]
    if other_allocs:
        reasons.append("unexpected_non_new_ref_allocations")
    if actual_new_refs != expected_bills:
        reasons.append("bill_allocations_mismatch")

    return (len(reasons) == 0, reasons)


def verify_bill_cleared_after_cancel(
    bills: List[Dict[str, Any]],
    snapshot: Dict[str, Any],
    expected_company_id: Optional[str] = None,
) -> Tuple[bool, List[str]]:
    """Verify original Tally bill has zero remaining outstanding after Sales Voucher cancellation."""
    validate_sales_cancel_snapshot(snapshot, expected_company_id=expected_company_id)
    if not bills:
        return (True, [])
    if len(bills) > 1:
        return (False, [f"ambiguous_bill_outstanding:{len(bills)}"])

    closing_amt = bills[0].get("closing_balance")
    if closing_amt is not None and closing_amt != Decimal("0.00"):
        return (False, [f"bill_still_has_outstanding:{closing_amt}"])
    return (True, [])


def verify_sales_voucher_post_cancel(
    voucher: Dict[str, Any],
    snapshot: Dict[str, Any],
    expected_company_id: Optional[str] = None,
    min_alter_id: Optional[int] = None,
    bill_outstanding_verified_cleared: bool = False,
) -> Tuple[bool, List[str], Dict[str, Any]]:
    """Verify read-back Sales voucher is cancelled in TallyPrime and build actual ack evidence."""
    v = validate_sales_cancel_snapshot(snapshot, expected_company_id=expected_company_id)
    reasons: List[str] = []

    if voucher.get("is_deleted_flag"):
        reasons.append("voucher_deleted_instead_of_cancelled")
    elif not voucher.get("is_cancelled_flag"):
        reasons.append("voucher_not_cancelled")

    guid = str(voucher.get("guid") or "").strip()
    if guid != v["tally_voucher_guid"]:
        reasons.append(f"guid_mismatch:{guid!r}!={v['tally_voucher_guid']!r}")

    master_id = str(voucher.get("master_id") or "").strip()
    if not master_id or not master_id.isdigit():
        reasons.append("missing_or_invalid_master_id")
    else:
        expected_master = str(snapshot.get("tally_voucher_master_id") or "").strip()
        if expected_master and master_id != expected_master:
            reasons.append(f"master_id_mismatch:{master_id!r}!={expected_master!r}")

    if str(voucher.get("voucher_type") or "").strip().lower() != "sales":
        reasons.append(f"voucher_type_mismatch:{voucher.get('voucher_type')!r}")

    if str(voucher.get("date") or "").strip() != v["tally_date"]:
        reasons.append(f"date_mismatch:{voucher.get('date')!r}!={v['tally_date']!r}")

    # TallyPrime clears PARTYLEDGERNAME on cancelled vouchers; allow empty but reject mismatched non-empty party.
    actual_party = str(voucher.get("party_ledger_name") or "").strip()
    if actual_party and actual_party.lower() != v["party_ledger_name"].lower():
        reasons.append(f"party_ledger_mismatch:{actual_party!r}!={v['party_ledger_name']!r}")

    vch_amt = voucher.get("amount")
    if vch_amt is not None and vch_amt != Decimal("0.00"):
        reasons.append(f"non_zero_cancelled_amount:{vch_amt!r}")
    if voucher.get("bill_allocations"):
        reasons.append("non_empty_cancelled_bill_allocations")

    vch_num = str(voucher.get("voucher_number") or "").strip()
    if v["tally_voucher_number"] and vch_num != v["tally_voucher_number"]:
        reasons.append(f"voucher_number_mismatch:{vch_num!r}!={v['tally_voucher_number']!r}")

    alter_id = _parse_alter_id(voucher.get("alter_id"))
    if alter_id is not None and alter_id < 0:
        reasons.append(f"invalid_alter_id:{voucher.get('alter_id')!r}")
    elif alter_id is not None:
        if min_alter_id is not None and alter_id < min_alter_id:
            reasons.append(f"stale_alter_id:{alter_id}<{min_alter_id}")
        if v["expected_external_version"] is not None and alter_id < v["expected_external_version"]:
            reasons.append(f"stale_alter_id:{alter_id}<{v['expected_external_version']}")

    if not bill_outstanding_verified_cleared:
        reasons.append("bill_outstanding_not_verified_cleared")

    evidence: Dict[str, Any] = {
        "voucher_type": voucher.get("voucher_type"),
        "is_cancelled": bool(voucher.get("is_cancelled_flag")) and not bool(voucher.get("is_deleted_flag")),
        "date": voucher.get("date"),
        "party_ledger_name": actual_party,
        "tally_voucher_guid": guid,
        "tally_voucher_master_id": master_id or None,
        "tally_voucher_number": vch_num or None,
        "bill_outstanding_verified_cleared": bool(bill_outstanding_verified_cleared),
    }
    if alter_id is not None and alter_id >= 0:
        evidence["alter_id"] = str(alter_id)

    return (len(reasons) == 0, reasons, evidence)
