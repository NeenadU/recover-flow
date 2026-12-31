import unittest
import xml.etree.ElementTree as ET
from decimal import Decimal

from app.api_client import ApiClientError, RecoverFlowApiClient
from app.config import AgentConfig
from app.outbound_xml import (
    OutboundValidationError,
    build_find_receipt_by_remote_id_xml,
    build_receipt_voucher_import_xml,
    format_correlation_marker,
    parse_import_response_xml,
    parse_receipt_lookup_xml,
    verify_receipt_voucher,
)
from app.outbound_worker import OutboundReceiptWorker
from app.retry_manager import NonRetryableError
from app.tally_client import TallyClient, TallyConnectionError


def sample_snapshot(**overrides):
    base = {
        "idempotency_key": "rf-rcpt-pay1-conn1",
        "payment_id": "pay-1",
        "business_id": "biz-1",
        "connection_id": "conn-1",
        "external_company_id": "TALLY-CO-A",
        "payment_date": "2026-12-20",
        "amount": 350.00,
        "payment_method": "UPI",
        "transaction_reference": "UTR & <123>",
        "notes": "Received from Acme",
        "source": "manual",
        "customer_id": "cust-1",
        "party_ledger_name": "Acme & Co <Ltd>",
        "party_ledger_external_id": "LEDGER-1",
        "cash_bank_ledger_name": "HDFC Bank",
        "cash_bank_ledger_guid": "BANK-1",
        "allocations": [
            {"tally_bill_ref": "SALE/001", "amount": 200.00, "invoice_number": "INV-1"},
            {"tally_bill_ref": "SALE/002", "amount": 150.00, "invoice_number": "INV-2"},
        ],
    }
    base.update(overrides)
    return base


def lookup_xml(
    guid="VCH-GUID-1",
    master_id="101",
    vch_num="RCPT/001",
    date="20261220",
    party="Acme &amp; Co &lt;Ltd&gt;",
    bank="HDFC Bank",
    amount="350.00",
    remote_id="rf-rcpt-pay1-conn1",
    bills=(("SALE/001", "200.00"), ("SALE/002", "150.00")),
    cancelled="No",
):
    bill_xml = "".join(
        f"<BILLALLOCATIONS.LIST><NAME>{n}</NAME><BILLTYPE>Agst Ref</BILLTYPE><AMOUNT>{a}</AMOUNT></BILLALLOCATIONS.LIST>"
        for n, a in bills
    )
    return f"""<ENVELOPE><BODY><DATA><COLLECTION>
      <VOUCHER REMOTEID="{remote_id}" VCHTYPE="Receipt">
        <GUID>{guid}</GUID>
        <MASTERID>{master_id}</MASTERID>
        <VOUCHERNUMBER>{vch_num}</VOUCHERNUMBER>
        <VOUCHERTYPENAME>Receipt</VOUCHERTYPENAME>
        <DATE>{date}</DATE>
        <PARTYLEDGERNAME>{party}</PARTYLEDGERNAME>
        <ISCANCELLED>{cancelled}</ISCANCELLED>
        <ISDELETED>No</ISDELETED>
        <ALLLEDGERENTRIES.LIST>
          <LEDGERNAME>{party}</LEDGERNAME>
          <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
          <AMOUNT>{amount}</AMOUNT>
          {bill_xml}
        </ALLLEDGERENTRIES.LIST>
        <ALLLEDGERENTRIES.LIST>
          <LEDGERNAME>{bank}</LEDGERNAME>
          <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>
          <AMOUNT>-{amount}</AMOUNT>
        </ALLLEDGERENTRIES.LIST>
      </VOUCHER>
    </COLLECTION></DATA></BODY></ENVELOPE>"""


EMPTY_LOOKUP_XML = "<ENVELOPE><BODY><DATA><COLLECTION/></DATA></BODY></ENVELOPE>"
SUCCESS_IMPORT_XML = "<RESPONSE><CREATED>1</CREATED><ALTERED>0</ALTERED><ERRORS>0</ERRORS><LASTVCHID>101</LASTVCHID><LASTVCHMASTERID>101</LASTVCHMASTERID></RESPONSE>"
ERROR_IMPORT_XML = "<RESPONSE><CREATED>0</CREATED><ERRORS>1</ERRORS><LINEERROR>Ledger does not exist</LINEERROR></RESPONSE>"


