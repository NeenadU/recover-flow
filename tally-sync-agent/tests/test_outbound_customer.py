import sys
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import AgentConfig
from app.data_extractor import TallyDataExtractor
from app.outbound_worker import OutboundReceiptWorker
from app.tally_client import TallyConnectionError, TallyProtocolError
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

    def __init__(
        self,
        existing_by_name=None,
        marker_matches=None,
        import_res=None,
        lookup_error=None,
        raw_single_ledger_xml=None,
    ):
        # existing_by_name may be list[str] (default Sundry Debtors) or list[tuple[name, parent]]
        self.existing_by_name = existing_by_name or []
        self.marker_matches = marker_matches or []
        self.import_res = import_res or {"created": 1, "errors": 0, "exceptions": 0, "line_error": None}
        self.lookup_error = lookup_error
        self.raw_single_ledger_xml = raw_single_ledger_xml
        self.imported_xmls = []

    def request_xml(self, xml_body, operation=""):
        if "RecoverFlowSingleLedger" in xml_body:
            if self.lookup_error is not None:
                raise self.lookup_error
            if self.raw_single_ledger_xml is not None:
                return ET.fromstring(self.raw_single_ledger_xml)
            if not self.existing_by_name:
                return ET.fromstring("<ENVELOPE><BODY><DATA><COLLECTION></COLLECTION></DATA></BODY></ENVELOPE>")
            ledger_nodes = []
            for idx, entry in enumerate(self.existing_by_name, start=1):
                if isinstance(entry, tuple):
                    lname, lparent = entry
                else:
                    lname, lparent = entry, "Sundry Debtors"
                ledger_nodes.append(
                    f"""<LEDGER NAME="{lname}">
                  <PARENT>{lparent}</PARENT>
                  <GUID>other-guid-{idx}</GUID>
                  <CLOSINGBALANCE>0</CLOSINGBALANCE>
                </LEDGER>"""
                )
            return ET.fromstring(
                f"<ENVELOPE><BODY><DATA><COLLECTION>{''.join(ledger_nodes)}</COLLECTION></DATA></BODY></ENVELOPE>"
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

    def test_non_customer_group_collisions_block_import(self):
        snap = _sample_customer_snapshot()
        for parent_group in ("Sundry Creditors", "Bank Accounts", "Indirect Expenses"):
            with self.subTest(parent_group=parent_group):
                tally = _FakeTally(existing_by_name=[("RF Outbound Customer 1", parent_group)])
                api = _FakeApi(
                    ops=[{"operation_id": "op-nc", "claim_token": "tok-nc", "operation_type": "create_customer_ledger", "requires_tally_lookup": False}],
                    gate_payload=snap,
                )
                worker = OutboundReceiptWorker(AgentConfig(bound_company_id="comp-guid-1", bound_company_name="Test Co"), tally, api)
                res = worker.run_once(limit=1)
                self.assertEqual(res["conflicts"], 1)
                self.assertEqual(api.failed[0]["error_code"], "ledger_name_conflict")
                self.assertTrue(api.failed[0]["permanent"])
                self.assertEqual(len(tally.imported_xmls), 0)

    def test_different_name_ledger_does_not_cause_false_collision(self):
        snap = _sample_customer_snapshot()
        marker = format_customer_correlation_marker(snap["idempotency_key"])
        tally = _FakeTally(
            existing_by_name=[("Different Customer Name", "Sundry Creditors")],
            marker_matches=[
                {
                    "name": "RF Outbound Customer 1",
                    "guid": "comp-guid-1-000000d9",
                    "parent": "Sundry Debtors",
                    "phone": "9876543210",
                    "email": "cust1@example.com",
                    "narration": marker,
                    "matched_by_correlation_marker": True,
                }
            ],
        )
        api = _FakeApi(
            ops=[{"operation_id": "op-diff", "claim_token": "tok-diff", "operation_type": "create_customer_ledger", "requires_tally_lookup": False}],
            gate_payload=snap,
        )
        worker = OutboundReceiptWorker(AgentConfig(bound_company_id="comp-guid-1", bound_company_name="Test Co"), tally, api)
        res = worker.run_once(limit=1)
        self.assertEqual(res["succeeded"], 1)
        self.assertEqual(len(tally.imported_xmls), 1)

    def test_lookup_comm_failure_and_malformed_response_never_import(self):
        snap = _sample_customer_snapshot()

        # Communication failure -> ambiguous_timeout, no import
        tally_conn = _FakeTally(lookup_error=TallyConnectionError("connection refused"))
        api_conn = _FakeApi(
            ops=[{"operation_id": "op-err", "claim_token": "tok-err", "operation_type": "create_customer_ledger", "requires_tally_lookup": False}],
            gate_payload=snap,
        )
        worker_conn = OutboundReceiptWorker(AgentConfig(bound_company_id="comp-guid-1", bound_company_name="Test Co"), tally_conn, api_conn)
        res_conn = worker_conn.run_once(limit=1)
        self.assertEqual(res_conn["ambiguous"], 1)
        self.assertEqual(api_conn.failed[0]["error_code"], "ambiguous_timeout")
        self.assertFalse(api_conn.failed[0]["permanent"])
        self.assertEqual(len(tally_conn.imported_xmls), 0)

        # Malformed lookup response (missing COLLECTION) -> tally_lookup_error, no import
        tally_bad = _FakeTally(raw_single_ledger_xml="<ENVELOPE><BODY></BODY></ENVELOPE>")
        api_bad = _FakeApi(
            ops=[{"operation_id": "op-bad", "claim_token": "tok-bad", "operation_type": "create_customer_ledger", "requires_tally_lookup": False}],
            gate_payload=snap,
        )
        worker_bad = OutboundReceiptWorker(AgentConfig(bound_company_id="comp-guid-1", bound_company_name="Test Co"), tally_bad, api_bad)
        res_bad = worker_bad.run_once(limit=1)
        self.assertEqual(res_bad["ambiguous"], 1)
        self.assertEqual(api_bad.failed[0]["error_code"], "tally_lookup_error")
        self.assertFalse(api_bad.failed[0]["permanent"])
        self.assertEqual(len(tally_bad.imported_xmls), 0)

        # Protocol error during lookup -> tally_lookup_error, no import
        tally_proto = _FakeTally(lookup_error=TallyProtocolError("malformed XML"))
        api_proto = _FakeApi(
            ops=[{"operation_id": "op-proto", "claim_token": "tok-proto", "operation_type": "create_customer_ledger", "requires_tally_lookup": False}],
            gate_payload=snap,
        )
        worker_proto = OutboundReceiptWorker(AgentConfig(bound_company_id="comp-guid-1", bound_company_name="Test Co"), tally_proto, api_proto)
        res_proto = worker_proto.run_once(limit=1)
        self.assertEqual(res_proto["ambiguous"], 1)
        self.assertEqual(api_proto.failed[0]["error_code"], "tally_lookup_error")
        self.assertEqual(len(tally_proto.imported_xmls), 0)

    def test_idempotent_recovery_with_requires_lookup_true(self):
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
            ops=[{"operation_id": "op-rec", "claim_token": "tok-rec", "operation_type": "create_customer_ledger", "requires_tally_lookup": True}],
            gate_payload=snap,
        )
        worker = OutboundReceiptWorker(AgentConfig(bound_company_id="comp-guid-1", bound_company_name="Test Co"), tally, api)
        res = worker.run_once(limit=1)
        self.assertEqual(res["succeeded"], 1)
        self.assertEqual(len(tally.imported_xmls), 0)
        self.assertEqual(api.acked[0]["created_in_tally"], False)
        self.assertEqual(api.acked[0]["tally_voucher_guid"], "comp-guid-1-000000d5")

    def test_default_fetch_ledger_by_name_preserves_inbound_customer_group_filter(self):
        tally = _FakeTally(existing_by_name=[("RF Outbound Customer 1", "Sundry Creditors")])
        extractor = TallyDataExtractor(tally)
        self.assertEqual(extractor.fetch_ledger_by_name("RF Outbound Customer 1"), [])
        all_groups = extractor.fetch_ledger_by_name("RF Outbound Customer 1", filter_customer_group=False)
        self.assertEqual(len(all_groups), 1)
        self.assertEqual(all_groups[0]["parent"], "Sundry Creditors")

    def test_unfiltered_xml_lookup_fails_closed_on_missing_ledger_name_and_has_no_group_filter(self):
        captured_xml_requests = []
        raw_missing_name_xml = (
            "<ENVELOPE><BODY><DATA><COLLECTION>"
            "<LEDGER><PARENT>Sundry Creditors</PARENT></LEDGER>"
            "</COLLECTION></DATA></BODY></ENVELOPE>"
        )
        tally = _FakeTally(raw_single_ledger_xml=raw_missing_name_xml)
        orig_request_xml = tally.request_xml

        def _capturing_request_xml(xml_str: str, operation: str = "request"):
            captured_xml_requests.append(xml_str)
            return orig_request_xml(xml_str, operation=operation)

        tally.request_xml = _capturing_request_xml
        extractor = TallyDataExtractor(tally)

        # Inbound default (filter_customer_group=True) preserves existing behavior.
        self.assertEqual(extractor.fetch_ledger_by_name("RF Outbound Customer 1", company_name="Test Co"), [])

        # Outbound collision lookup (filter_customer_group=False) fails closed.
        with self.assertRaises(TallyProtocolError):
            extractor.fetch_ledger_by_name(
                "RF Outbound Customer 1",
                company_name="Test Co",
                filter_customer_group=False,
            )

        self.assertTrue(captured_xml_requests)
        for req_xml in captured_xml_requests:
            self.assertIn("RecoverFlowSingleLedgerFilter", req_xml)
            self.assertIn('$Name = "RF Outbound Customer 1"', req_xml)
            self.assertNotIn("Sundry Debtors", req_xml)
            self.assertNotIn("$Parent", req_xml)

        # Worker fails closed with tally_lookup_error and never imports.
        snap = _sample_customer_snapshot()
        api = _FakeApi(
            ops=[{"operation_id": "op-xml-noname", "claim_token": "tok-xml-noname", "operation_type": "create_customer_ledger", "requires_tally_lookup": False}],
            gate_payload=snap,
        )
        worker = OutboundReceiptWorker(AgentConfig(bound_company_id="comp-guid-1", bound_company_name="Test Co"), tally, api)
        res = worker.run_once(limit=1)
        self.assertEqual(res["ambiguous"], 1)
        self.assertEqual(api.failed[0]["error_code"], "tally_lookup_error")
        self.assertFalse(api.failed[0]["permanent"])
        self.assertEqual(len(tally.imported_xmls), 0)

    def test_unfiltered_json_lookup_fails_closed_on_malformed_entries(self):
        class _FakeJsonTally:
            protocol = "json"

            def __init__(self, payload):
                self.payload = payload
                self.requests = []

            def request_json(self, req):
                self.requests.append(req)
                return self.payload

        # Valid non-customer entry: inbound skips it, outbound returns it, request has no group filter.
        client_ok = _FakeJsonTally({"ledgers": [{"name": "RF Outbound Customer 1", "parent": "Sundry Creditors"}]})
        ext_ok = TallyDataExtractor(client_ok)
        self.assertEqual(ext_ok.fetch_ledger_by_name("RF Outbound Customer 1", company_name="Test Co"), [])
        found = ext_ok.fetch_ledger_by_name("RF Outbound Customer 1", company_name="Test Co", filter_customer_group=False)
        self.assertEqual(len(found), 1)
        self.assertEqual(found[0]["parent"], "Sundry Creditors")
        self.assertEqual(
            client_ok.requests[-1],
            {"request": "LedgerByName", "ledger_name": "RF Outbound Customer 1", "company": "Test Co"},
        )

        # Malformed individual entries fail closed on outbound lookup.
        for bad_payload in (
            {"ledgers": [None]},
            {"ledgers": [{"parent": "Sundry Creditors"}]},
            {"ledgers": [{"name": "   ", "parent": "Sundry Debtors"}]},
            {"ledgers": [{"name": 123, "parent": "Sundry Debtors"}]},
        ):
            with self.subTest(bad_payload=bad_payload):
                ext_bad = TallyDataExtractor(_FakeJsonTally(bad_payload))
                with self.assertRaises(TallyProtocolError):
                    ext_bad.fetch_ledger_by_name(
                        "RF Outbound Customer 1",
                        company_name="Test Co",
                        filter_customer_group=False,
                    )

        # Inbound default preserves existing skip behavior on missing/blank name dicts.
        ext_inbound = TallyDataExtractor(_FakeJsonTally({"ledgers": [{"parent": "Sundry Debtors"}, {"name": "   ", "parent": "Sundry Debtors"}]}))
        self.assertEqual(ext_inbound.fetch_ledger_by_name("RF Outbound Customer 1", company_name="Test Co"), [])

    def test_cmpinfo_metadata_ignored_and_collection_validation_enforced(self):
        cmpinfo_block = "<DESC><CMPINFO><COMPANY>1</COMPANY><LEDGER>27</LEDGER><VOUCHER>9</VOUCHER></CMPINFO></DESC>"

        # 1. CMPINFO metadata + empty DATA/COLLECTION -> zero matches
        xml_empty = f"<ENVELOPE><HEADER><VERSION>1</VERSION><STATUS>1</STATUS></HEADER><BODY>{cmpinfo_block}<DATA><COLLECTION ISMSTDEPTYPE=\"Yes\" MSTDEPTYPE=\"8\">   </COLLECTION></DATA></BODY></ENVELOPE>"
        ext_empty = TallyDataExtractor(_FakeTally(raw_single_ledger_xml=xml_empty))
        self.assertEqual(
            ext_empty.fetch_ledger_by_name("RF Outbound Cust Test 001", company_name="Test Co", filter_customer_group=False),
            [],
        )

        # 2. CMPINFO metadata + valid customer ledger -> returns actual ledger only
        xml_cust = (
            f"<ENVELOPE><BODY>{cmpinfo_block}<DATA><COLLECTION>"
            "<LEDGER NAME=\"RF Outbound Cust Test 001\"><PARENT>Sundry Debtors</PARENT><GUID>g-cust-1</GUID></LEDGER>"
            "</COLLECTION></DATA></BODY></ENVELOPE>"
        )
        ext_cust = TallyDataExtractor(_FakeTally(raw_single_ledger_xml=xml_cust))
        cust_rows = ext_cust.fetch_ledger_by_name("RF Outbound Cust Test 001", company_name="Test Co", filter_customer_group=False)
        self.assertEqual(len(cust_rows), 1)
        self.assertEqual(cust_rows[0]["guid"], "g-cust-1")

        # 3 & 6. CMPINFO metadata + non-customer ledger -> inbound skips it, outbound blocks import
        xml_non_cust = (
            f"<ENVELOPE><BODY>{cmpinfo_block}<DATA><COLLECTION>"
            "<LEDGER NAME=\"RF Outbound Customer 1\"><PARENT>Sundry Creditors</PARENT><GUID>g-cred-1</GUID></LEDGER>"
            "</COLLECTION></DATA></BODY></ENVELOPE>"
        )
        tally_non_cust = _FakeTally(raw_single_ledger_xml=xml_non_cust)
        ext_non_cust = TallyDataExtractor(tally_non_cust)
        self.assertEqual(ext_non_cust.fetch_ledger_by_name("RF Outbound Customer 1", company_name="Test Co"), [])

        snap = _sample_customer_snapshot()
        api_col = _FakeApi(
            ops=[{"operation_id": "op-cmp-col", "claim_token": "tok-cmp-col", "operation_type": "create_customer_ledger", "requires_tally_lookup": False}],
            gate_payload=snap,
        )
        worker_col = OutboundReceiptWorker(AgentConfig(bound_company_id="comp-guid-1", bound_company_name="Test Co"), tally_non_cust, api_col)
        res_col = worker_col.run_once(limit=1)
        self.assertEqual(res_col["conflicts"], 1)
        self.assertEqual(api_col.failed[0]["error_code"], "ledger_name_conflict")
        self.assertEqual(len(tally_non_cust.imported_xmls), 0)

        # 4. Nameless genuine ledger inside DATA/COLLECTION still raises TallyProtocolError and blocks import
        xml_nameless = (
            f"<ENVELOPE><BODY>{cmpinfo_block}<DATA><COLLECTION>"
            "<LEDGER><PARENT>Sundry Creditors</PARENT></LEDGER>"
            "</COLLECTION></DATA></BODY></ENVELOPE>"
        )
        tally_nameless = _FakeTally(raw_single_ledger_xml=xml_nameless)
        with self.assertRaises(TallyProtocolError):
            TallyDataExtractor(tally_nameless).fetch_ledger_by_name("RF Outbound Customer 1", company_name="Test Co", filter_customer_group=False)
        api_nameless = _FakeApi(
            ops=[{"operation_id": "op-cmp-nameless", "claim_token": "tok-cmp-nameless", "operation_type": "create_customer_ledger", "requires_tally_lookup": False}],
            gate_payload=snap,
        )
        res_nameless = OutboundReceiptWorker(AgentConfig(bound_company_id="comp-guid-1", bound_company_name="Test Co"), tally_nameless, api_nameless).run_once(limit=1)
        self.assertEqual(res_nameless["ambiguous"], 1)
        self.assertEqual(api_nameless.failed[0]["error_code"], "tally_lookup_error")
        self.assertEqual(len(tally_nameless.imported_xmls), 0)

        # 5 & 7. Missing or ambiguous DATA/COLLECTION fails closed and never imports
        for bad_xml in (
            f"<ENVELOPE><BODY>{cmpinfo_block}<DATA></DATA></BODY></ENVELOPE>",
            f"<ENVELOPE><BODY>{cmpinfo_block}<DATA><COLLECTION></COLLECTION><COLLECTION></COLLECTION></DATA></BODY></ENVELOPE>",
        ):
            tally_bad = _FakeTally(raw_single_ledger_xml=bad_xml)
            with self.assertRaises(TallyProtocolError):
                TallyDataExtractor(tally_bad).fetch_ledger_by_name("RF Outbound Customer 1", company_name="Test Co", filter_customer_group=False)
            api_bad = _FakeApi(
                ops=[{"operation_id": "op-cmp-bad", "claim_token": "tok-cmp-bad", "operation_type": "create_customer_ledger", "requires_tally_lookup": False}],
                gate_payload=snap,
            )
            res_bad = OutboundReceiptWorker(AgentConfig(bound_company_id="comp-guid-1", bound_company_name="Test Co"), tally_bad, api_bad).run_once(limit=1)
            self.assertEqual(res_bad["ambiguous"], 1)
            self.assertEqual(api_bad.failed[0]["error_code"], "tally_lookup_error")
            self.assertEqual(len(tally_bad.imported_xmls), 0)


if __name__ == "__main__":
    unittest.main()
