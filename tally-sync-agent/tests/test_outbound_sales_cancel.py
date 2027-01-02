import unittest
import xml.etree.ElementTree as ET
from decimal import Decimal

from app.api_client import ApiClientError
from app.config import AgentConfig
from app.outbound_worker import OutboundReceiptWorker
from app.outbound_xml import (
    OutboundValidationError,
    build_find_bill_outstanding_xml,
    build_find_sales_voucher_by_guid_xml,
    build_sales_voucher_cancel_xml,
    parse_bill_outstanding_xml,
    parse_sales_voucher_by_guid_xml,
    validate_sales_cancel_snapshot,
    verify_bill_wise_outstanding_for_cancel,
    verify_sales_voucher_post_cancel,
    verify_sales_voucher_pre_cancel,
)
from app.retry_manager import NonRetryableError
from app.tally_client import TallyConnectionError


def _sample_cancel_snapshot(**overrides):
    base = {
        "idempotency_key": "rf-inv-cancel-11111111-2222-3333-4444-555555555555-conn-1",
        "business_id": "biz-1",
        "connection_id": "conn-1",
        "external_company_id": "comp-guid-1",
        "invoice_id": "11111111-2222-3333-4444-555555555555",
        "invoice_number": "INV-2027-001",
        "invoice_date": "2027-01-01",
        "total_amount": 500,
        "tally_voucher_guid": "comp-guid-1-00000009",
        "tally_voucher_number": "5",
        "tally_bill_ref": "RF-INV-11111111-2222-3333-4444-555555555555",
        "party_ledger_name": "Acme Traders & Co",
        "party_ledger_guid": "comp-guid-1-000000d1",
        "cancellation_reason": "Customer requested cancellation before dispatch",
        "external_version": 9,
    }
    base.update(overrides)
    return base


def _sample_voucher(**overrides):
    base = {
        "guid": "comp-guid-1-00000009",
        "master_id": "9",
        "alter_id": "9",
        "voucher_number": "5",
        "voucher_type": "Sales",
        "remote_id": "rf-inv-11111111-2222-3333-4444-555555555555-conn-1",
        "date": "20270101",
        "party_ledger_name": "Acme Traders & Co",
        "amount": Decimal("500.00"),
        "bill_allocations": [
            {
                "tally_bill_ref": "RF-INV-11111111-2222-3333-4444-555555555555",
                "bill_type": "New Ref",
                "amount": Decimal("500.00"),
            }
        ],
        "is_cancelled": False,
        "is_cancelled_flag": False,
        "is_deleted_flag": False,
        "narration": "[RF-INV-KEY:rf-inv-11111111-2222-3333-4444-555555555555-conn-1]",
    }
    base.update(overrides)
    return base


class _FakeApi:
    def __init__(self, ops=None, gate_payload=None, ack_error=None, verify_only=False):
        self.ops = ops or []
        self.gate_payload = gate_payload
        self.ack_error = ack_error
        self.verify_only = verify_only
        self.acked = []
        self.failed = []
        self.reconciled = []

    def send_heartbeat(self):
        return {"external_company_id": "comp-guid-1", "external_company_name": "Test Co"}

    def claim_outbound_operations(self, limit=5, lease_seconds=120, external_company_id=None):
        return {"operations": list(self.ops), "claimed_count": len(self.ops)}

    def begin_outbound_export(self, operation_id, claim_token, lease_seconds=120, external_company_id=None):
        return {
            "allowed": True,
            "operation_id": operation_id,
            "operation_type": "cancel_sales_voucher",
            "status": "verifying",
            "verify_only": self.verify_only,
            "payload_snapshot": self.gate_payload,
        }

    def ack_outbound_operation(
        self,
        operation_id,
        claim_token,
        tally_voucher_guid,
        tally_voucher_master_id=None,
        tally_voucher_number=None,
        created_in_tally=True,
        verified_in_tally=True,
        verification_evidence=None,
    ):
        if self.ack_error:
            raise self.ack_error
        self.acked.append({
            "operation_id": operation_id,
            "claim_token": claim_token,
            "tally_voucher_guid": tally_voucher_guid,
            "tally_voucher_master_id": tally_voucher_master_id,
            "tally_voucher_number": tally_voucher_number,
            "created_in_tally": created_in_tally,
            "verified_in_tally": verified_in_tally,
            "verification_evidence": verification_evidence,
        })
        return {"status": "succeeded"}

    def fail_outbound_operation(
        self,
        operation_id,
        claim_token,
        error_code,
        error_message,
        permanent=False,
        retry_after_seconds=60,
        details=None,
    ):
        self.failed.append({
            "operation_id": operation_id,
            "error_code": error_code,
            "error_message": error_message,
            "permanent": permanent,
            "details": details,
        })
        return {"status": "dead_letter" if permanent else "retryable_failed"}

    def reconcile_dead_letter_sales_cancel(
        self,
        operation_id,
        invoice_id,
        tally_voucher_guid,
        tally_voucher_master_id,
        tally_voucher_number,
        verification_evidence,
        reconciliation_reason="post_cancel_tally_verification_recovery",
        external_company_id=None,
    ):
        self.reconciled.append({
            "operation_id": operation_id,
            "invoice_id": invoice_id,
            "tally_voucher_guid": tally_voucher_guid,
            "tally_voucher_master_id": tally_voucher_master_id,
            "tally_voucher_number": tally_voucher_number,
            "verification_evidence": verification_evidence,
            "reconciliation_reason": reconciliation_reason,
            "external_company_id": external_company_id,
        })
        return {"status": "succeeded", "reconciled": True}


