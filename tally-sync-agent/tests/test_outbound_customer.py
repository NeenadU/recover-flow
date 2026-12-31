import sys
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import AgentConfig
from app.outbound_worker import OutboundReceiptWorker
from app.outbound_xml import (
    OutboundValidationError,
    build_customer_ledger_import_xml,
    build_find_ledger_by_marker_xml,
    format_customer_correlation_marker,
    parse_ledger_marker_lookup_xml,
    verify_customer_ledger,
)


def _sample_customer_snapshot():
    return {
        "idempotency_key": "rf-cust-11111111-2222-3333-4444-555555555555-aaaaaaaa",
        "customer_id": "11111111-2222-3333-4444-555555555555",
        "business_id": "biz-1",
        "connection_id": "aaaaaaaa",
        "external_company_id": "comp-guid-1",
        "name": "RF Outbound Customer 1",
        "phone": "9876543210",
        "email": "cust1@example.com",
        "parent_group": "Sundry Debtors",
        "source": "manual",
    }


class _FakeApi:
    def __init__(self, ops, gate_payload):
        self.ops = ops
        self.gate_payload = gate_payload
        self.acked = []
        self.failed = []

    def send_heartbeat(self):
        return {"external_company_id": "comp-guid-1", "external_company_name": "Test Co"}

    def claim_outbound_operations(self, limit=5, lease_seconds=120, external_company_id=None):
        return {"operations": self.ops, "claimed_count": len(self.ops)}

    def begin_outbound_export(self, operation_id, claim_token, lease_seconds=120, external_company_id=None):
        return {
            "allowed": True,
            "operation_id": operation_id,
            "operation_type": "create_customer_ledger",
            "requires_tally_lookup": self.ops[0].get("requires_tally_lookup", False),
            "payload_snapshot": self.gate_payload,
        }

    def ack_outbound_operation(self, **kwargs):
        self.acked.append(kwargs)
        return {"status": "succeeded"}

    def fail_outbound_operation(self, **kwargs):
        self.failed.append(kwargs)
        return {"status": "retryable_failed"}


class _FakeTally:
    protocol = "xml"

    def __init__(self, existing_by_name=None, marker_matches=None, import_res=None):
        self.existing_by_name = existing_by_name or []
        self.marker_matches = marker_matches or []
        self.import_res = import_res or {"created": 1, "errors": 0, "exceptions": 0, "line_error": None}
        self.imported_xmls = []

    def request_xml(self, xml_body, operation=""):
        if "RecoverFlowSingleLedger" in xml_body:
            if not self.existing_by_name:
                return ET.fromstring("<ENVELOPE><BODY><DATA><COLLECTION></COLLECTION></DATA></BODY></ENVELOPE>")
            return ET.fromstring(
                f"""<ENVELOPE><BODY><DATA><COLLECTION>
                <LEDGER NAME="{self.existing_by_name[0]}">
                  <PARENT>Sundry Debtors</PARENT>
                  <GUID>other-guid</GUID>
                  <CLOSINGBALANCE>0</CLOSINGBALANCE>
                </LEDGER></COLLECTION></DATA></BODY></ENVELOPE>"""
            )
        if "List of Companies" in xml_body or "ACTIVE_COMPANY" in xml_body or "Company" in xml_body:
            return ET.fromstring(
                """<ENVELOPE><BODY><DATA><COLLECTION>
                <COMPANY><NAME>Test Co</NAME><GUID>comp-guid-1</GUID></COMPANY>
                </COLLECTION></DATA></BODY></ENVELOPE>"""
            )
        return ET.fromstring("<ENVELOPE><BODY><DATA><COLLECTION></COLLECTION></DATA></BODY></ENVELOPE>")

    def import_customer_ledger(self, xml_payload):
        self.imported_xmls.append(xml_payload)
        return self.import_res

    def find_customer_ledger_by_marker(self, idempotency_key, company_name=""):
        return list(self.marker_matches)


