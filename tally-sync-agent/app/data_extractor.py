import xml.etree.ElementTree as ET
from typing import Any, Dict, List, Optional

from .data_transformer import normalize_tally_date
from .tally_client import TallyClient, TallyProtocolError


class TallyDataExtractor:
    """Extracts Ledgers (filtered by customer group), Sales Vouchers, Receipt Vouchers, and Bill Outstanding."""

    def __init__(self, client: TallyClient, customer_groups: Optional[List[str]] = None):
        self.client = client
        self.customer_groups = {g.strip().lower() for g in (customer_groups or ["Sundry Debtors"])}

    def _company_var(self, company_name: Optional[str]) -> str:
        if not company_name:
            return ""
        escaped = company_name.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        return f"<SVCURRENTCOMPANY>{escaped}</SVCURRENTCOMPANY>"

    @staticmethod
    def _escape_xml_text(value: str) -> str:
        return value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")

    @staticmethod
    def _tdl_string_escape(value: str) -> str:
        return value.replace('"', '""')

    def fetch_ledgers(self, company_name: Optional[str] = None) -> List[Dict[str, Any]]:
        if self.client.protocol == "json":
            resp = self.client.request_json({"request": "Ledgers", "company": company_name})
            return [
                row
                for row in resp.get("ledgers", [])
                if self._is_customer_group(str(row.get("parent", "")))
            ]

        xml_req = f"""<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>RecoverFlowLedgers</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
        {self._company_var(company_name)}
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="RecoverFlowLedgers">
            <TYPE>Ledger</TYPE>
            <FETCH>NAME,PARENT,GUID,ADDRESS,LEDGERMOBILE,LEDGERPHONE,EMAIL,PARTYGSTIN,OPENINGBALANCE,CLOSINGBALANCE,CREDITPERIOD</FETCH>
          </COLLECTION>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>"""
        root = self.client.request_xml(
            xml_req,
            operation="ledger extraction",
        )
        return self.parse_ledgers_xml(root)

    def _is_customer_group(self, parent_group: str) -> bool:
        return parent_group.strip().lower() in self.customer_groups

    def parse_ledgers_xml(
        self,
        root: ET.Element,
        filter_customer_group: bool = True,
    ) -> List[Dict[str, Any]]:
        results: List[Dict[str, Any]] = []
        for elem in root.findall(".//LEDGER"):
            parent = (elem.findtext("PARENT") or "").strip()
            if filter_customer_group and not self._is_customer_group(parent):
                continue

            name = (elem.get("NAME") or elem.findtext("NAME") or "").strip()
            guid = (elem.findtext("GUID") or name).strip()
            address_lines = [a.text.strip() for a in elem.findall(".//ADDRESS.LIST/ADDRESS") if a.text and a.text.strip()]
            phone = (elem.findtext("LEDGERMOBILE") or elem.findtext("LEDGERPHONE") or "").strip()
            closing_balance = elem.findtext("CLOSINGBALANCE")

            results.append({
                "guid": guid,
                "name": name,
                "parent": parent,
                "address": ", ".join(address_lines),
                "phone": phone,
                "email": (elem.findtext("EMAIL") or "").strip(),
                "gstin": (elem.findtext("PARTYGSTIN") or elem.findtext("GSTIN") or "").strip(),
                "opening_balance": (elem.findtext("OPENINGBALANCE") or "0").strip(),
                "closing_balance": closing_balance.strip() if closing_balance is not None else None,
                "credit_period": (elem.findtext("CREDITPERIOD") or "").strip(),
            })
        return results

    def fetch_ledger_by_name(
        self,
        ledger_name: str,
        company_name: Optional[str] = None,
        filter_customer_group: bool = True,
    ) -> List[Dict[str, Any]]:
        clean_name = (ledger_name or "").strip()
        if not clean_name:
            raise ValueError("ledger_name is required for targeted ledger extraction")

        if self.client.protocol == "json":
            resp = self.client.request_json({
                "request": "LedgerByName",
                "ledger_name": clean_name,
                "company": company_name,
            })
            if not isinstance(resp, dict) or not isinstance(resp.get("ledgers"), list):
                raise TallyProtocolError("Malformed JSON ledger lookup response: missing 'ledgers' list")
            matched: List[Dict[str, Any]] = []
            for row in resp.get("ledgers", []):
                if not isinstance(row, dict):
                    raise TallyProtocolError(
                        f"Malformed JSON ledger lookup response for '{clean_name}': ledger entry must be an object"
                    )
                raw_name = row.get("name")
                row_name = raw_name.strip() if isinstance(raw_name, str) else str(raw_name or "").strip()
                if not filter_customer_group and (not isinstance(raw_name, str) or not row_name):
                    raise TallyProtocolError(
                        f"Malformed JSON ledger lookup response for '{clean_name}': missing ledger name"
                    )
                if (not filter_customer_group or self._is_customer_group(str(row.get("parent", "")))) and (
                    row_name.lower() == clean_name.lower()
                ):
                    matched.append(row)
            return matched

        tdl_name = self._escape_xml_text(self._tdl_string_escape(clean_name))
        xml_req = f"""<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>RecoverFlowSingleLedger</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
        {self._company_var(company_name)}
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="RecoverFlowSingleLedger">
            <TYPE>Ledger</TYPE>
            <FILTER>RecoverFlowSingleLedgerFilter</FILTER>
            <FETCH>NAME,PARENT,GUID,ADDRESS,LEDGERMOBILE,LEDGERPHONE,EMAIL,PARTYGSTIN,OPENINGBALANCE,CLOSINGBALANCE,CREDITPERIOD</FETCH>
          </COLLECTION>
          <SYSTEM TYPE="Formulae" NAME="RecoverFlowSingleLedgerFilter">$Name = "{tdl_name}"</SYSTEM>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>"""
        root = self.client.request_xml(
            xml_req,
            operation=f"targeted ledger extraction ({clean_name})",
        )
        collections = root.findall(".//DATA/COLLECTION")
        if len(collections) != 1:
            raise TallyProtocolError(
                f"Malformed Tally ledger lookup response for '{clean_name}': "
                f"expected 1 DATA/COLLECTION element, found {len(collections)}"
            )
        rows = self.parse_ledgers_xml(collections[0], filter_customer_group=filter_customer_group)
        if not filter_customer_group and any(not str(row.get("name") or "").strip() for row in rows):
            raise TallyProtocolError(
                f"Malformed Tally ledger lookup response for '{clean_name}': missing ledger name"
            )
        return [
            row
            for row in rows
            if str(row.get("name") or "").strip().lower() == clean_name.lower()
        ]

    @staticmethod
    def _normalize_date_bound(raw_date: Optional[str], bound_name: str) -> Optional[str]:
        if raw_date is None:
            return None
        text = str(raw_date).strip()
        if not text:
            return None
        normalized = normalize_tally_date(text)
        if normalized is None:
            raise ValueError(f"Invalid {bound_name} date: {raw_date!r}")
        return normalized

    @staticmethod
    def _filter_vouchers_by_date(
        vouchers: List[Dict[str, Any]],
        norm_from: Optional[str],
        norm_to: Optional[str],
    ) -> List[Dict[str, Any]]:
        if norm_from is None and norm_to is None:
            return vouchers
        filtered: List[Dict[str, Any]] = []
        for voucher in vouchers:
            voucher_date = normalize_tally_date(voucher.get("date"))
            # Fail closed: when a date boundary is active, exclude missing/malformed dates
            # so older vouchers cannot slip through on parse errors.
            if voucher_date is None:
                continue
            if norm_from is not None and voucher_date < norm_from:
                continue
            if norm_to is not None and voucher_date > norm_to:
                continue
            filtered.append(voucher)
        return filtered

    def fetch_vouchers(
        self,
        voucher_type: str,
        company_name: Optional[str] = None,
        from_date: Optional[str] = None,
        to_date: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        norm_from = self._normalize_date_bound(from_date, "from_date")
        norm_to = self._normalize_date_bound(to_date, "to_date")

        if self.client.protocol == "json":
            resp = self.client.request_json({
                "request": "Vouchers",
                "voucher_type": voucher_type,
                "company": company_name,
                "from_date": from_date,
                "to_date": to_date,
            })
            return self._filter_vouchers_by_date(
                resp.get("vouchers", []),
                norm_from,
                norm_to,
            )

        date_vars = ""
        filter_terms = [f'$VoucherTypeName = "{self._tdl_string_escape(voucher_type)}"']
        if norm_from:
            tdl_from = norm_from.replace("-", "")
            date_vars += f"<SVFROMDATE>{tdl_from}</SVFROMDATE>"
            filter_terms.append(f'$Date >= $$Date:"{tdl_from}"')
        if norm_to:
            tdl_to = norm_to.replace("-", "")
            date_vars += f"<SVTODATE>{tdl_to}</SVTODATE>"
            filter_terms.append(f'$Date <= $$Date:"{tdl_to}"')

        filter_expr = self._escape_xml_text(" AND ".join(filter_terms))

        xml_req = f"""<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>RecoverFlowVouchers</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
        {self._company_var(company_name)}
        {date_vars}
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="RecoverFlowVouchers">
            <TYPE>Voucher</TYPE>
            <FILTER>RecoverFlowVchFilter</FILTER>
            <FETCH>GUID,MASTERID,ALTERID,VOUCHERNUMBER,VOUCHERTYPENAME,DATE,PARTYLEDGERNAME,AMOUNT,ISCANCELLED,ISDELETED,NARRATION,ALLLEDGERENTRIES.LIST,ALLLEDGERENTRIES.LEDGERNAME,ALLLEDGERENTRIES.AMOUNT,ALLLEDGERENTRIES.BILLALLOCATIONS.NAME,ALLLEDGERENTRIES.BILLALLOCATIONS.BILLTYPE,ALLLEDGERENTRIES.BILLALLOCATIONS.AMOUNT,ALLLEDGERENTRIES.BILLALLOCATIONS.BILLCREDITPERIOD</FETCH>
          </COLLECTION>
          <SYSTEM TYPE="Formulae" NAME="RecoverFlowVchFilter">{filter_expr}</SYSTEM>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>"""
        root = self.client.request_xml(
            xml_req,
            operation=f"{voucher_type} voucher extraction",
        )
        vouchers = self.parse_vouchers_xml(root, expected_type=voucher_type)
        return self._filter_vouchers_by_date(vouchers, norm_from, norm_to)

    def fetch_sales_voucher_by_guid(
        self,
        voucher_guid: str,
        company_name: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        clean_guid = (voucher_guid or "").strip()
        if not clean_guid:
            raise ValueError("voucher_guid is required for targeted Sales voucher extraction")

        if self.client.protocol == "json":
            resp = self.client.request_json({
                "request": "SalesVoucherByGuid",
                "voucher_guid": clean_guid,
                "company": company_name,
            })
            return [
                row
                for row in resp.get("vouchers", [])
                if str(row.get("guid") or "").strip() == clean_guid
                and str(row.get("voucher_type") or "Sales").strip().lower() == "sales"
            ]

        tdl_guid = self._escape_xml_text(self._tdl_string_escape(clean_guid))
        xml_req = f"""<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>RecoverFlowSingleSalesVoucher</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
        {self._company_var(company_name)}
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="RecoverFlowSingleSalesVoucher">
            <TYPE>Voucher</TYPE>
            <FILTER>RecoverFlowSingleSalesFilter</FILTER>
            <FETCH>GUID,MASTERID,ALTERID,VOUCHERNUMBER,VOUCHERTYPENAME,DATE,PARTYLEDGERNAME,AMOUNT,ISCANCELLED,ISDELETED,NARRATION,ALLLEDGERENTRIES.LIST,ALLLEDGERENTRIES.LEDGERNAME,ALLLEDGERENTRIES.AMOUNT,ALLLEDGERENTRIES.BILLALLOCATIONS.NAME,ALLLEDGERENTRIES.BILLALLOCATIONS.BILLTYPE,ALLLEDGERENTRIES.BILLALLOCATIONS.AMOUNT,ALLLEDGERENTRIES.BILLALLOCATIONS.BILLCREDITPERIOD</FETCH>
          </COLLECTION>
          <SYSTEM TYPE="Formulae" NAME="RecoverFlowSingleSalesFilter">$VoucherTypeName = "Sales" AND $Guid = "{tdl_guid}"</SYSTEM>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>"""
        root = self.client.request_xml(
            xml_req,
            operation=f"targeted Sales voucher extraction ({clean_guid})",
        )
        return [
            row
            for row in self.parse_vouchers_xml(root, expected_type="Sales")
            if str(row.get("guid") or "").strip() == clean_guid
        ]

    @staticmethod
    def parse_vouchers_xml(root: ET.Element, expected_type: Optional[str] = None) -> List[Dict[str, Any]]:
        vouchers: List[Dict[str, Any]] = []
        for vch in root.findall(".//VOUCHER"):
            vch_type = (vch.get("VCHTYPE") or vch.findtext("VOUCHERTYPENAME") or "").strip()
            if expected_type and vch_type and vch_type.lower() != expected_type.lower():
                continue

            guid = (vch.findtext("GUID") or vch.findtext("MASTERID") or "").strip()
            vch_num = (vch.findtext("VOUCHERNUMBER") or "").strip()
            party = (vch.findtext("PARTYLEDGERNAME") or "").strip()
            date_raw = (vch.findtext("DATE") or "").strip()
            alter_id = (vch.findtext("ALTERID") or "").strip()
            is_cancelled = (vch.findtext("ISCANCELLED") or "No").strip().lower() == "yes"
            is_deleted = (vch.findtext("ISDELETED") or "No").strip().lower() == "yes"
            narration = (vch.findtext("NARRATION") or "").strip()

            bill_allocs: List[Dict[str, Any]] = []
            party_amount = vch.findtext("AMOUNT") or ""
            tax_amount = 0.0

            for entry in vch.findall(".//ALLLEDGERENTRIES.LIST"):
                ledger_name = (entry.findtext("LEDGERNAME") or "").strip()
                amt_raw = (entry.findtext("AMOUNT") or "0").strip()
                if ledger_name.lower() == party.lower() and amt_raw:
                    party_amount = amt_raw
                elif any(k in ledger_name.lower() for k in ("cgst", "sgst", "igst", "gst", "tax")):
                    try:
                        tax_amount += abs(float(amt_raw.replace(",", "")))
                    except ValueError:
                        pass

                for bill in entry.findall(".//BILLALLOCATIONS.LIST"):
                    bill_name = (bill.findtext("NAME") or "").strip()
                    bill_type = (bill.findtext("BILLTYPE") or "").strip()
                    bill_amt = (bill.findtext("AMOUNT") or "0").strip()
                    credit_period = (bill.findtext("BILLCREDITPERIOD") or "").strip()
                    if bill_name:
                        bill_allocs.append({
                            "name": bill_name,
                            "bill_type": bill_type,
                            "amount": bill_amt,
                            "credit_period": credit_period,
                            "ledger_name": ledger_name,
                            "is_party_ledger": bool(party and ledger_name.lower() == party.lower()),
                        })

            vouchers.append({
                "guid": guid or f"{vch_type}:{vch_num}:{date_raw}",
                "alter_id": alter_id,
                "voucher_number": vch_num,
                "voucher_type": vch_type,
                "date": date_raw,
                "party_name": party,
                "amount": party_amount,
                "tax_amount": tax_amount,
                "is_cancelled": is_cancelled or is_deleted,
                "narration": narration,
                "bill_allocations": bill_allocs,
            })
        return vouchers

    def fetch_bills_outstanding(self, company_name: Optional[str] = None) -> List[Dict[str, Any]]:
        if self.client.protocol == "json":
            resp = self.client.request_json({"request": "BillsReceivable", "company": company_name})
            return resp.get("bills", [])

        xml_req = f"""<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>RecoverFlowBills</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
        {self._company_var(company_name)}
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="RecoverFlowBills">
            <TYPE>Bill</TYPE>
            <FETCH>NAME,PARENT,BILLDATE,BILLDUE,BILLCREDITPERIOD,OPENINGBALANCE,CLOSINGBALANCE</FETCH>
          </COLLECTION>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>"""
        root = self.client.request_xml(
            xml_req,
            operation="outstanding bill extraction",
        )
        return self.parse_bills_xml(root)

    def fetch_bills_outstanding_for_party(
        self,
        party_name: str,
        company_name: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        clean_party = (party_name or "").strip()
        if not clean_party:
            return []

        if self.client.protocol == "json":
            resp = self.client.request_json({
                "request": "BillsReceivableForParty",
                "party_name": clean_party,
                "company": company_name,
            })
            return [
                b
                for b in resp.get("bills", [])
                if str(b.get("party_name") or "").strip().lower() == clean_party.lower()
            ]

        tdl_party = self._escape_xml_text(self._tdl_string_escape(clean_party))
        xml_req = f"""<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>RecoverFlowPartyBills</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
        {self._company_var(company_name)}
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="RecoverFlowPartyBills">
            <TYPE>Bill</TYPE>
            <FILTER>RecoverFlowPartyBillFilter</FILTER>
            <FETCH>NAME,PARENT,BILLDATE,BILLDUE,BILLCREDITPERIOD,OPENINGBALANCE,CLOSINGBALANCE</FETCH>
          </COLLECTION>
          <SYSTEM TYPE="Formulae" NAME="RecoverFlowPartyBillFilter">$Parent = "{tdl_party}"</SYSTEM>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>"""
        root = self.client.request_xml(
            xml_req,
            operation=f"targeted outstanding bill extraction ({clean_party})",
        )
        return [
            b
            for b in self.parse_bills_xml(root)
            if str(b.get("party_name") or "").strip().lower() == clean_party.lower()
        ]

    @staticmethod
    def parse_bills_xml(root: ET.Element) -> List[Dict[str, Any]]:
        bills: List[Dict[str, Any]] = []
        for b in root.findall(".//BILL"):
            bills.append({
                "bill_ref": (b.get("NAME") or b.findtext("NAME") or "").strip(),
                "party_name": (b.findtext("PARENT") or "").strip(),
                "bill_date": (b.findtext("BILLDATE") or "").strip(),
                "due_date": (b.findtext("BILLDUE") or "").strip(),
                "credit_period": (b.findtext("BILLCREDITPERIOD") or "").strip(),
                "opening_amount": (b.findtext("OPENINGBALANCE") or "0").strip(),
                "outstanding_amount": (b.findtext("CLOSINGBALANCE") or "0").strip(),
            })
        return bills