class _FakeTally:
    protocol = "xml"

    def __init__(self, lookup_results=None, bill_results=None, bill_sequence=None, cancel_result=None, cancel_error=None):
        self.lookup_results = list(lookup_results or [])
        self.bill_results = bill_results
        self.bill_sequence = list(bill_sequence) if bill_sequence is not None else None
        self.cancel_result = cancel_result or {"created": 0, "altered": 1, "errors": 0, "exceptions": 0}
        self.cancel_error = cancel_error
        self.cancel_xmls = []
        self.lookup_guids = []
        self.bill_lookups = []

    def request_xml(self, xml_body, operation="request"):
        return ET.fromstring(
            """<ENVELOPE><BODY><DATA><COLLECTION>
            <COMPANY><NAME>Test Co</NAME><GUID>comp-guid-1</GUID></COMPANY>
            </COLLECTION></DATA></BODY></ENVELOPE>"""
        )

    def find_sales_voucher_by_guid(self, voucher_guid, company_name=""):
        self.lookup_guids.append((voucher_guid, company_name))
        if not self.lookup_results:
            return []
        nxt = self.lookup_results.pop(0)
        if isinstance(nxt, Exception):
            raise nxt
        return nxt

    def cancel_sales_voucher(self, xml_payload):
        self.cancel_xmls.append(xml_payload)
        if self.cancel_error:
            raise self.cancel_error
        return self.cancel_result

    def find_bill_outstanding_for_cancel(self, bill_ref, party_name, company_name=""):
        self.bill_lookups.append((bill_ref, party_name, company_name))
        if self.bill_sequence is not None:
            nxt = self.bill_sequence.pop(0) if self.bill_sequence else []
            if isinstance(nxt, Exception):
                raise nxt
            return list(nxt)
        if self.bill_results is None:
            return [{
                "name": bill_ref,
                "parent": party_name,
                "opening_balance": Decimal("500.00"),
                "closing_balance": Decimal("500.00"),
            }]
        if isinstance(self.bill_results, Exception):
            raise self.bill_results
        return list(self.bill_results)


def _make_config():
    return AgentConfig(
        bound_company_id="comp-guid-1",
        bound_company_name="Test Co",
    )


