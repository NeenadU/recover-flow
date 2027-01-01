import unittest
import xml.etree.ElementTree as ET
from decimal import Decimal

from app.api_client import ApiClientError
from app.config import AgentConfig
from app.outbound_worker import OutboundReceiptWorker
from app.outbound_xml import (
    OutboundValidationError,
    build_find_sales_voucher_by_remote_id_xml,
    build_sales_voucher_import_xml,
    format_invoice_correlation_marker,
    parse_sales_voucher_lookup_xml,
    validate_invoice_snapshot,
    verify_sales_voucher,
)
from app.retry_manager import NonRetryableError
from app.tally_client import TallyConnectionError, TallyProtocolError


def _sample_invoice_snapshot(**overrides):
    base = {
        "idempotency_key": "rf-inv-11111111-2222-3333-4444-555555555555-aaaaaaaa",
        "invoice_id": "11111111-2222-3333-4444-555555555555",
        "business_id": "biz-1",
        "connection_id": "conn-1",
        "external_company_id": "comp-guid-1",
        "invoice_number": "INV-2027-001",
        "invoice_date": "2027-01-01",
        "due_date": "2027-01-31",
        "due_date_status": "actual",
        "subtotal": 500,
        "discount": 0,
        "tax_amount": 0,
        "total_amount": 500,
        "description": "Consulting retainer",
        "customer_id": "cust-1",
        "party_ledger_name": "Acme Traders & Co",
        "party_ledger_guid": "comp-guid-1-000000d1",
        "sales_ledger_name": "RF Test Sales",
        "sales_ledger_guid": "comp-guid-1-000000cf",
        "tally_bill_ref": "RF-INV-11111111-2222-3333-4444-555555555555",
        "source": "manual",
        "item_count": 1,
        "item_description": "Consulting retainer",
        "item_quantity": 1,
        "item_unit_price": 500,
    }
    base.update(overrides)
    return base