class FakeApi:
    def __init__(self, ops=None, gate=None, claim_exc=None, ack_exc=None, hb_response=None):
        self.ops = ops if ops is not None else []
        self.gate = gate
        self.claim_exc = claim_exc
        self.ack_exc = ack_exc
        self.hb_response = (
            hb_response
            if hb_response is not None
            else {"ok": True, "external_company_id": "TALLY-CO-A", "external_company_name": "Company A"}
        )
        self.heartbeats = 0
        self.claims = 0
        self.acks = []
        self.fails = []
        self.begins = []

    def send_heartbeat(self, machine_info=None):
        self.heartbeats += 1
        if isinstance(self.hb_response, Exception):
            raise self.hb_response
        return self.hb_response

    def claim_outbound_operations(self, limit=5, lease_seconds=120, external_company_id=None):
        self.claims += 1
        if self.claim_exc:
            raise self.claim_exc
        return {"operations": self.ops, "claimed_count": len(self.ops)}

    def begin_outbound_export(self, operation_id, claim_token, lease_seconds=120, external_company_id=None):
        self.begins.append((operation_id, claim_token))
        if isinstance(self.gate, Exception):
            raise self.gate
        return self.gate

    def ack_outbound_operation(self, **kwargs):
        if self.ack_exc:
            raise self.ack_exc
        self.acks.append(kwargs)
        return {"status": "succeeded"}

    def fail_outbound_operation(self, **kwargs):
        self.fails.append(kwargs)
        return {"status": "dead_letter" if kwargs.get("permanent") else "retryable_failed"}


