import hashlib
import json
import math
import re
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional, Tuple


def normalize_tally_date(raw: Any) -> Optional[str]:
    if not raw:
        return None
    text = str(raw).strip()
    if not text:
        return None

    # YYYYMMDD (standard Tally XML date)
    if re.fullmatch(r"\d{8}", text):
        try:
            dt = datetime.strptime(text, "%Y%m%d")
            return dt.strftime("%Y-%m-%d")
        except ValueError:
            return None

    for fmt in ("%Y-%m-%d", "%d-%m-%Y", "%d/%m/%Y", "%d-%b-%Y", "%d-%b-%y", "%d %b %Y"):
        try:
            dt = datetime.strptime(text, fmt)
            return dt.strftime("%Y-%m-%d")
        except ValueError:
            continue
    return None


def parse_tally_amount(raw: Any, default_negative_is_debit: bool = True) -> Tuple[float, str]:
    """
    Parse Tally amounts (handles Dr/Cr suffix and Tally's signed convention where
    debit is typically negative in XML). Returns (abs_amount, 'debit' | 'credit').
    """
    if raw is None or raw == "":
        return 0.0, "debit"

    if isinstance(raw, (int, float)):
        val = round(abs(float(raw)), 2)
        if raw < 0:
            return val, "debit" if default_negative_is_debit else "credit"
        return val, "credit" if default_negative_is_debit else "debit"

    text = str(raw).strip()
    direction: Optional[str] = None
    if re.search(r"\bdr\.?$", text, re.IGNORECASE):
        direction = "debit"
        text = re.sub(r"\bdr\.?$", "", text, flags=re.IGNORECASE).strip()
    elif re.search(r"\bcr\.?$", text, re.IGNORECASE):
        direction = "credit"
        text = re.sub(r"\bcr\.?$", "", text, flags=re.IGNORECASE).strip()

    cleaned = re.sub(r"[₹,\s]", "", text)
    if not cleaned:
        return 0.0, direction or "debit"

    try:
        num = float(cleaned)
    except ValueError:
        return 0.0, direction or "debit"

    if not direction:
        if num < 0:
            direction = "debit" if default_negative_is_debit else "credit"
        else:
            direction = "credit" if default_negative_is_debit else "debit"

    return round(abs(num), 2), direction


def _parse_required_tally_amount(raw: Any) -> Tuple[float, str]:
    if raw is None or isinstance(raw, bool):
        raise ValueError("closing balance is missing or invalid")

    if isinstance(raw, (int, float)):
        numeric_value = float(raw)
    else:
        text = str(raw).strip()
        if not text:
            raise ValueError("closing balance is missing or invalid")
        text = re.sub(r"\b(?:dr|cr)\.?$", "", text, flags=re.IGNORECASE).strip()
        cleaned = re.sub(r"[₹,\s]", "", text)
        try:
            numeric_value = float(cleaned)
        except ValueError as exc:
            raise ValueError("closing balance is not a valid amount") from exc

    if not math.isfinite(numeric_value):
        raise ValueError("closing balance is not a finite amount")

    return parse_tally_amount(raw)


def compute_source_hash(payload: Dict[str, Any]) -> str:
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def parse_credit_period_due_date(invoice_date_ymd: str, credit_period_raw: str) -> Tuple[Optional[str], Optional[str]]:
    """
    Tally BILLCREDITPERIOD may be either an explicit date (e.g. '13-Jan-2027')
    or a credit period duration (e.g. '30 Days').
    Returns (due_date_ymd, 'tally_bill' | 'tally_credit_period') or (None, None).
    """
    if not invoice_date_ymd or not credit_period_raw:
        return None, None

    explicit_date = normalize_tally_date(credit_period_raw)
    if explicit_date:
        return explicit_date, "tally_bill"

    m = re.search(r"(\d+)\s*day", credit_period_raw, re.IGNORECASE)
    if not m:
        return None, None
    days = int(m.group(1))
    if days < 0:
        return None, None
    dt = datetime.strptime(invoice_date_ymd, "%Y-%m-%d") + timedelta(days=days)
    return dt.strftime("%Y-%m-%d"), "tally_credit_period"


