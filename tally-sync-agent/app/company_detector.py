from dataclasses import dataclass, asdict
from typing import Any, Dict, List, Optional
import xml.etree.ElementTree as ET

from .tally_client import TallyClient, TallyCompanyUnavailableError


@dataclass
class TallyCompany:
    id: str
    name: str
    gstin: str = ""
    starting_from: str = ""
    currency: str = "INR"

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


class CompanyMismatchError(Exception):
    """Raised when the active Tally company does not match the bound company."""


class CompanyDetector:
    COMPANIES_XML = """<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>RecoverFlowCompanies</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="RecoverFlowCompanies">
            <TYPE>Company</TYPE>
            <FETCH>NAME,GUID,STARTINGFROM,BASECURRENCYNAME,GSTREGISTRATIONNUMBER</FETCH>
          </COLLECTION>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>"""

    def __init__(self, client: TallyClient):
        self.client = client

    def list_companies(self) -> List[TallyCompany]:
        if self.client.protocol == "json":
            resp = self.client.request_json({"request": "ListOfCompanies"})
            companies = []
            for item in resp.get("companies", []):
                name = str(item.get("name", "")).strip()
                if not name:
                    continue
                companies.append(
                    TallyCompany(
                        id=str(item.get("guid") or name).strip(),
                        name=name,
                        gstin=str(item.get("gstin") or "").strip(),
                        starting_from=str(item.get("starting_from") or "").strip(),
                        currency=str(item.get("currency") or "INR").strip(),
                    )
                )
            return companies

        root = self.client.request_xml(self.COMPANIES_XML)
        return self.parse_companies_xml(root)

    @staticmethod
    def parse_companies_xml(root: ET.Element) -> List[TallyCompany]:
        companies: List[TallyCompany] = []
        for elem in root.findall(".//COMPANY"):
            name = (elem.get("NAME") or elem.findtext("NAME") or "").strip()
            guid = (elem.findtext("GUID") or "").strip()
            if not name and not guid:
                continue
            companies.append(
                TallyCompany(
                    id=guid or name,
                    name=name or guid,
                    gstin=(elem.findtext("GSTREGISTRATIONNUMBER") or elem.findtext("GSTIN") or "").strip(),
                    starting_from=(elem.findtext("STARTINGFROM") or "").strip(),
                    currency=(elem.findtext("BASECURRENCYNAME") or "INR").strip() or "INR",
                )
            )
        return companies

    def verify_company(
        self,
        bound_company_id: Optional[str] = None,
        bound_company_name: Optional[str] = None,
    ) -> TallyCompany:
        companies = self.list_companies()
        if not companies:
            raise TallyCompanyUnavailableError("No open TallyPrime company detected.")

        if bound_company_id:
            for c in companies:
                if c.id == bound_company_id:
                    return c
            raise CompanyMismatchError(
                f"Bound Tally company ID '{bound_company_id}' is not open. Open companies: {[c.name for c in companies]}"
            )

        if bound_company_name:
            for c in companies:
                if c.name.lower() == bound_company_name.lower():
                    return c
            raise CompanyMismatchError(
                f"Bound Tally company '{bound_company_name}' is not open. Open companies: {[c.name for c in companies]}"
            )

        return companies[0]