class TestOutboundReceiptXml(unittest.TestCase):
    def test_xml_generation_escaping_and_bill_allocations(self):
        snap = sample_snapshot()
        xml = build_receipt_voucher_import_xml(snap, company_name="Test & Co", expected_company_id="TALLY-CO-A")
        root = ET.fromstring(xml)
        self.assertEqual(root.findtext(".//SVCURRENTCOMPANY"), "Test & Co")
        vch = root.find(".//VOUCHER")
        self.assertEqual(vch.get("REMOTEID"), "rf-rcpt-pay1-conn1")
        self.assertIsNone(vch.find("GUID"))
        self.assertTrue(vch.findtext("NARRATION").startswith(format_correlation_marker("rf-rcpt-pay1-conn1")))
        self.assertEqual(vch.get("VCHTYPE"), "Receipt")
        self.assertEqual(vch.get("ACTION"), "Create")
        self.assertEqual(vch.findtext("DATE"), "20261220")
        self.assertEqual(vch.findtext("PARTYLEDGERNAME"), "Acme & Co <Ltd>")
        entries = vch.findall("ALLLEDGERENTRIES.LIST")
        self.assertEqual(len(entries), 2)
        bills = entries[0].findall("BILLALLOCATIONS.LIST")
        self.assertEqual(len(bills), 2)
        self.assertEqual(bills[0].findtext("BILLTYPE"), "Agst Ref")
        self.assertEqual(bills[0].findtext("NAME"), "SALE/001")
        self.assertEqual(bills[0].findtext("AMOUNT"), "200.00")
        self.assertEqual(entries[1].findtext("ISDEEMEDPOSITIVE"), "Yes")
        self.assertEqual(entries[1].findtext("AMOUNT"), "-350.00")

    def test_rejects_tally_source_and_company_mismatch_and_unbalanced_allocs(self):
        with self.assertRaises(OutboundValidationError):
            build_receipt_voucher_import_xml(sample_snapshot(source="tally"), expected_company_id="TALLY-CO-A")
        with self.assertRaises(OutboundValidationError):
            build_receipt_voucher_import_xml(sample_snapshot(external_company_id="OTHER"), expected_company_id="TALLY-CO-A")
        with self.assertRaises(OutboundValidationError):
            build_receipt_voucher_import_xml(
                sample_snapshot(allocations=[{"tally_bill_ref": "SALE/001", "amount": 100.00}]),
                expected_company_id="TALLY-CO-A",
            )

    def test_parse_import_response_and_lookup_verification(self):
        res = parse_import_response_xml(ET.fromstring(SUCCESS_IMPORT_XML))
        self.assertEqual(res["created"], 1)
        self.assertEqual(res["errors"], 0)
        self.assertEqual(res["last_vch_id"], "101")

        matches = parse_receipt_lookup_xml(ET.fromstring(lookup_xml()), "rf-rcpt-pay1-conn1")
        self.assertEqual(len(matches), 1)
        self.assertEqual(matches[0]["amount"], Decimal("350.00"))
        ok, reasons = verify_receipt_voucher(matches[0], sample_snapshot(), expected_company_id="TALLY-CO-A")
        self.assertTrue(ok, reasons)

        bad_matches = parse_receipt_lookup_xml(ET.fromstring(lookup_xml(amount="999.00")), "rf-rcpt-pay1-conn1")
        ok2, reasons2 = verify_receipt_voucher(bad_matches[0], sample_snapshot(), expected_company_id="TALLY-CO-A")
        self.assertFalse(ok2)
        self.assertTrue(any("amount_mismatch" in r for r in reasons2))

    def test_lookup_query_uses_dotted_nested_bill_fetch_and_correlation_marker(self):
        query_xml = build_find_receipt_by_remote_id_xml("rf-ctrltest-20270331-001", company_name="RecoverFlow Test")
        root = ET.fromstring(query_xml)
        fetch = root.findtext(".//FETCH") or ""
        for field in (
            "ALLLEDGERENTRIES.LEDGERNAME",
            "ALLLEDGERENTRIES.ISDEEMEDPOSITIVE",
            "ALLLEDGERENTRIES.AMOUNT",
            "ALLLEDGERENTRIES.BILLALLOCATIONS.NAME",
            "ALLLEDGERENTRIES.BILLALLOCATIONS.BILLTYPE",
            "ALLLEDGERENTRIES.BILLALLOCATIONS.AMOUNT",
        ):
            self.assertIn(field, fetch)
        formula = root.findtext(".//SYSTEM") or ""
        self.assertEqual(formula, '$Narration Containing "[RF-KEY:rf-ctrltest-20270331-001]"')
        self.assertNotIn("$RemoteID", formula)
        self.assertNotIn("$GUID", formula)

    def test_parse_lookup_overwritten_remote_id_with_correlation_marker_and_missing_id(self):
        snap = sample_snapshot(
            idempotency_key="rf-ctrltest-20270331-001",
            external_company_id="4d846d77-d006-48ca-9e0c-d6835b048b6c",
            payment_date="2027-03-31",
            amount=500.00,
            party_ledger_name="RF Test Customer 1",
            cash_bank_ledger_name="RF Test Bank 1",
            allocations=[{"tally_bill_ref": "RF-TEST-BILL-001", "amount": 500.00}],
        )
        # Simulates live TallyPrime overwriting REMOTEID with internal GUID while preserving NARRATION marker.
        tally_xml = """<ENVELOPE><BODY><DATA><COLLECTION>
          <VOUCHER REMOTEID="4d846d77-d006-48ca-9e0c-d6835b048b6c-00000003" VCHTYPE="Receipt">
            <GUID>4d846d77-d006-48ca-9e0c-d6835b048b6c-00000003</GUID>
            <MASTERID>3</MASTERID>
            <VOUCHERNUMBER>1</VOUCHERNUMBER>
            <VOUCHERTYPENAME>Receipt</VOUCHERTYPENAME>
            <DATE>20270331</DATE>
            <PARTYLEDGERNAME>RF Test Customer 1</PARTYLEDGERNAME>
            <NARRATION>[RF-KEY:rf-ctrltest-20270331-001] | RecoverFlow Payment pay-1</NARRATION>
            <ISCANCELLED>No</ISCANCELLED>
            <ISDELETED>No</ISDELETED>
            <ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>RF Test Customer 1</LEDGERNAME>
              <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
              <AMOUNT>500.00</AMOUNT>
              <BILLALLOCATIONS.LIST>
                <NAME>RF-TEST-BILL-001</NAME>
                <BILLTYPE>Agst Ref</BILLTYPE>
                <AMOUNT>500.00</AMOUNT>
              </BILLALLOCATIONS.LIST>
            </ALLLEDGERENTRIES.LIST>
            <ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>RF Test Bank 1</LEDGERNAME>
              <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>
              <AMOUNT>-500.00</AMOUNT>
            </ALLLEDGERENTRIES.LIST>
          </VOUCHER>
        </COLLECTION></DATA></BODY></ENVELOPE>"""
        matches = parse_receipt_lookup_xml(ET.fromstring(tally_xml), "rf-ctrltest-20270331-001")
        self.assertEqual(len(matches), 1)
        self.assertTrue(matches[0]["matched_by_correlation_marker"])
        ok, reasons = verify_receipt_voucher(
            matches[0], snap, expected_company_id="4d846d77-d006-48ca-9e0c-d6835b048b6c"
        )
        self.assertTrue(ok, reasons)

        # Marker must never confuse prefix-similar identifiers (e.g. -001 vs -0010).
        self.assertEqual(parse_receipt_lookup_xml(ET.fromstring(tally_xml), "rf-ctrltest-20270331-00"), [])

        # Voucher missing REMOTEID, GUID match, and correlation marker must NOT match.
        unmarked = tally_xml.replace("[RF-KEY:rf-ctrltest-20270331-001] | ", "")
        self.assertEqual(parse_receipt_lookup_xml(ET.fromstring(unmarked), "rf-ctrltest-20270331-001"), [])

        # Captured live malformed bill allocation (missing NAME/BILLTYPE) must fail verification.
        missing_bill_fields = tally_xml.replace("<NAME>RF-TEST-BILL-001</NAME>", "").replace(
            "<BILLTYPE>Agst Ref</BILLTYPE>", ""
        )
        bad = parse_receipt_lookup_xml(ET.fromstring(missing_bill_fields), "rf-ctrltest-20270331-001")
        self.assertEqual(len(bad), 1)
        ok_bad, reasons_bad = verify_receipt_voucher(
            bad[0], snap, expected_company_id="4d846d77-d006-48ca-9e0c-d6835b048b6c"
        )
        self.assertFalse(ok_bad)
        self.assertIn("bill_allocations_mismatch", reasons_bad)

    def test_duplicate_matches_report_permanent_conflict_in_worker(self):
        dup_xml = f"""<ENVELOPE><BODY><DATA><COLLECTION>
          <VOUCHER REMOTEID="INTERNAL-1" VCHTYPE="Receipt">
            <GUID>INTERNAL-1</GUID><MASTERID>1</MASTERID><VOUCHERNUMBER>1</VOUCHERNUMBER>
            <VOUCHERTYPENAME>Receipt</VOUCHERTYPENAME><DATE>20261220</DATE>
            <PARTYLEDGERNAME>Acme &amp; Co &lt;Ltd&gt;</PARTYLEDGERNAME>
            <NARRATION>[RF-KEY:rf-rcpt-pay1-conn1] | RecoverFlow Payment pay-1</NARRATION>
          </VOUCHER>
          <VOUCHER REMOTEID="INTERNAL-2" VCHTYPE="Receipt">
            <GUID>INTERNAL-2</GUID><MASTERID>2</MASTERID><VOUCHERNUMBER>2</VOUCHERNUMBER>
            <VOUCHERTYPENAME>Receipt</VOUCHERTYPENAME><DATE>20261220</DATE>
            <PARTYLEDGERNAME>Acme &amp; Co &lt;Ltd&gt;</PARTYLEDGERNAME>
            <NARRATION>[RF-KEY:rf-rcpt-pay1-conn1] | RecoverFlow Payment pay-1</NARRATION>
          </VOUCHER>
        </COLLECTION></DATA></BODY></ENVELOPE>"""
        calls = []
        api = FakeApi(
            ops=[{
                "operation_id": "op-dup",
                "claim_token": "tok-dup",
                "requires_tally_lookup": True,
                "payload_snapshot": sample_snapshot(),
            }],
            gate={"allowed": True, "requires_tally_lookup": True, "payload_snapshot": sample_snapshot()},
        )
        worker = OutboundReceiptWorker(
            AgentConfig(bound_company_id="TALLY-CO-A", bound_company_name="Company A"),
            TallyClient(transport_fn=lambda u, p, t: (
                '<ENVELOPE><BODY><DATA><COLLECTION><COMPANY NAME="Company A"><GUID>TALLY-CO-A</GUID><NAME>Company A</NAME></COMPANY></COLLECTION></DATA></BODY></ENVELOPE>'
                if "RecoverFlowCompanies" in p
                else (calls.append(p) or dup_xml)
            )),
            api,
        )
        res = worker.run_once()
        self.assertEqual(res["conflicts"], 1)
        self.assertEqual(res["succeeded"], 0)
        self.assertEqual(len(calls), 1)
        self.assertFalse(any("Import Data" in c for c in calls))
        self.assertEqual(api.fails[0]["error_code"], "duplicate_voucher_conflict")
        self.assertTrue(api.fails[0]["permanent"])