class TallyDataTransformer:
    """Normalizes extracted Tally entities into RecoverFlow backend payloads."""

    @staticmethod
    def transform_ledger(raw: Dict[str, Any], company_opening_date: Optional[str] = None) -> Dict[str, Any]:
        op_amt, op_dir = parse_tally_amount(raw.get("opening_balance"))
        ledger_label = str(raw.get("name") or raw.get("guid") or "<unknown>").strip()
        try:
            cl_amt, cl_dir = _parse_required_tally_amount(raw.get("closing_balance"))
        except ValueError as exc:
            raise ValueError(
                f"Customer ledger '{ledger_label}' has a missing or invalid closing balance: {exc}"
            ) from exc

        core = {
            "external_id": str(raw.get("guid") or raw.get("name") or "").strip(),
            "name": str(raw.get("name") or "").strip(),
            "company_name": str(raw.get("name") or "").strip(),
            "phone": re.sub(r"[^\d+]", "", str(raw.get("phone") or ""))[:15] or None,
            "email": str(raw.get("email") or "").strip() or None,
            "billing_address": str(raw.get("address") or "").strip() or None,
            "gstin": str(raw.get("gstin") or "").strip().upper() or None,
            "opening_balance": op_amt,
            "opening_direction": op_dir,
            "opening_date": normalize_tally_date(company_opening_date) or None,
            "closing_balance": cl_amt,
            "closing_direction": cl_dir,
        }
        core["source_hash"] = compute_source_hash(core)
        return core

    @staticmethod
    def _extract_sales_tally_bill_ref(
        bill_allocations: List[Dict[str, Any]],
        party_name: str,
    ) -> Optional[str]:
        """Extract unambiguous New Ref bill reference from the customer ledger allocation.

        Never falls back to VOUCHERNUMBER, never selects Agst Ref / Advance / On Account,
        and returns None if missing or ambiguous (multiple distinct New Ref names).
        """
        if not bill_allocations:
            return None

        has_ledger_meta = any(
            ("ledger_name" in a and str(a.get("ledger_name") or "").strip() != "")
            or ("is_party_ledger" in a)
            for a in bill_allocations
        )
        party_lower = party_name.strip().lower()

        new_refs: List[str] = []
        seen_lower: set[str] = set()
        for alloc in bill_allocations:
            if has_ledger_meta:
                is_party = alloc.get("is_party_ledger")
                ledger = str(alloc.get("ledger_name") or "").strip().lower()
                if is_party is False:
                    continue
                if is_party is None and ledger != party_lower:
                    continue
                if is_party is True and ledger and ledger != party_lower:
                    continue

            bill_type = str(alloc.get("bill_type") or "").strip().lower()
            if bill_type != "new ref":
                continue

            name = str(alloc.get("name") or "").strip()
            if not name:
                continue

            name_lower = name.lower()
            if name_lower not in seen_lower:
                seen_lower.add(name_lower)
                new_refs.append(name)

        if len(new_refs) == 1:
            return new_refs[0]
        return None

    @staticmethod
    def transform_sales_voucher(
        raw: Dict[str, Any],
        bill_due_map: Optional[Dict[str, str]] = None,
        ledger_guid_map: Optional[Dict[str, str]] = None,
    ) -> Optional[Dict[str, Any]]:
        inv_num = str(raw.get("voucher_number") or "").strip()
        inv_date = normalize_tally_date(raw.get("date"))
        party_name = str(raw.get("party_name") or "").strip()
        total_amount, _ = parse_tally_amount(raw.get("amount"))
        is_cancelled = bool(raw.get("is_cancelled"))

        if not inv_num or not inv_date or not party_name:
            return None

        due_date: Optional[str] = None
        due_date_status: str = "missing"
        due_date_source: str = "missing"

        # 1. Check Bill Outstanding report by voucher number OR any bill allocation name
        candidate_refs = [inv_num.lower()]
        for alloc in raw.get("bill_allocations", []):
            bname = str(alloc.get("name") or "").strip().lower()
            if bname and bname not in candidate_refs:
                candidate_refs.append(bname)

        if bill_due_map:
            for ref in candidate_refs:
                if ref in bill_due_map and bill_due_map[ref]:
                    due_date = bill_due_map[ref]
                    due_date_status = "actual"
                    due_date_source = "tally_bill"
                    break

        # 2. Fall back to explicit BILLCREDITPERIOD on voucher bill allocations
        if not due_date:
            for alloc in raw.get("bill_allocations", []):
                cp = str(alloc.get("credit_period") or "").strip()
                if cp:
                    parsed_due, parsed_source = parse_credit_period_due_date(inv_date, cp)
                    if parsed_due and parsed_source:
                        due_date = parsed_due
                        due_date_source = parsed_source
                        due_date_status = "actual" if parsed_source == "tally_bill" else "estimated"
                        break

        tax_amount = round(float(raw.get("tax_amount") or 0.0), 2)
        subtotal = round(max(0.0, total_amount - tax_amount), 2)
        cust_ext_id = ledger_guid_map.get(party_name.lower()) if ledger_guid_map else None

        external_version: Optional[int] = None
        raw_alter = raw.get("alter_id")
        if raw_alter is not None and not isinstance(raw_alter, bool) and str(raw_alter).strip() != "":
            try:
                parsed_alter = int(str(raw_alter).strip())
                if parsed_alter >= 0:
                    external_version = parsed_alter
            except (ValueError, TypeError):
                external_version = None

        tally_bill_ref = TallyDataTransformer._extract_sales_tally_bill_ref(
            raw.get("bill_allocations", []),
            party_name,
        )

        narration_text = str(raw.get("narration") or "TallyPrime Sales Voucher").strip()
        corr_match = re.search(r"\[RF-INV-KEY:([^\]]+)\]", narration_text)
        outbound_correlation_key = corr_match.group(1).strip() if corr_match and corr_match.group(1).strip() else None

        payload = {
            "external_id": str(raw.get("guid") or inv_num).strip(),
            "invoice_number": inv_num,
            "customer_external_id": cust_ext_id,
            "customer_name": party_name,
            "invoice_date": inv_date,
            "due_date": due_date,  # Remains None if unavailable in Tally (never falls back to invoice_date)
            "due_date_status": due_date_status,
            "due_date_source": due_date_source,
            "subtotal": subtotal,
            "discount": 0.0,
            "tax_amount": tax_amount,
            "total_amount": total_amount,
            "description": narration_text,
            "is_cancelled": is_cancelled,
        }
        payload["source_hash"] = compute_source_hash(payload)
        payload["external_version"] = external_version
        payload["tally_bill_ref"] = tally_bill_ref
        if outbound_correlation_key:
            payload["outbound_correlation_key"] = outbound_correlation_key
        return payload

    @staticmethod
    def transform_receipt_voucher(
        raw: Dict[str, Any],
        ledger_guid_map: Optional[Dict[str, str]] = None,
    ) -> Optional[Dict[str, Any]]:
        vch_num = str(raw.get("voucher_number") or "").strip()
        pay_date = normalize_tally_date(raw.get("date"))
        party_name = str(raw.get("party_name") or "").strip()
        amount, _ = parse_tally_amount(raw.get("amount"))
        is_cancelled = bool(raw.get("is_cancelled"))

        # Preserve cancelled vouchers even when Tally zeroes out AMOUNT
        if not vch_num or not pay_date or not party_name or (amount <= 0 and not is_cancelled):
            return None

        ext_id = str(raw.get("guid") or vch_num).strip()
        allocations: List[Dict[str, Any]] = []
        for alloc in raw.get("bill_allocations", []):
            bill_type = str(alloc.get("bill_type") or "").lower()
            bill_name = str(alloc.get("name") or "").strip()
            alloc_amt, _ = parse_tally_amount(alloc.get("amount"))
            if bill_name and alloc_amt > 0 and ("agst" in bill_type or not bill_type):
                allocations.append({
                    "invoice_number": bill_name,
                    "amount": alloc_amt,
                    "external_allocation_id": f"{ext_id}:{bill_name}",
                })

        narration = str(raw.get("narration") or "").strip()
        method = "Bank Transfer"
        lower_narr = narration.lower()
        if "upi" in lower_narr:
            method = "UPI"
        elif "cash" in lower_narr:
            method = "Cash"
        elif "cheque" in lower_narr or "chq" in lower_narr:
            method = "Cheque"

        cust_ext_id = ledger_guid_map.get(party_name.lower()) if ledger_guid_map else None

        payload = {
            "external_id": ext_id,
            "voucher_number": vch_num,
            "customer_external_id": cust_ext_id,
            "customer_name": party_name,
            "payment_date": pay_date,
            "amount": amount,
            "payment_method": method,
            "transaction_reference": vch_num,
            "notes": narration or f"Tally Receipt {vch_num}",
            "is_cancelled": is_cancelled,
            "allocations": allocations,
        }
        payload["source_hash"] = compute_source_hash(payload)
        return payload