class TestSalesVoucherCancellationXmlAndWorker(unittest.TestCase):
    def test_cancel_xml_uses_action_cancel_and_preserves_identity(self):
        snap = _sample_cancel_snapshot()
        xml_str = build_sales_voucher_cancel_xml(
            snap, master_id="9", company_name="Test Co", expected_company_id="comp-guid-1"
        )
        root = ET.fromstring(xml_str)
        self.assertEqual(root.findtext(".//HEADER/TALLYREQUEST"), "Import")
        self.assertEqual(root.findtext(".//HEADER/TYPE"), "Data")
        self.assertEqual(root.findtext(".//HEADER/ID"), "Vouchers")
        self.assertEqual(root.findtext(".//STATICVARIABLES/SVCURRENTCOMPANY"), "Test Co")
        vch = root.find(".//VOUCHER")
        self.assertIsNotNone(vch)
        self.assertEqual(vch.get("ACTION"), "Cancel")
        self.assertEqual(vch.get("VCHTYPE"), "Sales")
        self.assertEqual(vch.get("DATE"), "01-Jan-2027")
        self.assertEqual(vch.get("TAGNAME"), "MASTER ID")
        self.assertEqual(vch.get("TAGVALUE"), "9")
        self.assertNotIn('ACTION="Delete"', xml_str)
        self.assertNotIn('ACTION="Create"', xml_str)
        self.assertEqual(vch.findtext("NARRATION"), "Customer requested cancellation before dispatch")

        with self.assertRaises(OutboundValidationError):
            build_sales_voucher_cancel_xml(snap, master_id="", company_name="Test Co")
        with self.assertRaises(OutboundValidationError):
            build_sales_voucher_cancel_xml(
                _sample_cancel_snapshot(tally_voucher_master_id="10"),
                master_id="9",
                company_name="Test Co",
            )

    def test_guid_lookup_xml_and_parser_extract_alter_id_and_flags(self):
        query_xml = build_find_sales_voucher_by_guid_xml("comp-guid-1-00000009", company_name="Test Co")
        self.assertIn('$VoucherTypeName = "Sales" AND $Guid = "comp-guid-1-00000009"', query_xml)

        resp_xml = """<ENVELOPE><BODY><DATA><COLLECTION>
          <VOUCHER VCHTYPE="Sales">
            <GUID>comp-guid-1-00000009</GUID>
            <MASTERID>9</MASTERID>
            <ALTERID>14</ALTERID>
            <VOUCHERNUMBER>5</VOUCHERNUMBER>
            <VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
            <DATE>20270101</DATE>
            <PARTYLEDGERNAME>Acme Traders &amp; Co</PARTYLEDGERNAME>
            <ISCANCELLED>Yes</ISCANCELLED>
            <ISDELETED>No</ISDELETED>
          </VOUCHER>
        </COLLECTION></DATA></BODY></ENVELOPE>"""
        parsed = parse_sales_voucher_by_guid_xml(ET.fromstring(resp_xml), "comp-guid-1-00000009")
        self.assertEqual(len(parsed), 1)
        self.assertEqual(parsed[0]["alter_id"], "14")
        self.assertTrue(parsed[0]["is_cancelled_flag"])
        self.assertFalse(parsed[0]["is_deleted_flag"])

    def test_snapshot_validation_rejects_company_mismatch_and_short_reason(self):
        with self.assertRaises(OutboundValidationError):
            validate_sales_cancel_snapshot(_sample_cancel_snapshot(), expected_company_id="other-co")
        with self.assertRaises(OutboundValidationError):
            validate_sales_cancel_snapshot(_sample_cancel_snapshot(cancellation_reason="no"))

    def test_successful_cancellation_worker_flow_and_evidence(self):
        snap = _sample_cancel_snapshot()
        pre_vch = _sample_voucher(alter_id="9", is_cancelled=False, is_cancelled_flag=False)
        # Actual TallyPrime cancelled-voucher representation: empty party_ledger_name, None amount, empty bills
        post_vch = _sample_voucher(
            alter_id="15",
            party_ledger_name="",
            amount=None,
            bill_allocations=[],
            is_cancelled=True,
            is_cancelled_flag=True,
        )
        api = _FakeApi(
            ops=[{"operation_id": "op-1", "claim_token": "tok-1", "operation_type": "cancel_sales_voucher"}],
            gate_payload=snap,
        )
        tally = _FakeTally(
            lookup_results=[[pre_vch], [post_vch]],
            bill_sequence=[
                [{"name": snap["tally_bill_ref"], "parent": snap["party_ledger_name"], "closing_balance": Decimal("500.00")}],
                [],
            ],
        )
        worker = OutboundReceiptWorker(_make_config(), tally, api)

        summary = worker.run_once()
        self.assertEqual(summary["succeeded"], 1)
        self.assertEqual(summary["conflicts"], 0)
        self.assertEqual(summary["failed"], 0)
        self.assertEqual(len(tally.cancel_xmls), 1)
        self.assertEqual(len(tally.lookup_guids), 2)
        self.assertEqual(len(tally.bill_lookups), 2)
        self.assertEqual(len(api.acked), 1)

        ack = api.acked[0]
        self.assertFalse(ack["created_in_tally"])
        self.assertTrue(ack["verified_in_tally"])
        self.assertEqual(ack["tally_voucher_guid"], "comp-guid-1-00000009")
        self.assertEqual(ack["tally_voucher_master_id"], "9")
        self.assertEqual(ack["tally_voucher_number"], "5")
        ev = ack["verification_evidence"]
        self.assertEqual(ev["voucher_type"], "Sales")
        self.assertTrue(ev["is_cancelled"])
        self.assertEqual(ev["date"], "20270101")
        self.assertEqual(ev["party_ledger_name"], "")
        self.assertEqual(ev["tally_voucher_guid"], "comp-guid-1-00000009")
        self.assertEqual(ev["tally_voucher_master_id"], "9")
        self.assertEqual(ev["tally_voucher_number"], "5")
        self.assertTrue(ev["bill_outstanding_verified_cleared"])
        self.assertNotIn("tally_bill_ref", ev)
        self.assertEqual(ev["alter_id"], "15")

    def test_rejects_identity_mismatches_and_never_sends_cancel(self):
        snap = _sample_cancel_snapshot()
        for bad_overrides in (
            {"voucher_number": "999"},
            {"party_ledger_name": "Other Customer"},
            {"date": "20270102"},
            {"guid": "comp-guid-1-00000099"},
        ):
            bad_vch = _sample_voucher(**bad_overrides)
            api = _FakeApi(
                ops=[{"operation_id": "op-m", "claim_token": "tok-m", "operation_type": "cancel_sales_voucher"}],
                gate_payload=snap,
            )
            tally = _FakeTally(lookup_results=[[bad_vch]])
            worker = OutboundReceiptWorker(_make_config(), tally, api)
            summary = worker.run_once()
            self.assertEqual(summary["conflicts"], 1, f"Expected conflict for {bad_overrides}")
            self.assertEqual(len(tally.cancel_xmls), 0)
            self.assertTrue(api.failed[0]["permanent"])

    def test_rejects_altered_allocated_and_stale_vouchers(self):
        snap = _sample_cancel_snapshot(external_version=9)
        # 1. Amount altered in Tally
        altered_amt = _sample_voucher(amount=Decimal("600.00"))
        # 2. Unexpected Agst Ref allocation attached in Tally
        allocated_vch = _sample_voucher(
            bill_allocations=[
                {"tally_bill_ref": "RF-INV-11111111-2222-3333-4444-555555555555", "bill_type": "New Ref", "amount": Decimal("500.00")},
                {"tally_bill_ref": "RF-INV-11111111-2222-3333-4444-555555555555", "bill_type": "Agst Ref", "amount": Decimal("100.00")},
            ]
        )
        # 3. Altered version in Tally (alter_id != expected_external_version)
        altered_ver = _sample_voucher(alter_id="12")
        # 4. Deleted voucher in Tally
        deleted_vch = _sample_voucher(is_deleted_flag=True, is_cancelled=True)

        for vch in (altered_amt, allocated_vch, altered_ver, deleted_vch):
            api = _FakeApi(
                ops=[{"operation_id": "op-a", "claim_token": "tok-a", "operation_type": "cancel_sales_voucher"}],
                gate_payload=snap,
            )
            tally = _FakeTally(lookup_results=[[vch]])
            worker = OutboundReceiptWorker(_make_config(), tally, api)
            summary = worker.run_once()
            self.assertEqual(summary["conflicts"], 1)
            self.assertEqual(len(tally.cancel_xmls), 0)

        # 5. Stale post-cancel alter_id (< pre_alter_id) rejected
        ok_post, reasons, _ = verify_sales_voucher_post_cancel(
            _sample_voucher(alter_id="8", is_cancelled_flag=True, is_cancelled=True),
            snap,
            expected_company_id="comp-guid-1",
            min_alter_id=9,
        )
        self.assertFalse(ok_post)
        self.assertTrue(any("stale_alter_id" in r for r in reasons))

    def test_already_cancelled_recovery_acks_without_resending_cancel(self):
        snap = _sample_cancel_snapshot()
        already_cancelled = _sample_voucher(
            alter_id="15",
            party_ledger_name="",
            amount=None,
            bill_allocations=[],
            is_cancelled=True,
            is_cancelled_flag=True,
            is_deleted_flag=False,
        )
        api = _FakeApi(
            ops=[{
                "operation_id": "op-rec",
                "claim_token": "tok-rec",
                "operation_type": "cancel_sales_voucher",
                "requires_tally_lookup": True,
            }],
            gate_payload=snap,
        )
        tally = _FakeTally(lookup_results=[[already_cancelled]], bill_sequence=[[]])
        worker = OutboundReceiptWorker(_make_config(), tally, api)

        summary = worker.run_once()
        self.assertEqual(summary["succeeded"], 1)
        self.assertEqual(len(tally.cancel_xmls), 0)
        self.assertEqual(len(api.acked), 1)
        self.assertTrue(api.acked[0]["verification_evidence"]["is_cancelled"])

    def test_fresh_unattempted_op_rejects_externally_cancelled_voucher(self):
        snap = _sample_cancel_snapshot()
        externally_cancelled = _sample_voucher(
            alter_id="15",
            amount=Decimal("0.00"),
            bill_allocations=[],
            is_cancelled=True,
            is_cancelled_flag=True,
            is_deleted_flag=False,
        )
        api = _FakeApi(
            ops=[{
                "operation_id": "op-ext",
                "claim_token": "tok-ext",
                "operation_type": "cancel_sales_voucher",
                "requires_tally_lookup": False,
            }],
            gate_payload=snap,
        )
        tally = _FakeTally(lookup_results=[[externally_cancelled]])
        worker = OutboundReceiptWorker(_make_config(), tally, api)

        summary = worker.run_once()
        self.assertEqual(summary["conflicts"], 1)
        self.assertEqual(summary["succeeded"], 0)
        self.assertEqual(len(api.acked), 0)
        self.assertEqual(len(tally.cancel_xmls), 0)
        self.assertEqual(api.failed[0]["error_code"], "external_cancellation_conflict")
        self.assertTrue(api.failed[0]["permanent"])

    def test_verify_only_prevents_new_cancel_when_active_but_allows_ack_when_already_cancelled(self):
        snap = _sample_cancel_snapshot()
        # Case 1: Previously attempted, verify_only=True, voucher still active -> NO Cancel XML sent
        api_active = _FakeApi(
            ops=[{
                "operation_id": "op-vo1",
                "claim_token": "tok-vo1",
                "operation_type": "cancel_sales_voucher",
                "requires_tally_lookup": True,
            }],
            gate_payload=snap,
            verify_only=True,
        )
        tally_active = _FakeTally(lookup_results=[[_sample_voucher(alter_id="9", is_cancelled=False, is_cancelled_flag=False)]])
        s_active = OutboundReceiptWorker(_make_config(), tally_active, api_active).run_once()
        self.assertEqual(s_active["failed"], 1)
        self.assertEqual(len(tally_active.cancel_xmls), 0)
        self.assertEqual(len(api_active.acked), 0)
        self.assertEqual(api_active.failed[0]["error_code"], "cancel_disabled_verify_only")
        self.assertFalse(api_active.failed[0]["permanent"])

        # Case 2: Previously attempted, verify_only=True, voucher already cancelled -> ack permitted
        already_cancelled = _sample_voucher(
            alter_id="15",
            party_ledger_name="",
            amount=None,
            bill_allocations=[],
            is_cancelled=True,
            is_cancelled_flag=True,
            is_deleted_flag=False,
        )
        api_done = _FakeApi(
            ops=[{
                "operation_id": "op-vo2",
                "claim_token": "tok-vo2",
                "operation_type": "cancel_sales_voucher",
                "requires_tally_lookup": True,
            }],
            gate_payload=snap,
            verify_only=True,
        )
        tally_done = _FakeTally(lookup_results=[[already_cancelled]], bill_sequence=[[]])
        s_done = OutboundReceiptWorker(_make_config(), tally_done, api_done).run_once()
        self.assertEqual(s_done["succeeded"], 1)
        self.assertEqual(len(tally_done.cancel_xmls), 0)
        self.assertEqual(len(api_done.acked), 1)
        self.assertTrue(api_done.acked[0]["verification_evidence"]["is_cancelled"])

    def test_post_cancel_rejects_mismatched_non_empty_party_and_failed_or_uncleared_bill_lookup(self):
        snap = _sample_cancel_snapshot()
        # 1. Mismatched non-empty party_ledger_name on cancelled voucher rejected
        ok_bad_party, reasons_party, _ = verify_sales_voucher_post_cancel(
            _sample_voucher(
                alter_id="15",
                party_ledger_name="Different Customer",
                amount=None,
                bill_allocations=[],
                is_cancelled=True,
                is_cancelled_flag=True,
            ),
            snap,
            expected_company_id="comp-guid-1",
            bill_outstanding_verified_cleared=True,
        )
        self.assertFalse(ok_bad_party)
        self.assertTrue(any("party_ledger_mismatch" in r for r in reasons_party))

        # 2. Failed post-cancel bill lookup -> ambiguous_timeout
        api_bfail = _FakeApi(
            ops=[{"operation_id": "op-bf", "claim_token": "tok-bf", "operation_type": "cancel_sales_voucher", "requires_tally_lookup": True}],
            gate_payload=snap,
        )
        tally_bfail = _FakeTally(
            lookup_results=[[_sample_voucher(alter_id="15", party_ledger_name="", amount=None, bill_allocations=[], is_cancelled=True, is_cancelled_flag=True)]],
            bill_sequence=[TallyConnectionError("bill timeout")],
        )
        s_bf = OutboundReceiptWorker(_make_config(), tally_bfail, api_bfail).run_once()
        self.assertEqual(s_bf["ambiguous"], 1)
        self.assertEqual(api_bfail.failed[0]["error_code"], "ambiguous_timeout")

        # 3. Uncleared post-cancel bill -> conflict (bill_outstanding_not_cleared)
        api_brem = _FakeApi(
            ops=[{"operation_id": "op-br", "claim_token": "tok-br", "operation_type": "cancel_sales_voucher", "requires_tally_lookup": True}],
            gate_payload=snap,
        )
        tally_brem = _FakeTally(
            lookup_results=[[_sample_voucher(alter_id="15", party_ledger_name="", amount=None, bill_allocations=[], is_cancelled=True, is_cancelled_flag=True)]],
            bill_sequence=[[{"name": snap["tally_bill_ref"], "parent": snap["party_ledger_name"], "closing_balance": Decimal("100.00")}]],
        )
        s_br = OutboundReceiptWorker(_make_config(), tally_brem, api_brem).run_once()
        self.assertEqual(s_br["conflicts"], 1)
        self.assertEqual(api_brem.failed[0]["error_code"], "bill_outstanding_not_cleared")

    def test_dead_letter_sales_cancel_recovery_verifies_without_sending_cancel(self):
        snap = _sample_cancel_snapshot()
        cancelled_vch = _sample_voucher(
            alter_id="12",
            party_ledger_name="",
            amount=None,
            bill_allocations=[],
            is_cancelled=True,
            is_cancelled_flag=True,
        )
        api = _FakeApi()
        tally = _FakeTally(lookup_results=[[cancelled_vch]], bill_sequence=[[]])
        worker = OutboundReceiptWorker(_make_config(), tally, api)

        res = worker.reconcile_dead_letter_sales_cancel("c4bcb711-4e0c-4891-9460-c300514eb477", snap)
        self.assertTrue(res["reconciled"])
        self.assertEqual(res["status"], "reconciled")
        self.assertEqual(len(tally.cancel_xmls), 0)
        self.assertEqual(len(api.reconciled), 1)
        self.assertEqual(api.reconciled[0]["operation_id"], "c4bcb711-4e0c-4891-9460-c300514eb477")
        self.assertEqual(api.reconciled[0]["tally_voucher_master_id"], "9")
        self.assertTrue(api.reconciled[0]["verification_evidence"]["bill_outstanding_verified_cleared"])

        with self.assertRaises(OutboundValidationError):
            parse_bill_outstanding_xml(ET.fromstring("<ENVELOPE><BODY></BODY></ENVELOPE>"), snap["tally_bill_ref"], snap["party_ledger_name"])

    def test_timeouts_report_ambiguous_non_permanently(self):
        snap = _sample_cancel_snapshot()
        # 1. Timeout during pre-cancel lookup
        api1 = _FakeApi(
            ops=[{"operation_id": "op-t1", "claim_token": "tok-t1", "operation_type": "cancel_sales_voucher"}],
            gate_payload=snap,
        )
        tally1 = _FakeTally(lookup_results=[TallyConnectionError("timed out")])
        s1 = OutboundReceiptWorker(_make_config(), tally1, api1).run_once()
        self.assertEqual(s1["ambiguous"], 1)
        self.assertEqual(api1.failed[0]["error_code"], "ambiguous_timeout")
        self.assertFalse(api1.failed[0]["permanent"])

        # 2. Timeout during cancel_sales_voucher
        api2 = _FakeApi(
            ops=[{"operation_id": "op-t2", "claim_token": "tok-t2", "operation_type": "cancel_sales_voucher"}],
            gate_payload=snap,
        )
        tally2 = _FakeTally(
            lookup_results=[[_sample_voucher()]],
            cancel_error=TallyConnectionError("socket reset"),
        )
        s2 = OutboundReceiptWorker(_make_config(), tally2, api2).run_once()
        self.assertEqual(s2["ambiguous"], 1)
        self.assertEqual(api2.failed[0]["error_code"], "ambiguous_timeout")
        self.assertFalse(api2.failed[0]["permanent"])

        # 3. Timeout during post-cancel lookup
        api3 = _FakeApi(
            ops=[{"operation_id": "op-t3", "claim_token": "tok-t3", "operation_type": "cancel_sales_voucher"}],
            gate_payload=snap,
        )
        tally3 = _FakeTally(lookup_results=[[_sample_voucher()], TallyConnectionError("read timeout")])
        s3 = OutboundReceiptWorker(_make_config(), tally3, api3).run_once()
        self.assertEqual(s3["ambiguous"], 1)
        self.assertEqual(api3.failed[0]["error_code"], "ambiguous_timeout")
        self.assertFalse(api3.failed[0]["permanent"])

    def test_ack_failures_report_ack_rejected_or_ack_failed(self):
        snap = _sample_cancel_snapshot()
        pre_vch = _sample_voucher(alter_id="9")
        post_vch = _sample_voucher(alter_id="15", is_cancelled=True, is_cancelled_flag=True)

        api_perm = _FakeApi(
            ops=[{"operation_id": "op-ack1", "claim_token": "tok-ack1", "operation_type": "cancel_sales_voucher"}],
            gate_payload=snap,
            ack_error=NonRetryableError("evidence mismatch"),
        )
        s_perm = OutboundReceiptWorker(
            _make_config(),
            _FakeTally(
                lookup_results=[[pre_vch], [_sample_voucher(alter_id="15", party_ledger_name="", amount=None, bill_allocations=[], is_cancelled=True, is_cancelled_flag=True)]],
                bill_sequence=[
                    [{"name": snap["tally_bill_ref"], "parent": snap["party_ledger_name"], "closing_balance": Decimal("500.00")}],
                    [],
                ],
            ),
            api_perm,
        ).run_once()
        self.assertEqual(s_perm["failed"], 1)
        self.assertEqual(api_perm.failed[0]["error_code"], "ack_rejected")
        self.assertTrue(api_perm.failed[0]["permanent"])

        api_tmp = _FakeApi(
            ops=[{"operation_id": "op-ack2", "claim_token": "tok-ack2", "operation_type": "cancel_sales_voucher"}],
            gate_payload=snap,
            ack_error=ApiClientError("503 unavailable"),
        )
        s_tmp = OutboundReceiptWorker(
            _make_config(),
            _FakeTally(
                lookup_results=[[pre_vch], [_sample_voucher(alter_id="15", party_ledger_name="", amount=None, bill_allocations=[], is_cancelled=True, is_cancelled_flag=True)]],
                bill_sequence=[
                    [{"name": snap["tally_bill_ref"], "parent": snap["party_ledger_name"], "closing_balance": Decimal("500.00")}],
                    [],
                ],
            ),
            api_tmp,
        ).run_once()
        self.assertEqual(s_tmp["failed"], 1)
        self.assertEqual(api_tmp.failed[0]["error_code"], "ack_failed")
        self.assertFalse(api_tmp.failed[0]["permanent"])

    def test_bill_outstanding_safeguards_reject_partial_missing_and_ambiguous(self):
        snap = _sample_cancel_snapshot()
        bill_q = build_find_bill_outstanding_xml(
            snap["tally_bill_ref"], snap["party_ledger_name"], company_name="Test Co"
        )
        self.assertIn("$Name =", bill_q)
        self.assertIn("$Parent =", bill_q)

        bill_xml = """<ENVELOPE><BODY><DATA><COLLECTION>
          <BILL>
            <NAME>RF-INV-11111111-2222-3333-4444-555555555555</NAME>
            <PARENT>Acme Traders &amp; Co</PARENT>
            <OPENINGBALANCE>-500.00</OPENINGBALANCE>
            <CLOSINGBALANCE>-400.00</CLOSINGBALANCE>
          </BILL>
        </COLLECTION></DATA></BODY></ENVELOPE>"""
        parsed_bills = parse_bill_outstanding_xml(
            ET.fromstring(bill_xml), snap["tally_bill_ref"], snap["party_ledger_name"]
        )
        ok_partial, reasons_partial = verify_bill_wise_outstanding_for_cancel(parsed_bills, snap)
        self.assertFalse(ok_partial)
        self.assertTrue(any("bill_closing_balance_mismatch" in r for r in reasons_partial))

        # Worker rejects partial settlement, missing bill, ambiguous bills, and missing master_id
        for bad_bills in (
            [],
            [{"name": snap["tally_bill_ref"], "parent": snap["party_ledger_name"], "closing_balance": Decimal("400.00")}],
            [
                {"name": snap["tally_bill_ref"], "parent": snap["party_ledger_name"], "closing_balance": Decimal("500.00")},
                {"name": snap["tally_bill_ref"], "parent": snap["party_ledger_name"], "closing_balance": Decimal("500.00")},
            ],
        ):
            api = _FakeApi(
                ops=[{"operation_id": "op-b", "claim_token": "tok-b", "operation_type": "cancel_sales_voucher"}],
                gate_payload=snap,
            )
            tally = _FakeTally(lookup_results=[[_sample_voucher()]], bill_results=bad_bills)
            summary = OutboundReceiptWorker(_make_config(), tally, api).run_once()
            self.assertEqual(summary["conflicts"], 1)
            self.assertEqual(api.failed[0]["error_code"], "bill_outstanding_mismatch")
            self.assertEqual(len(tally.cancel_xmls), 0)

        # Timeout on bill outstanding lookup -> ambiguous_timeout, no Cancel sent
        api_to = _FakeApi(
            ops=[{"operation_id": "op-bto", "claim_token": "tok-bto", "operation_type": "cancel_sales_voucher"}],
            gate_payload=snap,
        )
        tally_to = _FakeTally(lookup_results=[[_sample_voucher()]], bill_results=TallyConnectionError("bill timeout"))
        s_to = OutboundReceiptWorker(_make_config(), tally_to, api_to).run_once()
        self.assertEqual(s_to["ambiguous"], 1)
        self.assertEqual(api_to.failed[0]["error_code"], "ambiguous_timeout")
        self.assertEqual(len(tally_to.cancel_xmls), 0)

        # Missing master_id on pre-cancel voucher -> rejected before Cancel
        api_mid = _FakeApi(
            ops=[{"operation_id": "op-mid", "claim_token": "tok-mid", "operation_type": "cancel_sales_voucher"}],
            gate_payload=snap,
        )
        tally_mid = _FakeTally(lookup_results=[[_sample_voucher(master_id=None)]])
        s_mid = OutboundReceiptWorker(_make_config(), tally_mid, api_mid).run_once()
        self.assertEqual(s_mid["conflicts"], 1)
        self.assertEqual(len(tally_mid.cancel_xmls), 0)


if __name__ == "__main__":
    unittest.main()