class TestOutboundReceiptWorker(unittest.TestCase):
    COMPANIES_XML = """<ENVELOPE><BODY><DATA><COLLECTION>
      <COMPANY NAME="Company A"><GUID>TALLY-CO-A</GUID><NAME>Company A</NAME></COMPANY>
    </COLLECTION></DATA></BODY></ENVELOPE>"""

    def _transport(self, responses=None, calls=None, companies_xml=None):
        c_xml = companies_xml if companies_xml is not None else self.COMPANIES_XML
        queue = list(responses) if responses is not None else []

        def fn(url, payload, timeout):
            if "RecoverFlowCompanies" in payload:
                return c_xml
            if calls is not None:
                calls.append(payload)
            return queue.pop(0) if queue else ""

        return fn

    def _cfg(self):
        return AgentConfig(bound_company_id="TALLY-CO-A", bound_company_name="Company A")

    def _op(self, requires_lookup=False):
        return {
            "operation_id": "op-1",
            "claim_token": "tok-1",
            "requires_tally_lookup": requires_lookup,
            "payload_snapshot": sample_snapshot(),
        }

    def test_happy_path_create_readback_and_ack(self):
        responses = [EMPTY_LOOKUP_XML, SUCCESS_IMPORT_XML, lookup_xml()]
        calls = []

        api = FakeApi(
            ops=[self._op()],
            gate={"allowed": True, "requires_tally_lookup": True, "payload_snapshot": sample_snapshot()},
        )
        worker = OutboundReceiptWorker(self._cfg(), TallyClient(transport_fn=self._transport(responses, calls)), api)
        res = worker.run_once()
        self.assertEqual(res["succeeded"], 1)
        self.assertEqual(len(calls), 3)
        self.assertEqual(len(api.acks), 1)
        self.assertTrue(api.acks[0]["created_in_tally"])
        self.assertTrue(api.acks[0]["verified_in_tally"])

    def test_existing_voucher_found_by_remote_id_prevents_duplicate_create(self):
        responses = [lookup_xml()]
        calls = []

        api = FakeApi(
            ops=[self._op(requires_lookup=True)],
            gate={"allowed": True, "requires_tally_lookup": True, "payload_snapshot": sample_snapshot()},
        )
        worker = OutboundReceiptWorker(self._cfg(), TallyClient(transport_fn=self._transport(responses, calls)), api)
        res = worker.run_once()
        self.assertEqual(res["succeeded"], 1)
        self.assertEqual(len(calls), 1)  # lookup ONLY, zero Create XML sent!
        self.assertFalse(api.acks[0]["created_in_tally"])

    def test_timeout_during_import_reports_ambiguous_timeout(self):
        state = {"n": 0}

        def transport(url, payload, timeout):
            if "RecoverFlowCompanies" in payload:
                return self.COMPANIES_XML
            state["n"] += 1
            if state["n"] == 1:
                return EMPTY_LOOKUP_XML
            raise TallyConnectionError("timed out")

        api = FakeApi(
            ops=[self._op()],
            gate={"allowed": True, "requires_tally_lookup": True, "payload_snapshot": sample_snapshot()},
        )
        worker = OutboundReceiptWorker(self._cfg(), TallyClient(transport_fn=transport), api)
        res = worker.run_once()
        self.assertEqual(res["ambiguous"], 1)
        self.assertEqual(api.fails[0]["error_code"], "ambiguous_timeout")
        self.assertFalse(api.fails[0]["permanent"])

    def test_import_rejected_when_confirmed_absent_reports_permanent_failure(self):
        responses = [EMPTY_LOOKUP_XML, ERROR_IMPORT_XML, EMPTY_LOOKUP_XML]
        api = FakeApi(
            ops=[self._op()],
            gate={"allowed": True, "requires_tally_lookup": True, "payload_snapshot": sample_snapshot()},
        )
        worker = OutboundReceiptWorker(self._cfg(), TallyClient(transport_fn=self._transport(responses)), api)
        res = worker.run_once()
        self.assertEqual(res["failed"], 1)
        self.assertEqual(api.fails[0]["error_code"], "tally_import_rejected")
        self.assertTrue(api.fails[0]["permanent"])

    def test_pre_export_gate_cancelled_or_stale_skips_tally(self):
        called = []
        api = FakeApi(ops=[self._op()], gate={"allowed": False, "status": "cancelled"})
        worker = OutboundReceiptWorker(
            self._cfg(),
            TallyClient(transport_fn=self._transport([], called)),
            api,
        )
        res = worker.run_once()
        self.assertEqual(res["skipped"], 1)
        self.assertEqual(called, [])

    def test_stale_claim_token_and_auth_failure_never_touch_tally(self):
        called = []
        api_stale = FakeApi(ops=[self._op()], gate=NonRetryableError("HTTP 409: stale claim"))
        worker_stale = OutboundReceiptWorker(
            self._cfg(),
            TallyClient(transport_fn=self._transport([], called)),
            api_stale,
        )
        self.assertEqual(worker_stale.run_once()["skipped"], 1)
        self.assertEqual(called, [])

        api_auth = FakeApi(claim_exc=NonRetryableError("HTTP 403: disabled"))
        worker_auth = OutboundReceiptWorker(self._cfg(), TallyClient(transport_fn=self._transport([])), api_auth)
        self.assertEqual(worker_auth.run_once()["status"], "disabled_or_unauthorized")

    def test_ack_failure_after_verified_tally_create_marks_ambiguous(self):
        responses = [EMPTY_LOOKUP_XML, SUCCESS_IMPORT_XML, lookup_xml()]
        api = FakeApi(
            ops=[self._op()],
            gate={"allowed": True, "requires_tally_lookup": True, "payload_snapshot": sample_snapshot()},
            ack_exc=ApiClientError("HTTP 500: network drop"),
        )
        worker = OutboundReceiptWorker(self._cfg(), TallyClient(transport_fn=self._transport(responses)), api)
        res = worker.run_once()
        self.assertEqual(res["ambiguous"], 1)
        self.assertEqual(res["succeeded"], 0)

    def test_existing_conflicting_voucher_reports_permanent_conflict(self):
        responses = [lookup_xml(amount="999.00")]
        api = FakeApi(
            ops=[self._op(requires_lookup=True)],
            gate={"allowed": True, "requires_tally_lookup": True, "payload_snapshot": sample_snapshot()},
        )
        worker = OutboundReceiptWorker(self._cfg(), TallyClient(transport_fn=self._transport(responses)), api)
        res = worker.run_once()
        self.assertEqual(res["conflicts"], 1)
        self.assertEqual(api.fails[0]["error_code"], "voucher_verification_mismatch")
        self.assertTrue(api.fails[0]["permanent"])

    def test_run_once_hydrates_company_binding_from_heartbeat(self):
        cfg = AgentConfig(bound_company_id="", bound_company_name="")
        api = FakeApi(
            ops=[],
            hb_response={"ok": True, "external_company_id": "TALLY-CO-A", "external_company_name": "Company A"},
        )
        worker = OutboundReceiptWorker(cfg, TallyClient(transport_fn=self._transport([])), api)
        res = worker.run_once()
        self.assertEqual(res["status"], "ok")
        self.assertEqual(api.heartbeats, 1)
        self.assertEqual(api.claims, 1)
        self.assertEqual(cfg.bound_company_id, "TALLY-CO-A")
        self.assertEqual(cfg.bound_company_name, "Company A")

    def test_run_once_company_mismatch_or_unavailable_prevents_claim_and_import(self):
        other_company_xml = """<ENVELOPE><BODY><DATA><COLLECTION>
          <COMPANY NAME="Other"><GUID>OTHER-GUID</GUID><NAME>Other</NAME></COMPANY>
        </COLLECTION></DATA></BODY></ENVELOPE>"""
        calls = []
        api = FakeApi(ops=[self._op()])
        worker = OutboundReceiptWorker(
            self._cfg(),
            TallyClient(transport_fn=self._transport([], calls, companies_xml=other_company_xml)),
            api,
        )
        res = worker.run_once()
        self.assertEqual(res["status"], "company_mismatch")
        self.assertEqual(res["claimed"], 0)
        self.assertEqual(api.claims, 0)
        self.assertEqual(api.begins, [])
        self.assertEqual(api.acks, [])
        self.assertEqual(api.fails, [])
        self.assertEqual(calls, [])

        # Tally unavailable also prevents claiming
        api_down = FakeApi(ops=[self._op()])
        worker_down = OutboundReceiptWorker(
            self._cfg(),
            TallyClient(transport_fn=lambda u, p, t: (_ for _ in ()).throw(TallyConnectionError("down"))),
            api_down,
        )
        res_down = worker_down.run_once()
        self.assertEqual(res_down["status"], "tally_unavailable")
        self.assertEqual(api_down.claims, 0)

    def test_dry_run_never_mutates_backend_or_imports_voucher(self):
        companies_xml = """<ENVELOPE><BODY><DATA><COLLECTION>
          <COMPANY NAME="Company A"><GUID>TALLY-CO-A</GUID><NAME>Company A</NAME></COMPANY>
        </COLLECTION></DATA></BODY></ENVELOPE>"""

        def assert_no_mutations(api):
            self.assertEqual(api.claims, 0)
            self.assertEqual(api.begins, [])
            self.assertEqual(api.acks, [])
            self.assertEqual(api.fails, [])

        # Ready when absent
        calls_ready = []
        responses_ready = [companies_xml, EMPTY_LOOKUP_XML]
        api_ready = FakeApi()
        worker_ready = OutboundReceiptWorker(
            AgentConfig(),
            TallyClient(transport_fn=lambda u, p, t: calls_ready.append(p) or responses_ready.pop(0)),
            api_ready,
        )
        res_ready = worker_ready.dry_run(snapshot=sample_snapshot())
        self.assertEqual(res_ready["status"], "ready")
        self.assertFalse(res_ready["mutations_performed"])
        self.assertEqual(len(calls_ready), 2)
        self.assertFalse(any("Import Data" in c for c in calls_ready))
        assert_no_mutations(api_ready)

        # Already exists when matching voucher found
        responses_exists = [companies_xml, lookup_xml()]
        api_exists = FakeApi()
        worker_exists = OutboundReceiptWorker(
            AgentConfig(),
            TallyClient(transport_fn=lambda u, p, t: responses_exists.pop(0)),
            api_exists,
        )
        res_exists = worker_exists.dry_run(snapshot=sample_snapshot())
        self.assertEqual(res_exists["status"], "already_exists")
        assert_no_mutations(api_exists)

        # Blocked on conflicting voucher
        responses_conflict = [companies_xml, lookup_xml(amount="999.00")]
        api_conflict = FakeApi()
        worker_conflict = OutboundReceiptWorker(
            AgentConfig(),
            TallyClient(transport_fn=lambda u, p, t: responses_conflict.pop(0)),
            api_conflict,
        )
        res_conflict = worker_conflict.dry_run(snapshot=sample_snapshot())
        self.assertEqual(res_conflict["status"], "blocked")
        assert_no_mutations(api_conflict)

        # Blocked on unbound company
        api_unbound = FakeApi(hb_response={"ok": True, "external_company_id": None})
        worker_unbound = OutboundReceiptWorker(
            AgentConfig(),
            TallyClient(transport_fn=lambda u, p, t: (_ for _ in ()).throw(AssertionError("Tally must not be called"))),
            api_unbound,
        )
        self.assertEqual(worker_unbound.run_once(dry_run=True)["status"], "skipped_unbound_company")
        assert_no_mutations(api_unbound)

        # Blocked on local company mismatch
        other_company_xml = """<ENVELOPE><BODY><DATA><COLLECTION>
          <COMPANY NAME="Other"><GUID>OTHER-GUID</GUID><NAME>Other</NAME></COMPANY>
        </COLLECTION></DATA></BODY></ENVELOPE>"""
        api_mismatch = FakeApi()
        worker_mismatch = OutboundReceiptWorker(
            AgentConfig(),
            TallyClient(transport_fn=lambda u, p, t: other_company_xml),
            api_mismatch,
        )
        self.assertEqual(worker_mismatch.dry_run()["status"], "company_mismatch")
        assert_no_mutations(api_mismatch)

    def test_outbound_uses_tally_bill_ref_not_voucher_number_and_requires_agst_ref(self):
        snap = sample_snapshot()
        snap["allocations"] = [
            {"tally_bill_ref": "RF-TEST-INV-001", "invoice_number": "1", "amount": 1.00}
        ]
        snap["amount"] = 1.00

        xml = build_receipt_voucher_import_xml(
            snap,
            company_name="RecoverFlow Test",
            expected_company_id=snap["external_company_id"],
        )
        self.assertIn("<NAME>RF-TEST-INV-001</NAME>", xml)
        self.assertNotIn("<NAME>1</NAME>", xml)
        self.assertIn("<BILLTYPE>Agst Ref</BILLTYPE>", xml)

        base_vch = {
            "guid": "vch-guid-3",
            "master_id": "6",
            "voucher_number": "3",
            "voucher_type": "Receipt",
            "date": snap["payment_date"].replace("-", ""),
            "party_ledger_name": snap["party_ledger_name"],
            "cash_bank_ledger_name": snap["cash_bank_ledger_name"],
            "amount": Decimal("1.00"),
            "is_cancelled": False,
        }
        # New Ref must still be rejected
        ok_new, reasons_new = verify_receipt_voucher(
            {**base_vch, "bill_allocations": [{"tally_bill_ref": "RF-TEST-INV-001", "bill_type": "New Ref", "amount": Decimal("1.00")}]},
            snap,
            expected_company_id=snap["external_company_id"],
        )
        self.assertFalse(ok_new)
        self.assertIn("bill_allocations_mismatch", reasons_new)

        # Agst Ref RF-TEST-INV-001 succeeds
        ok_agst, reasons_agst = verify_receipt_voucher(
            {**base_vch, "bill_allocations": [{"tally_bill_ref": "RF-TEST-INV-001", "bill_type": "Agst Ref", "amount": Decimal("1.00")}]},
            snap,
            expected_company_id=snap["external_company_id"],
        )
        self.assertTrue(ok_agst, reasons_agst)

    def test_reconcile_dead_letter_verification_guards_and_never_creates_voucher(self):
        snap = sample_snapshot()
        snap["amount"] = 1.00
        snap["allocations"] = [{"tally_bill_ref": "RF-TEST-INV-001", "invoice_number": "1", "amount": 1.00}]
        key = snap["idempotency_key"]
        co_guid = snap["external_company_id"]
        co_name = "Acme Co"

        def make_lookup_xml(
            guid="VCH-GUID-3",
            master_id="6",
            vch_num="3",
            vch_type="Receipt",
            date="20261220",
            party="Acme &amp; Co &lt;Ltd&gt;",
            bank="HDFC Bank",
            amt="1.00",
            bill_name="RF-TEST-INV-001",
            bill_type="Agst Ref",
            cancelled="No",
            narration=None,
            duplicate=False,
        ):
            narr = narration if narration is not None else f"[RF-KEY:{key}] | RecoverFlow Payment pay-1"
            vch = f"""<VOUCHER REMOTEID="0" VCHTYPE="{vch_type}">
              <GUID>{guid}</GUID>
              <MASTERID>{master_id}</MASTERID>
              <VOUCHERNUMBER>{vch_num}</VOUCHERNUMBER>
              <VOUCHERTYPENAME>{vch_type}</VOUCHERTYPENAME>
              <DATE>{date}</DATE>
              <PARTYLEDGERNAME>{party}</PARTYLEDGERNAME>
              <ISCANCELLED>{cancelled}</ISCANCELLED>
              <ISDELETED>No</ISDELETED>
              <NARRATION>{narr}</NARRATION>
              <ALLLEDGERENTRIES.LIST>
                <LEDGERNAME>{party}</LEDGERNAME>
                <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
                <AMOUNT>{amt}</AMOUNT>
                <BILLALLOCATIONS.LIST>
                  <NAME>{bill_name}</NAME>
                  <BILLTYPE>{bill_type}</BILLTYPE>
                  <AMOUNT>{amt}</AMOUNT>
                </BILLALLOCATIONS.LIST>
              </ALLLEDGERENTRIES.LIST>
              <ALLLEDGERENTRIES.LIST>
                <LEDGERNAME>{bank}</LEDGERNAME>
                <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>
                <AMOUNT>-{amt}</AMOUNT>
              </ALLLEDGERENTRIES.LIST>
            </VOUCHER>"""
            vchs = vch + (vch if duplicate else "")
            return f"<ENVELOPE><BODY><DATA><COLLECTION>{vchs}</COLLECTION></DATA></BODY></ENVELOPE>"

        company_xml = f"""<ENVELOPE><BODY><DATA><COLLECTION>
          <COMPANY NAME="{co_name}"><GUID>{co_guid}</GUID><NAME>{co_name}</NAME></COMPANY>
        </COLLECTION></DATA></BODY></ENVELOPE>"""

        class ReconcileApi(FakeApi):
            def __init__(self):
                super().__init__()
                self.reconcile_calls = []

            def reconcile_dead_letter_operation(self, **kwargs):
                self.reconcile_calls.append(kwargs)
                return {"operation_id": kwargs["operation_id"], "status": "succeeded", "already_reconciled": False}

        # 1. Happy path: verified voucher reconciles without calling import_receipt_voucher
        api_ok = ReconcileApi()
        calls_ok = []

        def transport_ok(_u, payload, _t):
            if "Import Data" in payload:
                raise AssertionError("Reconciliation MUST NEVER send Import Data")
            calls_ok.append(payload)
            return company_xml if "<TYPE>Company</TYPE>" in payload else make_lookup_xml()

        worker_ok = OutboundReceiptWorker(AgentConfig(), TallyClient(transport_fn=transport_ok), api_ok)
        res_ok = worker_ok.reconcile_dead_letter_operation(
            operation_id="op-dead-1",
            snapshot=snap,
            expected_voucher_guid="VCH-GUID-3",
            expected_master_id="6",
            expected_voucher_number="3",
        )
        self.assertTrue(res_ok["reconciled"], res_ok)
        self.assertEqual(len(api_ok.reconcile_calls), 1)
        self.assertTrue(res_ok["verification_evidence"]["verified"])

        # 2. All negative cases MUST fail verification and NEVER call backend reconcile RPC
        negative_cases = [
            ("new_ref", make_lookup_xml(bill_type="New Ref")),
            ("wrong_bill_ref", make_lookup_xml(bill_name="1")),
            ("wrong_amount", make_lookup_xml(amt="2.00")),
            ("wrong_party", make_lookup_xml(party="Other Customer")),
            ("wrong_bank", make_lookup_xml(bank="ICICI Bank")),
            ("wrong_guid", make_lookup_xml(guid="VCH-GUID-OTHER")),
            ("wrong_master_id", make_lookup_xml(master_id="99")),
            ("duplicate_matches", make_lookup_xml(duplicate=True)),
            ("missing_marker", make_lookup_xml(narration="plain narration without key")),
            ("cancelled_voucher", make_lookup_xml(cancelled="Yes")),
        ]
        for label, resp_xml in negative_cases:
            api_neg = ReconcileApi()

            def make_transport(xml_str):
                return lambda _u, payload, _t: company_xml if "<TYPE>Company</TYPE>" in payload else xml_str

            worker_neg = OutboundReceiptWorker(
                AgentConfig(),
                TallyClient(transport_fn=make_transport(resp_xml)),
                api_neg,
            )
            res_neg = worker_neg.reconcile_dead_letter_operation(
                operation_id="op-dead-1",
                snapshot=snap,
                expected_voucher_guid="VCH-GUID-3",
                expected_master_id="6",
                expected_voucher_number="3",
            )
            self.assertFalse(res_neg["reconciled"], f"{label} unexpectedly succeeded")
            self.assertEqual(res_neg["status"], "verification_failed", label)
            self.assertEqual(len(api_neg.reconcile_calls), 0, f"{label} must not call backend RPC")

    def test_cli_reconcile_dead_letter_initializes_outbound_worker_cleanly(self):
        import io
        import json
        import os
        import tempfile
        from contextlib import redirect_stdout
        from unittest.mock import patch
        from app import main as agent_main
        from app.config import StoredCredentials

        snap = sample_snapshot()
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8") as tmp:
            json.dump(snap, tmp)
            snap_path = tmp.name

        try:
            fake_cfg = AgentConfig(
                api_base_url="https://oxmxzisoysquoabnvlwu.supabase.co/functions/v1",
                supabase_anon_key="anon-key",
                bound_company_id=snap["external_company_id"],
                bound_company_name="Acme Co",
            )
            with (
                patch.object(agent_main.AgentConfig, "load", return_value=fake_cfg),
                patch.object(fake_cfg, "validate", return_value=None),
                patch.object(
                    agent_main.CredentialStore,
                    "load",
                    return_value=StoredCredentials("agent-1", "biz-1", "conn-1", "rfa_tok"),
                ),
                patch.object(
                    agent_main.OutboundReceiptWorker,
                    "reconcile_dead_letter_operation",
                    return_value={"status": "reconciled", "reconciled": True},
                ) as mock_rec,
            ):
                buf = io.StringIO()
                with redirect_stdout(buf):
                    rc = agent_main.main([
                        "--config", "config.staging.json",
                        "reconcile-dead-letter",
                        "--operation-id", "op-1",
                        "--snapshot-file", snap_path,
                        "--voucher-guid", "VCH-GUID-3",
                        "--master-id", "6",
                        "--voucher-number", "3",
                    ])
                self.assertEqual(rc, 0)
                mock_rec.assert_called_once()
                out = json.loads(buf.getvalue())
                self.assertTrue(out["reconciled"])
        finally:
            os.remove(snap_path)


if __name__ == "__main__":
    unittest.main()