class TestOutboundCustomerLedger(unittest.TestCase):
    def test_customer_xml_and_marker_formatting(self):
        snap = _sample_customer_snapshot()
        xml = build_customer_ledger_import_xml(snap, company_name="Test Co", expected_company_id="comp-guid-1")
        self.assertIn("<REPORTNAME>All Masters</REPORTNAME>", xml)
        self.assertIn('<LEDGER NAME="RF Outbound Customer 1" ACTION="Create">', xml)
        self.assertIn("<PARENT>Sundry Debtors</PARENT>", xml)
        self.assertIn("<LEDGERMOBILE>9876543210</LEDGERMOBILE>", xml)
        self.assertIn("<EMAIL>cust1@example.com</EMAIL>", xml)
        self.assertIn(format_customer_correlation_marker(snap["idempotency_key"]), xml)
        self.assertNotIn("PARTYGSTIN", xml)
        self.assertNotIn("ADDRESS", xml)

        with self.assertRaises(OutboundValidationError):
            format_customer_correlation_marker("bad]key")

    def test_marker_lookup_query_and_parse(self):
        snap = _sample_customer_snapshot()
        q = build_find_ledger_by_marker_xml(snap["idempotency_key"], company_name="Test Co")
        self.assertIn('$Narration Containing "[RF-CUST-KEY:rf-cust-11111111-2222-3333-4444-555555555555-aaaaaaaa]"', q)

        marker = format_customer_correlation_marker(snap["idempotency_key"])
        root = ET.fromstring(
            f"""<ENVELOPE><BODY><DATA><COLLECTION>
            <LEDGER NAME="RF Outbound Customer 1">
              <GUID>comp-guid-1-000000d5</GUID>
              <PARENT>Sundry Debtors</PARENT>
              <NARRATION>{marker}</NARRATION>
            </LEDGER>
            <LEDGER NAME="Unrelated">
              <GUID>comp-guid-1-000000d6</GUID>
              <PARENT>Sundry Debtors</PARENT>
              <NARRATION>other</NARRATION>
            </LEDGER>
            </COLLECTION></DATA></BODY></ENVELOPE>"""
        )
        matches = parse_ledger_marker_lookup_xml(root, snap["idempotency_key"])
        self.assertEqual(len(matches), 1)
        self.assertEqual(matches[0]["guid"], "comp-guid-1-000000d5")
        # Include phone and email on read-back so full verification passes
        matches[0]["phone"] = "9876543210"
        matches[0]["email"] = "cust1@example.com"
        ok, reasons = verify_customer_ledger(matches[0], snap, expected_company_id="comp-guid-1")
        self.assertTrue(ok, reasons)

    def test_verify_customer_ledger_phone_email_marker_and_parent_cases(self):
        snap = _sample_customer_snapshot()
        marker = format_customer_correlation_marker(snap["idempotency_key"])
        base = {
            "name": "RF Outbound Customer 1",
            "guid": "comp-guid-1-000000d5",
            "parent": "Sundry Debtors",
            "narration": marker,
            "phone": "+91 98765-43210",
            "email": "CUST1@example.com",
            "matched_by_correlation_marker": False,
        }
        snap_formatted = {**snap, "phone": "+919876543210"}

        # 1. Correct phone and email (normalized)
        ok, reasons = verify_customer_ledger(base, snap_formatted, expected_company_id="comp-guid-1")
        self.assertTrue(ok, reasons)

        # 2. Phone mismatch
        ok, reasons = verify_customer_ledger({**base, "phone": "9999999999"}, snap_formatted)
        self.assertFalse(ok)
        self.assertTrue(any(r.startswith("ledger_phone_mismatch") for r in reasons))

        # 3. Email mismatch
        ok, reasons = verify_customer_ledger({**base, "email": "wrong@example.com"}, snap_formatted)
        self.assertFalse(ok)
        self.assertTrue(any(r.startswith("ledger_email_mismatch") for r in reasons))

        # 4. Missing optional email (both absent -> OK; required email missing -> FAIL)
        snap_no_email = {**snap_formatted, "email": None}
        ok, reasons = verify_customer_ledger({**base, "email": None}, snap_no_email)
        self.assertTrue(ok, reasons)
        ok, reasons = verify_customer_ledger({**base, "email": ""}, snap_formatted)
        self.assertFalse(ok)
        self.assertIn("missing_ledger_email", reasons)

        # 5. Missing required phone
        ok, reasons = verify_customer_ledger({**base, "phone": ""}, snap_formatted)
        self.assertFalse(ok)
        self.assertIn("missing_ledger_phone", reasons)

        # 6. Missing or incorrect marker
        ok, reasons = verify_customer_ledger({**base, "narration": "wrong"}, snap_formatted)
        self.assertFalse(ok)
        self.assertIn("correlation_marker_mismatch", reasons)

        # 7. Incorrect parent group
        ok, reasons = verify_customer_ledger({**base, "parent": "Sundry Creditors"}, snap_formatted)
        self.assertFalse(ok)
        self.assertTrue(any(r.startswith("parent_group_mismatch") for r in reasons))

    def test_worker_creates_verifies_and_acks_customer(self):
        snap = _sample_customer_snapshot()
        marker = format_customer_correlation_marker(snap["idempotency_key"])
        tally = _FakeTally(
            marker_matches=[
                {
                    "name": "RF Outbound Customer 1",
                    "guid": "comp-guid-1-000000d5",
                    "parent": "Sundry Debtors",
                    "phone": "9876543210",
                    "email": "cust1@example.com",
                    "narration": marker,
                    "matched_by_correlation_marker": True,
                }
            ]
        )
        api = _FakeApi(
            ops=[
                {
                    "operation_id": "op-1",
                    "claim_token": "tok-1",
                    "operation_type": "create_customer_ledger",
                    "requires_tally_lookup": False,
                }
            ],
            gate_payload=snap,
        )
        cfg = AgentConfig(bound_company_id="comp-guid-1", bound_company_name="Test Co")
        worker = OutboundReceiptWorker(cfg, tally, api)
        res = worker.run_once(limit=1)
        self.assertEqual(res["succeeded"], 1)
        self.assertEqual(len(tally.imported_xmls), 1)
        self.assertEqual(api.acked[0]["tally_voucher_guid"], "comp-guid-1-000000d5")

    def test_worker_fails_closed_on_duplicate_marker_and_name_collision(self):
        snap = _sample_customer_snapshot()
        marker = format_customer_correlation_marker(snap["idempotency_key"])

        # Duplicate marker matches -> conflict
        tally_dup = _FakeTally(
            marker_matches=[
                {"name": "RF Outbound Customer 1", "guid": "g1", "parent": "Sundry Debtors", "narration": marker},
                {"name": "RF Outbound Customer 1", "guid": "g2", "parent": "Sundry Debtors", "narration": marker},
            ]
        )
        api_dup = _FakeApi(
            ops=[{"operation_id": "op-1", "claim_token": "tok-1", "operation_type": "create_customer_ledger", "requires_tally_lookup": True}],
            gate_payload=snap,
        )
        worker = OutboundReceiptWorker(AgentConfig(bound_company_id="comp-guid-1", bound_company_name="Test Co"), tally_dup, api_dup)
        res_dup = worker.run_once(limit=1)
        self.assertEqual(res_dup["conflicts"], 1)
        self.assertEqual(api_dup.failed[0]["error_code"], "duplicate_ledger_conflict")
        self.assertTrue(api_dup.failed[0]["permanent"])

        # Existing ledger with same name without marker -> name collision
        tally_col = _FakeTally(existing_by_name=["RF Outbound Customer 1"])
        api_col = _FakeApi(
            ops=[{"operation_id": "op-2", "claim_token": "tok-2", "operation_type": "create_customer_ledger", "requires_tally_lookup": False}],
            gate_payload=snap,
        )
        worker_col = OutboundReceiptWorker(AgentConfig(bound_company_id="comp-guid-1", bound_company_name="Test Co"), tally_col, api_col)
        res_col = worker_col.run_once(limit=1)
        self.assertEqual(res_col["conflicts"], 1)
        self.assertEqual(api_col.failed[0]["error_code"], "ledger_name_conflict")
        self.assertEqual(len(tally_col.imported_xmls), 0)

    def test_altered_import_never_acks_without_verified_marker_and_fields(self):
        snap = _sample_customer_snapshot()
        # CREATED=0, ALTERED=1, ERRORS=0, EXCEPTIONS=0 with NO marker match -> must NOT ack
        tally_unmarked = _FakeTally(
            marker_matches=[],
            import_res={"created": 0, "altered": 1, "errors": 0, "exceptions": 0, "line_error": None},
        )
        api_unmarked = _FakeApi(
            ops=[{"operation_id": "op-alt-1", "claim_token": "tok-alt-1", "operation_type": "create_customer_ledger", "requires_tally_lookup": False}],
            gate_payload=snap,
        )
        worker = OutboundReceiptWorker(AgentConfig(bound_company_id="comp-guid-1", bound_company_name="Test Co"), tally_unmarked, api_unmarked)
        res = worker.run_once(limit=1)
        self.assertEqual(res["succeeded"], 0)
        self.assertEqual(res["ambiguous"], 1)
        self.assertEqual(len(api_unmarked.acked), 0)
        self.assertEqual(api_unmarked.failed[0]["error_code"], "ledger_not_found_after_import")


if __name__ == "__main__":
    unittest.main()
