import xml.etree.ElementTree as ET
from typing import Any, Dict, List, Optional

from .tally_client import TallyClient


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

    def parse_ledgers_xml(self, root: ET.Element) -> List[Dict[str, Any]]:
        results: List[Dict[str, Any]] = []
        for elem in root.findall(".//LEDGER"):
            parent = (elem.findtext("PARENT") or "").strip()
            if not self._is_customer_group(parent):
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

    def fetch_vouchers(
        self,
        voucher_type: str,
        company_name: Optional[str] = None,
        from_date: Optional[str] = None,
        to_date: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        if self.client.protocol == "json":
            resp = self.client.request_json({
                "request": "Vouchers",
                "voucher_type": voucher_type,
                "company": company_name,
                "from_date": from_date,
                "to_date": to_date,
            })
            return resp.get("vouchers", [])

        date_vars = ""
        if from_date:
            date_vars += f"<SVFROMDATE>{from_date}</SVFROMDATE>"
        if to_date:
            date_vars += f"<SVTODATE>{to_date}</SVTODATE>"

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
            <FETCH>GUID,MASTERID,ALTERID,VOUCHERNUMBER,VOUCHERTYPENAME,DATE,PARTYLEDGERNAME,AMOUNT,ISCANCELLED,ISDELETED,NARRATION,ALLLEDGERENTRIES.LIST</FETCH>
          </COLLECTION>
          <SYSTEM TYPE="Formulae" NAME="RecoverFlowVchFilter">$VoucherTypeName = "{voucher_type}"</SYSTEM>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>"""
        root = self.client.request_xml(
            xml_req,
            operation=f"{voucher_type} voucher extraction",
        )
        return self.parse_vouchers_xml(root, expected_type=voucher_type)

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