class _FakeApi:
    def __init__(self, ops=None, gate_payload=None, ack_error=None):
        self.ops = ops or []
        self.gate_payload = gate_payload
        self.ack_error = ack_error
        self.acked = []
        self.failed = []

    def send_heartbeat(self):
        return {"external_company_id": "comp-guid-1", "external_company_name": "Test Co"}

    def claim_outbound_operations(self, limit=5, lease_seconds=120, external_company_id=None):
        return {"operations": list(self.ops), "claimed_count": len(self.ops)}

    def begin_outbound_export(self, operation_id, claim_token, lease_seconds=120, external_company_id=None):
        return {
            "allowed": True,
            "operation_id": operation_id,
            "operation_type": "create_sales_voucher",
            "status": "verifying",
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
        if self.ack_error is not None:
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


class _FakeTally:
    protocol = "xml"

    def __init__(
        self,
        matches_sequence=None,
        import_res=None,
        import_error=None,
        lookup_error=None,
    ):
        self.matches_sequence = list(matches_sequence or [[]])
        self.import_res = import_res or {"created": 1, "altered": 0, "errors": 0, "exceptions": 0, "line_error": None}
        self.import_error = import_error
        self.lookup_error = lookup_error
        self.imported_xmls = []

    def request_xml(self, xml_body, operation="request"):
        if "List of Companies" in xml_body or "Company" in xml_body:
            return ET.fromstring(
                """<ENVELOPE><BODY><DATA><COLLECTION>
                <COMPANY><NAME>Test Co</NAME><GUID>comp-guid-1</GUID></COMPANY>
                </COLLECTION></DATA></BODY></ENVELOPE>"""
            )
        return ET.fromstring("<ENVELOPE><BODY><DATA><COLLECTION></COLLECTION></DATA></BODY></ENVELOPE>")

    def find_sales_voucher_by_remote_id(self, remote_id, company_name=""):
        if self.lookup_error is not None:
            raise self.lookup_error
        if len(self.matches_sequence) > 1:
            return self.matches_sequence.pop(0)
        return list(self.matches_sequence[0])

    def import_sales_voucher(self, xml_payload):
        self.imported_xmls.append(xml_payload)
        if self.import_error is not None:
            raise self.import_error
        return dict(self.import_res)


def _verified_sales_voucher(snap, **overrides):
    marker = format_invoice_correlation_marker(snap["idempotency_key"])
    base = {
        "guid": "comp-guid-1-000000aa",
        "master_id": "170",
        "voucher_number": "42",
        "voucher_type": "Sales",
        "remote_id": snap["idempotency_key"],
        "date": "20270101",
        "party_ledger_name": snap["party_ledger_name"],
        "sales_ledger_name": snap["sales_ledger_name"],
        "sales_ledger_count": 1,
        "amount": Decimal("500.00"),
        "bill_allocations": [
            {
                "tally_bill_ref": snap["tally_bill_ref"],
                "bill_type": "New Ref",
                "amount": Decimal("500.00"),
            }
        ],
        "is_cancelled": False,
        "narration": f"{marker} | RecoverFlow Invoice {snap['invoice_number']}",
        "matched_by_correlation_marker": True,
    }
    base.update(overrides)
    return base


class TestOutboundSalesVoucher(unittest.TestCase):
    def test_valid_sales_voucher_xml_and_balanced_entries(self):
        snap = _sample_invoice_snapshot()
        xml = build_sales_voucher_import_xml(snap, company_name="Test Co", expected_company_id="comp-guid-1")
        root = ET.fromstring(xml)
        vch = root.find(".//VOUCHER")
        self.assertIsNotNone(vch)
        self.assertEqual(vch.get("VCHTYPE"), "Sales")
        self.assertEqual(vch.get("OBJVIEW"), "Accounting Voucher View")
        self.assertEqual(vch.get("REMOTEID"), snap["idempotency_key"])
        self.assertIsNone(vch.find("VOUCHERNUMBER"))  # Tally assigns voucher number
        self.assertEqual(vch.findtext("DATE"), "20270101")
        self.assertEqual(vch.findtext("PARTYLEDGERNAME"), "Acme Traders & Co")
        self.assertIn(format_invoice_correlation_marker(snap["idempotency_key"]), vch.findtext("NARRATION"))

        entries = vch.findall("ALLLEDGERENTRIES.LIST")
        self.assertEqual(len(entries), 2)
        self.assertEqual(entries[0].findtext("LEDGERNAME"), "Acme Traders & Co")
        self.assertEqual(entries[0].findtext("ISDEEMEDPOSITIVE"), "Yes")
        self.assertEqual(entries[0].findtext("AMOUNT"), "-500.00")
        self.assertEqual(entries[0].findtext("BILLALLOCATIONS.LIST/NAME"), snap["tally_bill_ref"])
        self.assertEqual(entries[0].findtext("BILLALLOCATIONS.LIST/BILLTYPE"), "New Ref")
        self.assertEqual(entries[0].findtext("BILLALLOCATIONS.LIST/BILLCREDITPERIOD"), "31-Jan-2027")
        self.assertEqual(entries[0].findtext("BILLALLOCATIONS.LIST/AMOUNT"), "-500.00")

        self.assertEqual(entries[1].findtext("LEDGERNAME"), "RF Test Sales")
        self.assertEqual(entries[1].findtext("ISDEEMEDPOSITIVE"), "No")
        self.assertEqual(entries[1].findtext("AMOUNT"), "500.00")

    def test_invalid_or_unsupported_invoice_snapshots_rejected(self):
        invalid_cases = [
            {"source": "csv"},
            {"source": "tally"},
            {"tax_amount": 18, "total_amount": 518},
            {"discount": 10, "total_amount": 490},
            {"subtotal": 0, "total_amount": 0},
            {"subtotal": 400, "total_amount": 500},
            {"item_count": 2},
            {"party_ledger_guid": ""},
            {"sales_ledger_name": ""},
            {"tally_bill_ref": ""},
            {"external_company_id": "other-comp"},
        ]
        for patch in invalid_cases:
            with self.subTest(patch=patch):
                with self.assertRaises(OutboundValidationError):
                    validate_invoice_snapshot(_sample_invoice_snapshot(**patch), expected_company_id="comp-guid-1")

    def test_readback_verification_rejects_mismatches_and_missing_identity(self):
        snap = _sample_invoice_snapshot()
        marker = format_invoice_correlation_marker(snap["idempotency_key"])

        q = build_find_sales_voucher_by_remote_id_xml(snap["idempotency_key"], company_name="Test Co")
        self.assertIn(marker, q)

        # Parse realistic Tally XML (ignoring CMPINFO, extracting Voucher from DATA/COLLECTION)
        lookup_xml = ET.fromstring(
            f"""<ENVELOPE><BODY><DESC><CMPINFO><VOUCHER>1</VOUCHER></CMPINFO></DESC><DATA><COLLECTION>
            <VOUCHER VCHTYPE="Sales">
              <GUID>comp-guid-1-000000aa</GUID>
              <MASTERID>170</MASTERID>
              <VOUCHERNUMBER>42</VOUCHERNUMBER>
              <VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
              <DATE>20270101</DATE>
              <PARTYLEDGERNAME>Acme Traders &amp; Co</PARTYLEDGERNAME>
              <NARRATION>{marker} | RecoverFlow Invoice INV-2027-001</NARRATION>
              <ALLLEDGERENTRIES.LIST>
                <LEDGERNAME>Acme Traders &amp; Co</LEDGERNAME>
                <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>
                <AMOUNT>-500.00</AMOUNT>
                <BILLALLOCATIONS.LIST>
                  <NAME>{snap['tally_bill_ref']}</NAME>
                  <BILLTYPE>New Ref</BILLTYPE>
                  <AMOUNT>-500.00</AMOUNT>
                </BILLALLOCATIONS.LIST>
              </ALLLEDGERENTRIES.LIST>
              <ALLLEDGERENTRIES.LIST>
                <LEDGERNAME>RF Test Sales</LEDGERNAME>
                <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
                <AMOUNT>500.00</AMOUNT>
              </ALLLEDGERENTRIES.LIST>
            </VOUCHER>
            </COLLECTION></DATA></BODY></ENVELOPE>"""
        )
        parsed = parse_sales_voucher_lookup_xml(lookup_xml, snap["idempotency_key"])
        self.assertEqual(len(parsed), 1)
        ok, reasons = verify_sales_voucher(parsed[0], snap, expected_company_id="comp-guid-1")
        self.assertTrue(ok, reasons)

        # Reject wrong party, wrong sales ledger, wrong amount, wrong bill ref/type, missing voucher_number, missing marker
        bad_cases = [
            {"party_ledger_name": "Wrong Party"},
            {"sales_ledger_name": "Wrong Sales"},
            {"amount": Decimal("499.00")},
            {"bill_allocations": [{"tally_bill_ref": "WRONG-REF", "bill_type": "New Ref", "amount": Decimal("500.00")}]},
            {"bill_allocations": [{"tally_bill_ref": snap["tally_bill_ref"], "bill_type": "Agst Ref", "amount": Decimal("500.00")}]},
            {"voucher_number": None},
            {"guid": ""},
            {"matched_by_correlation_marker": False, "narration": "no marker"},
            {"is_cancelled": True},
        ]
        for bad in bad_cases:
            with self.subTest(bad=bad):
                ok_bad, reasons_bad = verify_sales_voucher(_verified_sales_voucher(snap, **bad), snap, expected_company_id="comp-guid-1")
                self.assertFalse(ok_bad)
                self.assertTrue(len(reasons_bad) >= 1)

    def test_worker_creates_verifies_and_acks_with_evidence(self):
        snap = _sample_invoice_snapshot()
        vch = _verified_sales_voucher(snap)
        tally = _FakeTally(matches_sequence=[[], [vch]])
        api = _FakeApi(
            ops=[{"operation_id": "op-inv-1", "claim_token": "tok-inv-1", "operation_type": "create_sales_voucher", "requires_tally_lookup": False}],
            gate_payload=snap,
        )
        worker = OutboundReceiptWorker(AgentConfig(bound_company_id="comp-guid-1", bound_company_name="Test Co"), tally, api)
        res = worker.run_once(limit=1)
        self.assertEqual(res["succeeded"], 1)
        self.assertEqual(len(tally.imported_xmls), 1)
        self.assertEqual(api.acked[0]["tally_voucher_guid"], "comp-guid-1-000000aa")
        self.assertEqual(api.acked[0]["tally_voucher_number"], "42")
        self.assertTrue(api.acked[0]["created_in_tally"])
        self.assertEqual(api.acked[0]["verification_evidence"]["sales_ledger_name"], "RF Test Sales")
        self.assertEqual(api.acked[0]["verification_evidence"]["bill_allocations"][0]["tally_bill_ref"], snap["tally_bill_ref"])

    def test_worker_recovers_existing_voucher_without_duplicate_import(self):
        snap = _sample_invoice_snapshot()
        vch = _verified_sales_voucher(snap)
        tally = _FakeTally(matches_sequence=[[vch]])
        api = _FakeApi(
            ops=[{"operation_id": "op-inv-rec", "claim_token": "tok-inv-rec", "operation_type": "create_sales_voucher", "requires_tally_lookup": True}],
            gate_payload=snap,
        )
        worker = OutboundReceiptWorker(AgentConfig(bound_company_id="comp-guid-1", bound_company_name="Test Co"), tally, api)
        res = worker.run_once(limit=1)
        self.assertEqual(res["succeeded"], 1)
        self.assertEqual(len(tally.imported_xmls), 0)
        self.assertFalse(api.acked[0]["created_in_tally"])

    def test_worker_fails_closed_on_ambiguous_duplicates_timeout_and_rejected_ack(self):
        snap = _sample_invoice_snapshot()

        # Duplicate marker matches -> conflict, no import
        tally_dup = _FakeTally(matches_sequence=[[_verified_sales_voucher(snap, guid="g1"), _verified_sales_voucher(snap, guid="g2")]])
        api_dup = _FakeApi(
            ops=[{"operation_id": "op-dup", "claim_token": "tok-dup", "operation_type": "create_sales_voucher", "requires_tally_lookup": False}],
            gate_payload=snap,
        )
        res_dup = OutboundReceiptWorker(AgentConfig(bound_company_id="comp-guid-1", bound_company_name="Test Co"), tally_dup, api_dup).run_once(limit=1)
        self.assertEqual(res_dup["conflicts"], 1)
        self.assertEqual(api_dup.failed[0]["error_code"], "duplicate_voucher_conflict")
        self.assertEqual(len(tally_dup.imported_xmls), 0)

        # Unresolved pre-lookup failure -> ambiguous_timeout, no import
        tally_lerr = _FakeTally(lookup_error=TallyConnectionError("timed out"))
        api_lerr = _FakeApi(
            ops=[{"operation_id": "op-lerr", "claim_token": "tok-lerr", "operation_type": "create_sales_voucher", "requires_tally_lookup": False}],
            gate_payload=snap,
        )
        res_lerr = OutboundReceiptWorker(AgentConfig(bound_company_id="comp-guid-1", bound_company_name="Test Co"), tally_lerr, api_lerr).run_once(limit=1)
        self.assertEqual(res_lerr["ambiguous"], 1)
        self.assertEqual(api_lerr.failed[0]["error_code"], "ambiguous_timeout")
        self.assertEqual(len(tally_lerr.imported_xmls), 0)

        # CREATED=1 but read-back missing -> ambiguous, never acked
        tally_missing = _FakeTally(matches_sequence=[[], []])
        api_missing = _FakeApi(
            ops=[{"operation_id": "op-miss", "claim_token": "tok-miss", "operation_type": "create_sales_voucher", "requires_tally_lookup": False}],
            gate_payload=snap,
        )
        res_missing = OutboundReceiptWorker(AgentConfig(bound_company_id="comp-guid-1", bound_company_name="Test Co"), tally_missing, api_missing).run_once(limit=1)
        self.assertEqual(res_missing["ambiguous"], 1)
        self.assertEqual(api_missing.failed[0]["error_code"], "voucher_not_found_after_import")
        self.assertEqual(len(api_missing.acked), 0)

        # Timeout during import -> ambiguous_timeout
        tally_to = _FakeTally(matches_sequence=[[]], import_error=TallyConnectionError("socket timeout"))
        api_to = _FakeApi(
            ops=[{"operation_id": "op-to", "claim_token": "tok-to", "operation_type": "create_sales_voucher", "requires_tally_lookup": False}],
            gate_payload=snap,
        )
        res_to = OutboundReceiptWorker(AgentConfig(bound_company_id="comp-guid-1", bound_company_name="Test Co"), tally_to, api_to).run_once(limit=1)
        self.assertEqual(res_to["ambiguous"], 1)
        self.assertEqual(api_to.failed[0]["error_code"], "ambiguous_timeout")

        # Stale/rejected ack -> failed (ack_rejected)
        tally_ackerr = _FakeTally(matches_sequence=[[_verified_sales_voucher(snap)]])
        api_ackerr = _FakeApi(
            ops=[{"operation_id": "op-ackerr", "claim_token": "tok-ackerr", "operation_type": "create_sales_voucher", "requires_tally_lookup": True}],
            gate_payload=snap,
            ack_error=NonRetryableError("Stale claim token"),
        )
        res_ackerr = OutboundReceiptWorker(AgentConfig(bound_company_id="comp-guid-1", bound_company_name="Test Co"), tally_ackerr, api_ackerr).run_once(limit=1)
        self.assertEqual(res_ackerr["failed"], 1)
        self.assertEqual(api_ackerr.failed[0]["error_code"], "ack_rejected")

    def test_inbound_correlation_key_extraction_and_deferred_checkpoint_withholding(self):
        from app.data_transformer import TallyDataTransformer
        from app.sync_engine import SyncEngine
        from app.retry_manager import RetryManager

        raw_with_key = {
            "guid": "vch-guid-deferred-1",
            "voucher_number": "42",
            "date": "20270101",
            "party_name": "Acme Traders & Co",
            "amount": -500.0,
            "tax_amount": 0.0,
            "alter_id": 1,
            "is_cancelled": False,
            "narration": "[RF-INV-KEY:rf-inv-key-999] | RecoverFlow Invoice INV-1",
            "bill_allocations": [
                {"name": "RF-INV-11111111-1111-4111-8111-111111111111", "bill_type": "New Ref", "amount": -500.0}
            ],
        }
        raw_without_key = dict(raw_with_key)
        raw_without_key["narration"] = "[RF-INV-KEY:rf-inv-key-999] | RecoverFlow Invoice INV-1"
        transformed = TallyDataTransformer.transform_sales_voucher(raw_with_key)
        self.assertIsNotNone(transformed)
        self.assertEqual(transformed["outbound_correlation_key"], "rf-inv-key-999")
        self.assertEqual(
            transformed["tally_bill_ref"],
            "RF-INV-11111111-1111-4111-8111-111111111111",
        )

        # Verify source_hash excludes outbound_correlation_key (matches description-only hash)
        from app.data_transformer import compute_source_hash
        base_payload = {k: v for k, v in transformed.items() if k not in ("source_hash", "external_version", "tally_bill_ref", "outbound_correlation_key")}
        self.assertEqual(transformed["source_hash"], compute_source_hash(base_payload))

        # Verify SyncEngine._push_entity withholds local checkpoint when deferred > 0
        class _FakePushApi:
            def __init__(self):
                self.calls = []

            def push_batch(self, **kwargs):
                self.calls.append(kwargs)
                return {"ok": True, "processed": 1, "created": 0, "updated": 0, "failed": 0, "deferred": 1}

        class _FakeCheckpoints:
            def __init__(self):
                self.set_calls = []
                self.enqueued = []

            def set_checkpoint(self, company_id, entity_type, val):
                self.set_calls.append((company_id, entity_type, val))

            def enqueue_failed_batch(self, *args):
                self.enqueued.append(args)

        import logging
        ckpts = _FakeCheckpoints()
        push_api = _FakePushApi()
        engine = SyncEngine(
            config=AgentConfig(bound_company_id="comp-guid-1", bound_company_name="Test Co"),
            tally_client=None,  # type: ignore[arg-type]
            api_client=push_api,  # type: ignore[arg-type]
            checkpoint_manager=ckpts,  # type: ignore[arg-type]
            logger=logging.getLogger("test_outbound_invoice"),
        )
        totals = engine._push_with_retry_and_recovery("sync-1", "comp-guid-1", "sales_vouchers", [transformed], "2027-01-02")
        self.assertEqual(totals["deferred"], 1)
        self.assertEqual(totals["failed"], 0)
        self.assertEqual(len(ckpts.set_calls), 0)
        self.assertEqual(len(ckpts.enqueued), 0)


if __name__ == "__main__":
    unittest.main()
