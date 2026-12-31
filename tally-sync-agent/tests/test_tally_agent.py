
import json
import logging
import os
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
import sys

# Ensure tally-sync-agent root is on sys.path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.api_client import ApiClientError, RecoverFlowApiClient
from app.checkpoint_manager import CheckpointManager
from app.company_detector import CompanyDetector, CompanyMismatchError
from app.config import AgentConfig, ConfigValidationError, CredentialStore, StoredCredentials
from app.data_extractor import TallyDataExtractor
from app.data_transformer import (
    TallyDataTransformer,
    normalize_tally_date,
    parse_tally_amount,
)
from app.logger import SecretRedactingFilter
from app.retry_manager import NonRetryableError, RetryManager
from app.sync_engine import SyncEngine
from app.tally_client import (
    TallyClient,
    TallyCompanyUnavailableError,
    TallyConnectionError,
    TallyProtocolError,
)


MOCK_COMPANIES_XML = """<ENVELOPE>
  <BODY>
    <DATA>
      <COLLECTION>
        <COMPANY NAME="UttarwarTraders">
          <NAME>UttarwarTraders</NAME>
          <GUID>comp-guid-001</GUID>
          <STARTINGFROM>20260401</STARTINGFROM>
          <BASECURRENCYNAME>INR</BASECURRENCYNAME>
          <GSTREGISTRATIONNUMBER>27AABCU1234F1Z5</GSTREGISTRATIONNUMBER>
        </COMPANY>
      </COLLECTION>
    </DATA>
  </BODY>
</ENVELOPE>"""

MOCK_LEDGERS_XML = """<ENVELOPE>
  <BODY>
    <DATA>
      <COLLECTION>
        <LEDGER NAME="Aditya">
          <NAME>Aditya</NAME>
          <PARENT>Sundry Debtors</PARENT>
          <GUID>ldg-001</GUID>
          <LEDGERMOBILE>9820123456</LEDGERMOBILE>
          <EMAIL>aditya@uttarwar.in</EMAIL>
          <PARTYGSTIN>27AABCA1111B1Z2</PARTYGSTIN>
          <OPENINGBALANCE>-15000.00</OPENINGBALANCE>
          <CLOSINGBALANCE>-45680.00</CLOSINGBALANCE>
          <ADDRESS.LIST><ADDRESS>Market Yard, Pune</ADDRESS></ADDRESS.LIST>
        </LEDGER>
        <LEDGER NAME="HDFC Bank">
          <NAME>HDFC Bank</NAME>
          <PARENT>Bank Accounts</PARENT>
          <GUID>ldg-bank-1</GUID>
          <CLOSINGBALANCE>500000.00</CLOSINGBALANCE>
        </LEDGER>
        <LEDGER NAME="Office Rent">
          <NAME>Office Rent</NAME>
          <PARENT>Indirect Expenses</PARENT>
          <GUID>ldg-exp-1</GUID>
          <CLOSINGBALANCE>-25000.00</CLOSINGBALANCE>
        </LEDGER>
      </COLLECTION>
    </DATA>
  </BODY>
</ENVELOPE>"""

MOCK_SALES_XML = """<ENVELOPE>
  <BODY>
    <DATA>
      <COLLECTION>
        <VOUCHER VCHTYPE="Sales">
          <GUID>vch-sales-1006</GUID>
          <ALTERID>101</ALTERID>
          <VOUCHERNUMBER>INV-1006</VOUCHERNUMBER>
          <VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
          <DATE>20261214</DATE>
          <PARTYLEDGERNAME>Aditya</PARTYLEDGERNAME>
          <ISCANCELLED>No</ISCANCELLED>
          <ISDELETED>No</ISDELETED>
          <NARRATION>Copper Wire Supply</NARRATION>
          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>Aditya</LEDGERNAME>
            <AMOUNT>-30680.00</AMOUNT>
            <BILLALLOCATIONS.LIST>
              <NAME>INV-1006</NAME>
              <BILLTYPE>New Ref</BILLTYPE>
              <AMOUNT>-30680.00</AMOUNT>
              <BILLCREDITPERIOD>30 Days</BILLCREDITPERIOD>
            </BILLALLOCATIONS.LIST>
          </ALLLEDGERENTRIES.LIST>
          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>CGST</LEDGERNAME>
            <AMOUNT>2340.00</AMOUNT>
          </ALLLEDGERENTRIES.LIST>
          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>SGST</LEDGERNAME>
            <AMOUNT>2340.00</AMOUNT>
          </ALLLEDGERENTRIES.LIST>
        </VOUCHER>
      </COLLECTION>
    </DATA>
  </BODY>
</ENVELOPE>"""

MOCK_RECEIPTS_XML = """<ENVELOPE>
  <BODY>
    <DATA>
      <COLLECTION>
        <VOUCHER VCHTYPE="Receipt">
          <GUID>vch-rcpt-501</GUID>
          <VOUCHERNUMBER>RCPT-501</VOUCHERNUMBER>
          <VOUCHERTYPENAME>Receipt</VOUCHERTYPENAME>
          <DATE>20261220</DATE>
          <PARTYLEDGERNAME>Aditya</PARTYLEDGERNAME>
          <ISCANCELLED>No</ISCANCELLED>
          <NARRATION>Received via UPI Ref 998877</NARRATION>
          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>Aditya</LEDGERNAME>
            <AMOUNT>10000.00</AMOUNT>
            <BILLALLOCATIONS.LIST>
              <NAME>INV-1006</NAME>
              <BILLTYPE>Agst Ref</BILLTYPE>
              <AMOUNT>10000.00</AMOUNT>
            </BILLALLOCATIONS.LIST>
          </ALLLEDGERENTRIES.LIST>
        </VOUCHER>
      </COLLECTION>
    </DATA>
  </BODY>
</ENVELOPE>"""

MOCK_BILLS_XML = """<ENVELOPE>
  <BODY>
    <DATA>
      <COLLECTION>
        <BILL NAME="INV-1006">
          <NAME>INV-1006</NAME>
          <PARENT>Aditya</PARENT>
          <BILLDATE>20261214</BILLDATE>
          <BILLDUE>20270113</BILLDUE>
          <OPENINGBALANCE>-30680.00</OPENINGBALANCE>
          <CLOSINGBALANCE>-20680.00</CLOSINGBALANCE>
        </BILL>
      </COLLECTION>
    </DATA>
  </BODY>
</ENVELOPE>"""


class TestTallySyncAgent(unittest.TestCase):

    def _mock_tally_transport(self, url, payload, timeout):
        if "RecoverFlowCompanies" in payload or "List of Companies" in payload:
            return MOCK_COMPANIES_XML
        if "RecoverFlowLedgers" in payload:
            return MOCK_LEDGERS_XML
        if "RecoverFlowBills" in payload:
            return MOCK_BILLS_XML
        if '"Sales"' in payload:
            return MOCK_SALES_XML
        if '"Receipt"' in payload:
            return MOCK_RECEIPTS_XML
        return "<ENVELOPE><BODY></BODY></ENVELOPE>"

    def test_normalization_helpers(self):
        self.assertEqual(normalize_tally_date("20261214"), "2026-12-14")
        self.assertEqual(normalize_tally_date("14-Dec-2026"), "2026-12-14")
        self.assertEqual(normalize_tally_date("14/12/2026"), "2026-12-14")
        self.assertIsNone(normalize_tally_date(""))

        amt, direction = parse_tally_amount("-30680.00")
        self.assertEqual(amt, 30680.0)
        self.assertEqual(direction, "debit")

        amt2, dir2 = parse_tally_amount("15,000.50 Cr")
        self.assertEqual(amt2, 15000.5)
        self.assertEqual(dir2, "credit")

    def test_company_detection_and_mismatch_guard(self):
        client = TallyClient(transport_fn=self._mock_tally_transport)
        detector = CompanyDetector(client)

        companies = detector.list_companies()
        self.assertEqual(len(companies), 1)
        self.assertEqual(companies[0].id, "comp-guid-001")
        self.assertEqual(companies[0].gstin, "27AABCU1234F1Z5")

        verified = detector.verify_company(bound_company_id="comp-guid-001")
        self.assertEqual(verified.name, "UttarwarTraders")

        with self.assertRaises(CompanyMismatchError):
            detector.verify_company(bound_company_id="other-company-guid")

    def test_no_company_error_handling(self):
        def err_transport(url, payload, timeout):
            return "<ENVELOPE><LINEERROR>No company is open</LINEERROR></ENVELOPE>"

        client = TallyClient(transport_fn=err_transport)

        with self.assertRaises(TallyCompanyUnavailableError):
            client.test_connection()

    def test_tally_xml_sanitizes_invalid_numeric_refs_and_reports_malformed_xml(self):
        def invalid_reference_transport(url, payload, timeout):
            return (
                "<ENVELOPE>"
                "<NAME>RecoverFlow Test</NAME>"
                "&#0;"
                "</ENVELOPE>"
            )

        client = TallyClient(transport_fn=invalid_reference_transport)
        root = client.request_xml(
            "<ENVELOPE></ENVELOPE>",
            operation="ledger extraction",
        )
        self.assertEqual(root.findtext("NAME"), "RecoverFlow Test")

        def malformed_xml_transport(url, payload, timeout):
            return "<ENVELOPE><NAME>RecoverFlow Test</ENVELOPE>"

        malformed_client = TallyClient(transport_fn=malformed_xml_transport)
        with self.assertRaises(TallyProtocolError) as context:
            malformed_client.request_xml(
                "<ENVELOPE></ENVELOPE>",
                operation="ledger extraction",
            )

        self.assertIn("ledger extraction", str(context.exception))
        self.assertIn("Invalid XML returned by TallyPrime", str(context.exception))

    def test_ledger_filtering_only_sundry_debtors(self):
        client = TallyClient(transport_fn=self._mock_tally_transport)
        extractor = TallyDataExtractor(
            client,
            customer_groups=["Sundry Debtors"],
        )

        ledgers = extractor.fetch_ledgers("UttarwarTraders")

        self.assertEqual(len(ledgers), 1)
        self.assertEqual([ledger["name"] for ledger in ledgers], ["Aditya"])
        self.assertEqual(ledgers[0]["name"], "Aditya")

        transformed = TallyDataTransformer.transform_ledger(
            ledgers[0],
            "20260401",
        )

        self.assertEqual(transformed["opening_balance"], 15000.0)
        self.assertEqual(transformed["opening_direction"], "debit")
        self.assertEqual(transformed["opening_date"], "2026-04-01")

    def test_customer_ledger_missing_or_malformed_closing_balance_is_rejected(self):
        extractor = TallyDataExtractor(
            TallyClient(transport_fn=self._mock_tally_transport),
        )
        root = ET.fromstring(
            "<ENVELOPE><LEDGER NAME='Missing Balance Co'>"
            "<PARENT>Sundry Debtors</PARENT><GUID>missing-balance-guid</GUID>"
            "</LEDGER></ENVELOPE>"
        )
        raw_ledger = extractor.parse_ledgers_xml(root)[0]

        self.assertIsNone(raw_ledger["closing_balance"])
        with self.assertRaisesRegex(ValueError, "Missing Balance Co"):
            TallyDataTransformer.transform_ledger(raw_ledger)

        for invalid_balance in ("", "not-an-amount", "NaN", "Infinity"):
            with self.subTest(closing_balance=invalid_balance):
                with self.assertRaisesRegex(ValueError, "Missing Balance Co"):
                    TallyDataTransformer.transform_ledger({
                        **raw_ledger,
                        "closing_balance": invalid_balance,
                    })

        zero_balance = TallyDataTransformer.transform_ledger({
            **raw_ledger,
            "closing_balance": "0.00",
        })
        self.assertEqual(zero_balance["closing_balance"], 0.0)

    def test_missing_customer_closing_balance_fails_and_finalizes_sync(self):
        complete_calls = []
        missing_balance_xml = (
            "<ENVELOPE><BODY><DATA><COLLECTION><LEDGER NAME='Aditya'>"
            "<PARENT>Sundry Debtors</PARENT><GUID>ldg-missing-close</GUID>"
            "</LEDGER></COLLECTION></DATA></BODY></ENVELOPE>"
        )

        def transport(url, payload, timeout):
            if "RecoverFlowLedgers" in payload:
                return missing_balance_xml
            return self._mock_tally_transport(url, payload, timeout)

        def mock_post(url, headers, payload, timeout):
            action = payload.get("action")
            if action == "start_run":
                return {"sync_log_id": "log-missing-close", "checkpoints": []}
            if action == "complete_run":
                complete_calls.append(payload)
                return {"ok": True}
            return {"ok": True}

        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = AgentConfig(
                state_db_path=str(Path(tmpdir) / "missing-close.db"),
                bound_company_id="comp-guid-001",
            )
            engine = SyncEngine(
                cfg,
                TallyClient(transport_fn=transport),
                RecoverFlowApiClient(
                    "https://example.com/functions/v1",
                    "anon",
                    "rfa_test",
                    http_post_fn=mock_post,
                ),
                CheckpointManager(cfg.state_db_path),
                logging.getLogger("test_missing_customer_closing_balance"),
            )

            with self.assertRaisesRegex(ValueError, "Aditya"):
                engine.run_sync("incremental")

        self.assertEqual(len(complete_calls), 1)
        self.assertEqual(complete_calls[0]["status"], "failed")

    def test_empty_customer_ledger_batch_is_reconciled_as_the_final_batch(self):
        balance_calls = []
        complete_calls = []
        empty_ledgers_xml = (
            "<ENVELOPE><BODY><DATA><COLLECTION></COLLECTION></DATA></BODY></ENVELOPE>"
        )

        def transport(url, payload, timeout):
            if "RecoverFlowLedgers" in payload:
                return empty_ledgers_xml
            return self._mock_tally_transport(url, payload, timeout)

        def mock_post(url, headers, payload, timeout):
            action = payload.get("action")
            if action == "start_run":
                return {"sync_log_id": "log-empty-ledgers", "checkpoints": []}
            if action == "push_batch":
                return {
                    "ok": True,
                    "processed": len(payload["records"]),
                    "created": len(payload["records"]),
                    "updated": 0,
                    "failed": 0,
                }
            if action == "reconcile_customer_balances":
                balance_calls.append(payload)
                return {
                    "ok": True,
                    "processed": 0,
                    "matched": 0,
                    "mismatched": 0,
                    "resolved": 0,
                    "failed": 0,
                    "errors": [],
                    "reconciliation_completed": payload["final_batch"],
                }
            if action == "complete_run":
                complete_calls.append(payload)
                return {"ok": True}
            return {"ok": True}

        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = AgentConfig(
                state_db_path=str(Path(tmpdir) / "empty-ledgers.db"),
                bound_company_id="comp-guid-001",
            )
            engine = SyncEngine(
                cfg,
                TallyClient(transport_fn=transport),
                RecoverFlowApiClient(
                    "https://example.com/functions/v1",
                    "anon",
                    "rfa_test",
                    http_post_fn=mock_post,
                ),
                CheckpointManager(cfg.state_db_path),
                logging.getLogger("test_empty_customer_ledgers"),
            )

            result = engine.run_sync("incremental")

        self.assertEqual(result["status"], "completed")
        self.assertEqual(len(balance_calls), 1)
        self.assertEqual(balance_calls[0]["records"], [])
        self.assertIs(balance_calls[0]["final_batch"], True)
        self.assertEqual(complete_calls[-1]["status"], "completed")

    def test_sales_and_receipt_extraction_and_bill_allocations(self):
        client = TallyClient(transport_fn=self._mock_tally_transport)
        extractor = TallyDataExtractor(client)

        bills = extractor.fetch_bills_outstanding("UttarwarTraders")
        due_map = {
            b["bill_ref"].lower(): normalize_tally_date(b["due_date"])
            for b in bills
        }

        sales = extractor.fetch_vouchers("Sales", "UttarwarTraders")
        self.assertEqual(len(sales), 1)

        t_sale = TallyDataTransformer.transform_sales_voucher(
            sales[0],
            due_map,
        )

        self.assertIsNotNone(t_sale)
        self.assertEqual(t_sale["invoice_number"], "INV-1006")
        self.assertEqual(t_sale["total_amount"], 30680.0)
        self.assertEqual(t_sale["tax_amount"], 4680.0)
        self.assertEqual(t_sale["due_date"], "2027-01-13")
        self.assertEqual(t_sale["external_version"], 101)

        receipts = extractor.fetch_vouchers("Receipt", "UttarwarTraders")
        t_rcpt = TallyDataTransformer.transform_receipt_voucher(receipts[0])

        self.assertIsNotNone(t_rcpt)
        self.assertEqual(t_rcpt["amount"], 10000.0)
        self.assertEqual(t_rcpt["payment_method"], "UPI")
        self.assertEqual(len(t_rcpt["allocations"]), 1)
        self.assertEqual(
            t_rcpt["allocations"][0]["invoice_number"],
            "INV-1006",
        )

    def test_secret_redaction_and_credential_store(self):
        filt = SecretRedactingFilter()
        rec = logging.LogRecord(
            "test",
            logging.INFO,
            "",
            0,
            "Auth Bearer rfa_1234567890abcdef and code RF-ABCD-1234",
            (),
            None,
        )

        filt.filter(rec)

        self.assertNotIn("rfa_1234567890abcdef", rec.msg)
        self.assertNotIn("RF-ABCD-1234", rec.msg)
        self.assertIn("[REDACTED]", rec.msg)

        with tempfile.TemporaryDirectory() as tmpdir:
            cred_path = str(Path(tmpdir) / ".creds.dat")
            store = CredentialStore(cred_path)

            creds = StoredCredentials(
                "ag1",
                "biz1",
                "conn1",
                "rfa_supersecret",
            )

            store.save(creds)
            loaded = store.load()

            self.assertEqual(loaded, creds)

    def test_retry_manager_and_non_retryable(self):
        attempts = {"count": 0}

        rm = RetryManager(
            max_retries=2,
            base_delay_seconds=0.01,
            sleep_fn=lambda _: None,
        )

        def flaky():
            attempts["count"] += 1

            if attempts["count"] < 2:
                raise ApiClientError("Temporary timeout")

            return "ok"

        self.assertEqual(
            rm.execute(
                flaky,
                retry_exceptions=(ApiClientError,),
            ),
            "ok",
        )
        self.assertEqual(attempts["count"], 2)

        def revoked():
            raise NonRetryableError("Revoked token")

        with self.assertRaises(NonRetryableError):
            rm.execute(
                revoked,
                retry_exceptions=(ApiClientError,),
            )

    def test_sync_engine_checkpoints_and_retry_without_duplication(self):
        calls = []
        fail_once = {"sales": True}
        fail_balance_reconciliation = {"value": False}

        def mock_post(url, headers, payload, timeout):
            calls.append(payload)
            action = payload.get("action")

            if action == "report_companies":
                return {"ok": True}

            if action == "start_run":
                return {
                    "sync_log_id": "log-123",
                    "checkpoints": [],
                }

            if action == "push_batch":
                etype = payload["entity_type"]

                if etype == "sales_vouchers" and fail_once["sales"]:
                    fail_once["sales"] = False
                    raise ApiClientError("Simulated transient 503")

                return {
                    "ok": True,
                    "processed": len(payload["records"]),
                    "created": len(payload["records"]),
                    "updated": 0,
                    "failed": 0,
                }

            if action == "reconcile_customer_balances":
                failed = fail_balance_reconciliation["value"]
                return {
                    "ok": not failed,
                    "processed": len(payload["records"]),
                    "matched": 0,
                    "mismatched": 0,
                    "resolved": 0,
                    "failed": 1 if failed else 0,
                    "errors": [{
                        "code": "TRANSIENT_PROCESSING_ERROR",
                        "message": "Temporary reconciliation failure",
                    }] if failed else [],
                    "reconciliation_completed": payload["final_batch"] and not failed,
                }

            if action == "complete_run":
                return {"ok": True}

            return {}

        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = AgentConfig(
                max_retries=0,
                state_db_path=str(Path(tmpdir) / "state.db"),
                bound_company_id="comp-guid-001",
            )

            tally_client = TallyClient(
                transport_fn=self._mock_tally_transport,
            )

            api_client = RecoverFlowApiClient(
                "https://example.com/functions/v1",
                "anon",
                "rfa_test",
                http_post_fn=mock_post,
            )

            ckpt_mgr = CheckpointManager(cfg.state_db_path)
            logger = logging.getLogger("test_sync")

            engine = SyncEngine(
                cfg,
                tally_client,
                api_client,
                ckpt_mgr,
                logger,
            )

            res1 = engine.run_sync("initial")

            self.assertEqual(res1["status"], "partial")
            self.assertTrue(res1["reconciliation_failed"])
            self.assertFalse(any(c["action"] == "reconcile_customer_balances" for c in calls))
            self.assertEqual(
                [c["status"] for c in calls if c["action"] == "complete_run"][-1],
                "partial",
            )
            self.assertIsNotNone(
                ckpt_mgr.get_checkpoint("comp-guid-001", "ledgers")
            )
            self.assertIsNone(
                ckpt_mgr.get_checkpoint("comp-guid-001", "sales_vouchers")
            )
            self.assertEqual(
                len(ckpt_mgr.list_pending_batches("comp-guid-001")),
                1,
            )

            res2 = engine.run_sync("incremental")

            self.assertEqual(res2["status"], "completed")
            balance_call = [c for c in calls if c["action"] == "reconcile_customer_balances"][-1]
            self.assertTrue(balance_call["final_batch"])
            self.assertEqual(
                [record["external_id"] for record in balance_call["records"]],
                ["ldg-001"],
            )
            self.assertEqual(
                len(ckpt_mgr.list_pending_batches("comp-guid-001")),
                0,
            )
            self.assertIsNotNone(
                ckpt_mgr.get_checkpoint("comp-guid-001", "sales_vouchers")
            )

            fail_balance_reconciliation["value"] = True
            failed_reconciliation = engine.run_sync("incremental")
            self.assertEqual(failed_reconciliation["status"], "partial")
            self.assertTrue(failed_reconciliation["reconciliation_failed"])
            self.assertEqual(
                [c["status"] for c in calls if c["action"] == "complete_run"][-1],
                "partial",
            )

    def test_regression_sync_once_enforces_backend_bound_company(self):
        def mock_post(url, headers, payload, timeout):
            if payload.get("action") == "heartbeat":
                return {
                    "ok": True,
                    "external_company_id": "different-bound-guid",
                    "external_company_name": "Different Corp",
                }

            return {"ok": True}

        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = AgentConfig(
                state_db_path=str(Path(tmpdir) / "state.db"),
            )

            tally_client = TallyClient(
                transport_fn=self._mock_tally_transport,
            )

            api_client = RecoverFlowApiClient(
                "https://example.com/functions/v1",
                "anon",
                "rfa_test",
                http_post_fn=mock_post,
            )

            ckpt_mgr = CheckpointManager(cfg.state_db_path)

            engine = SyncEngine(
                cfg,
                tally_client,
                api_client,
                ckpt_mgr,
                logging.getLogger("test_bound"),
            )

            with self.assertRaises(CompanyMismatchError):
                engine.run_sync("incremental")

    def test_regression_missing_due_date_never_falls_back_to_invoice_date(self):
        raw_sale = {
            "guid": "vch-no-due",
            "voucher_number": "INV-2001",
            "date": "20261101",
            "party_name": "Aditya",
            "amount": "-15000.00",
            "tax_amount": 0.0,
            "is_cancelled": False,
            "bill_allocations": [],
        }

        transformed = TallyDataTransformer.transform_sales_voucher(
            raw_sale,
            bill_due_map={},
        )

        self.assertIsNotNone(transformed)
        self.assertIsNone(transformed["due_date"])
        self.assertEqual(transformed["due_date_status"], "missing")
        self.assertEqual(transformed["due_date_source"], "missing")
        self.assertEqual(transformed["invoice_date"], "2026-11-01")

    def test_regression_credit_period_marks_estimated_due_date(self):
        raw_sale = {
            "guid": "vch-est-due",
            "voucher_number": "INV-2002",
            "date": "20261201",
            "party_name": "Aditya",
            "amount": "-20000.00",
            "tax_amount": 0.0,
            "is_cancelled": False,
            "bill_allocations": [
                {
                    "name": "INV-2002",
                    "bill_type": "New Ref",
                    "amount": "-20000",
                    "credit_period": "30 Days",
                }
            ],
        }

        transformed = TallyDataTransformer.transform_sales_voucher(
            raw_sale,
            bill_due_map={},
        )

        self.assertEqual(transformed["due_date"], "2026-12-31")
        self.assertEqual(transformed["due_date_status"], "estimated")
        self.assertEqual(
            transformed["due_date_source"],
            "tally_credit_period",
        )

    def test_regression_cancelled_receipt_with_zero_amount_is_preserved(self):
        raw_cancelled_rcpt = {
            "guid": "vch-rcpt-501",
            "voucher_number": "RCPT-501",
            "date": "20261220",
            "party_name": "Aditya",
            "amount": "0",
            "is_cancelled": True,
            "bill_allocations": [],
        }

        transformed = TallyDataTransformer.transform_receipt_voucher(
            raw_cancelled_rcpt,
        )

        self.assertIsNotNone(transformed)
        self.assertTrue(transformed["is_cancelled"])
        self.assertEqual(
            transformed["external_id"],
            "vch-rcpt-501",
        )

    def test_regression_opening_balance_zero_positive_and_credit_and_reconcile_missing(self):
        op_zero = TallyDataTransformer.transform_ledger(
            {
                "guid": "l0",
                "name": "ZeroCo",
                "opening_balance": "0",
                "closing_balance": "0",
            },
            "20260401",
        )

        self.assertEqual(op_zero["opening_balance"], 0.0)

        op_credit = TallyDataTransformer.transform_ledger(
            {
                "guid": "l1",
                "name": "AdvCo",
                "opening_balance": "5000.00 Cr",
                "closing_balance": "0",
            },
            "20260401",
        )

        self.assertEqual(op_credit["opening_balance"], 5000.0)
        self.assertEqual(op_credit["opening_direction"], "credit")

        reconcile_calls = []

        def mock_post(url, headers, payload, timeout):
            if payload.get("action") == "reconcile_missing":
                reconcile_calls.append(payload)

            if payload.get("action") == "start_run":
                return {
                    "sync_log_id": "log-99",
                    "checkpoints": [],
                }

            if payload.get("action") == "push_batch":
                return {
                    "ok": True,
                    "processed": len(payload["records"]),
                    "created": len(payload["records"]),
                    "updated": 0,
                    "failed": 0,
                }

            if payload.get("action") == "reconcile_customer_balances":
                return {
                    "ok": True,
                    "processed": len(payload["records"]),
                    "matched": 0,
                    "mismatched": 0,
                    "resolved": 0,
                    "failed": 0,
                    "errors": [],
                    "reconciliation_completed": payload["final_batch"],
                }

            return {"ok": True}

        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = AgentConfig(
                state_db_path=str(Path(tmpdir) / "state.db"),
                bound_company_id="comp-guid-001",
            )

            tally_client = TallyClient(
                transport_fn=self._mock_tally_transport,
            )

            api_client = RecoverFlowApiClient(
                "https://example.com/functions/v1",
                "anon",
                "rfa_test",
                http_post_fn=mock_post,
            )

            ckpt_mgr = CheckpointManager(cfg.state_db_path)

            engine = SyncEngine(
                cfg,
                tally_client,
                api_client,
                ckpt_mgr,
                logging.getLogger("test_missing"),
            )

            res = engine.run_sync("initial")

            self.assertEqual(res["status"], "completed")
            self.assertEqual(len(reconcile_calls), 1)
            self.assertIsInstance(
                reconcile_calls[0].get("seen_invoice_external_ids"),
                list,
            )
            self.assertIsInstance(
                reconcile_calls[0].get("seen_payment_external_ids"),
                list,
            )
            self.assertIs(
                reconcile_calls[0].get("scan_complete"),
                True,
            )
            self.assertTrue(reconcile_calls[0].get("checkpoint"))

    def test_regression_opening_date_change_updates_source_hash_and_company_checkpoints_isolate(self):
        l_apr = TallyDataTransformer.transform_ledger(
            {
                "guid": "l-op",
                "name": "Aditya",
                "opening_balance": "-15000.00",
                "closing_balance": "0",
            },
            "20260401",
        )

        l_may = TallyDataTransformer.transform_ledger(
            {
                "guid": "l-op",
                "name": "Aditya",
                "opening_balance": "-15000.00",
                "closing_balance": "0",
            },
            "20260501",
        )

        self.assertEqual(l_apr["opening_date"], "2026-04-01")
        self.assertEqual(l_may["opening_date"], "2026-05-01")
        self.assertNotEqual(l_apr["source_hash"], l_may["source_hash"])

        with tempfile.TemporaryDirectory() as tmpdir:
            ckpt = CheckpointManager(
                str(Path(tmpdir) / "multi.db"),
            )

            ckpt.set_checkpoint("comp-A", "ledgers", "100")
            ckpt.set_checkpoint("comp-B", "ledgers", "200")

            self.assertEqual(
                ckpt.get_checkpoint("comp-A", "ledgers"),
                "100",
            )
            self.assertEqual(
                ckpt.get_checkpoint("comp-B", "ledgers"),
                "200",
            )

    def test_config_validation_and_multi_environment_loading(self):
        empty_cfg = AgentConfig()

        with self.assertRaises(ConfigValidationError):
            empty_cfg.validate(require_backend=True)

        bad_secret_cfg = AgentConfig(
            api_base_url="https://staging-ref.supabase.co/functions/v1",
            supabase_anon_key="sb_secret_not_allowed_in_client",
        )

        with self.assertRaises(ConfigValidationError):
            bad_secret_cfg.validate(require_backend=True)

        with tempfile.TemporaryDirectory() as tmpdir:
            staging_path = Path(tmpdir) / "config.staging.json"
            prod_path = Path(tmpdir) / "config.production.json"

            staging_path.write_text(
                '{"environment":"staging","api_base_url":"https://stg-ref.supabase.co/functions/v1","supabase_anon_key":"anon-stg-key"}',
                encoding="utf-8",
            )

            prod_path.write_text(
                '{"environment":"production","api_base_url":"https://prod-ref.supabase.co/functions/v1","supabase_anon_key":"anon-prod-key"}',
                encoding="utf-8",
            )

            stg = AgentConfig.load(
                str(staging_path),
                require_file=True,
            )
            stg.validate(require_backend=True)

            prd = AgentConfig.load(
                str(prod_path),
                require_file=True,
            )
            prd.validate(require_backend=True)

            self.assertEqual(stg.environment, "staging")
            self.assertIn("stg-ref", stg.api_base_url)
            self.assertEqual(prd.environment, "production")
            self.assertIn("prod-ref", prd.api_base_url)

    def test_regression_failed_sync_never_transmits_raw_exception_details(self):
        complete_calls = []

        def mock_post(url, headers, payload, timeout):
            action = payload.get("action")

            if action == "start_run":
                return {
                    "sync_log_id": "log-fail-1",
                    "checkpoints": [],
                }

            if action == "complete_run":
                complete_calls.append(payload)
                return {"ok": True}

            return {"ok": True}

        secret_exc_msg = (
            "Fatal crash Bearer tok_secret999 while hitting "
            "postgresql://postgres:SuperSecretPw@db.internal:5432/postgres "
            "with rfa_abc123456"
        )

        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = AgentConfig(
                state_db_path=str(Path(tmpdir) / "state.db"),
                bound_company_id="comp-guid-001",
            )

            tally_client = TallyClient(
                transport_fn=self._mock_tally_transport,
            )

            api_client = RecoverFlowApiClient(
                "https://example.com/functions/v1",
                "anon",
                "rfa_test",
                http_post_fn=mock_post,
            )

            ckpt_mgr = CheckpointManager(cfg.state_db_path)

            engine = SyncEngine(
                cfg,
                tally_client,
                api_client,
                ckpt_mgr,
                logging.getLogger("test_err"),
            )

            def explode_ledgers(_company_name):
                raise RuntimeError(secret_exc_msg)

            engine.extractor.fetch_ledgers = explode_ledgers

            with self.assertRaises(RuntimeError) as ctx:
                engine.run_sync("incremental")

            self.assertIn("Fatal crash", str(ctx.exception))

        self.assertEqual(len(complete_calls), 1)

        payload = complete_calls[0]

        self.assertEqual(payload["action"], "complete_run")
        self.assertEqual(payload["sync_log_id"], "log-fail-1")
        self.assertEqual(payload["status"], "failed")
        self.assertEqual(
            payload["error_message"],
            "Tally sync failed. Check local agent logs for details.",
        )

        serialized = json.dumps(payload)

        for leaked in (
            "Bearer",
            "tok_secret999",
            "postgresql://",
            "SuperSecretPw",
            "rfa_abc123456",
        ):
            self.assertNotIn(leaked, serialized)

    def test_regression_reconciliation_failure_and_retry_checkpoint_ordering(self):
        push_payloads = []
        reconcile_payloads = []
        complete_calls = []
        fail_combined_rec = {"flag": True}

        def mock_post(url, headers, payload, timeout):
            action = payload.get("action")

            if action == "start_run":
                return {
                    "sync_log_id": "log-rec-retry",
                    "checkpoints": [],
                }

            if action == "push_batch":
                push_payloads.append(payload)

                return {
                    "ok": True,
                    "processed": len(payload["records"]),
                    "created": len(payload["records"]),
                    "updated": 0,
                    "failed": 0,
                }

            if action == "reconcile_missing":
                reconcile_payloads.append(payload)

                if fail_combined_rec["flag"]:
                    raise ApiClientError(
                        "HTTP 500: Failed to load mapped records"
                    )

                return {
                    "ok": True,
                    "missing_flagged": 0,
                }

            if action == "reconcile_customer_balances":
                return {
                    "ok": True,
                    "processed": len(payload["records"]),
                    "matched": 0,
                    "mismatched": 0,
                    "resolved": 0,
                    "failed": 0,
                    "errors": [],
                    "reconciliation_completed": payload["final_batch"],
                }

            if action == "complete_run":
                complete_calls.append(payload)
                return {"ok": True}

            return {"ok": True}

        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = AgentConfig(
                state_db_path=str(Path(tmpdir) / "state.db"),
                bound_company_id="comp-guid-001",
            )

            tally_client = TallyClient(
                transport_fn=self._mock_tally_transport,
            )

            api_client = RecoverFlowApiClient(
                "https://example.com/functions/v1",
                "anon",
                "rfa_test",
                http_post_fn=mock_post,
            )

            ckpt_mgr = CheckpointManager(cfg.state_db_path)

            ckpt_mgr.set_checkpoint(
                "comp-guid-001",
                "sales_vouchers",
                "2026-12-01",
            )
            ckpt_mgr.set_checkpoint(
                "comp-guid-001",
                "receipt_vouchers",
                "2026-12-01",
            )

            engine = SyncEngine(
                cfg,
                tally_client,
                api_client,
                ckpt_mgr,
                logging.getLogger("test_rec_fail"),
            )

            res1 = engine.run_sync("reconciliation")

            self.assertEqual(res1["status"], "partial")
            self.assertTrue(res1["reconciliation_failed"])

            self.assertEqual(
                ckpt_mgr.get_checkpoint(
                    "comp-guid-001",
                    "sales_vouchers",
                ),
                "2026-12-01",
            )

            self.assertEqual(
                ckpt_mgr.get_checkpoint(
                    "comp-guid-001",
                    "receipt_vouchers",
                ),
                "2026-12-01",
            )

            self.assertEqual(complete_calls[-1]["status"], "partial")

            fail_combined_rec["flag"] = False

            res2 = engine.run_sync("reconciliation")

            self.assertEqual(res2["status"], "completed")
            self.assertFalse(res2["reconciliation_failed"])

            self.assertNotEqual(
                ckpt_mgr.get_checkpoint(
                    "comp-guid-001",
                    "sales_vouchers",
                ),
                "2026-12-01",
            )

            self.assertNotEqual(
                ckpt_mgr.get_checkpoint(
                    "comp-guid-001",
                    "receipt_vouchers",
                ),
                "2026-12-01",
            )

            self.assertEqual(complete_calls[-1]["status"], "completed")

        for p in push_payloads:
            if p.get("entity_type") in (
                "sales_vouchers",
                "receipt_vouchers",
            ):
                self.assertIsNone(p.get("checkpoint"))

        self.assertEqual(len(reconcile_payloads), 2)

        for rp in reconcile_payloads:
            self.assertIs(rp.get("scan_complete"), True)
            self.assertIsInstance(
                rp.get("seen_invoice_external_ids"),
                list,
            )
            self.assertIsInstance(
                rp.get("seen_payment_external_ids"),
                list,
            )
            self.assertTrue(rp.get("checkpoint"))
            self.assertNotIn("entity_type", rp)

    def test_permanent_customer_reconciliation_failure_finalizes_failed_run(self):
        complete_calls = []
        balance_calls = []

        def mock_post(url, headers, payload, timeout):
            action = payload.get("action")
            if action == "start_run":
                return {"sync_log_id": "log-permanent-reconciliation", "checkpoints": []}
            if action == "push_batch":
                return {
                    "ok": True,
                    "processed": len(payload["records"]),
                    "created": len(payload["records"]),
                    "updated": 0,
                    "failed": 0,
                }
            if action == "reconcile_customer_balances":
                balance_calls.append(payload)
                return {
                    "ok": False,
                    "processed": 0,
                    "matched": 0,
                    "mismatched": 0,
                    "resolved": 0,
                    "failed": 1,
                    "errors": [{
                        "code": "CUSTOMER_MAPPING_MISSING",
                        "message": "Customer source mapping is missing",
                    }],
                    "reconciliation_completed": False,
                }
            if action == "complete_run":
                complete_calls.append(payload)
                if len(complete_calls) == 1:
                    raise ApiClientError("Temporary completion endpoint failure")
                return {"ok": True}
            return {"ok": True}

        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = AgentConfig(
                max_retries=1,
                retry_base_delay_seconds=0,
                state_db_path=str(Path(tmpdir) / "state.db"),
                bound_company_id="comp-guid-001",
            )
            engine = SyncEngine(
                cfg,
                TallyClient(transport_fn=self._mock_tally_transport),
                RecoverFlowApiClient(
                    "https://example.com/functions/v1",
                    "anon",
                    "rfa_test",
                    http_post_fn=mock_post,
                ),
                CheckpointManager(cfg.state_db_path),
                logging.getLogger("test_permanent_reconciliation_failure"),
            )

            with self.assertRaises(NonRetryableError):
                engine.run_sync("incremental")

        self.assertEqual(len(balance_calls), 1)
        self.assertEqual(len(complete_calls), 2)
        self.assertEqual([call["status"] for call in complete_calls], ["failed", "failed"])
        self.assertEqual(
            complete_calls[-1]["error_message"],
            "Tally sync failed. Check local agent logs for details.",
        )

    def test_regression_reconciliation_success_advances_checkpoints_and_sends_scan_complete(self):
        reconcile_payloads = []
        complete_calls = []

        def mock_post(url, headers, payload, timeout):
            action = payload.get("action")

            if action == "start_run":
                return {
                    "sync_log_id": "log-rec-ok",
                    "checkpoints": [],
                }

            if action == "push_batch":
                return {
                    "ok": True,
                    "processed": len(payload["records"]),
                    "created": len(payload["records"]),
                    "updated": 0,
                    "failed": 0,
                }

            if action == "reconcile_missing":
                reconcile_payloads.append(payload)
                return {
                    "ok": True,
                    "missing_flagged": 0,
                }

            if action == "reconcile_customer_balances":
                return {
                    "ok": True,
                    "processed": len(payload["records"]),
                    "matched": 0,
                    "mismatched": 0,
                    "resolved": 0,
                    "failed": 0,
                    "errors": [],
                    "reconciliation_completed": payload["final_batch"],
                }

            if action == "complete_run":
                complete_calls.append(payload)
                return {"ok": True}

            return {"ok": True}

        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = AgentConfig(
                state_db_path=str(Path(tmpdir) / "state.db"),
                bound_company_id="comp-guid-001",
            )

            tally_client = TallyClient(
                transport_fn=self._mock_tally_transport,
            )

            api_client = RecoverFlowApiClient(
                "https://example.com/functions/v1",
                "anon",
                "rfa_test",
                http_post_fn=mock_post,
            )

            ckpt_mgr = CheckpointManager(cfg.state_db_path)

            engine = SyncEngine(
                cfg,
                tally_client,
                api_client,
                ckpt_mgr,
                logging.getLogger("test_rec_ok"),
            )

            res = engine.run_sync("reconciliation")

            self.assertEqual(res["status"], "completed")
            self.assertFalse(res["reconciliation_failed"])

            self.assertIsNotNone(
                ckpt_mgr.get_checkpoint(
                    "comp-guid-001",
                    "sales_vouchers",
                )
            )

            self.assertIsNotNone(
                ckpt_mgr.get_checkpoint(
                    "comp-guid-001",
                    "receipt_vouchers",
                )
            )

            self.assertFalse(
                hasattr(api_client, "finalize_reconciliation")
            )

        self.assertEqual(len(reconcile_payloads), 1)

        rp = reconcile_payloads[0]

        self.assertIs(rp.get("scan_complete"), True)
        self.assertTrue(rp.get("checkpoint"))

        self.assertGreater(
            len(rp.get("seen_invoice_external_ids", [])),
            0,
        )

        self.assertGreater(
            len(rp.get("seen_payment_external_ids", [])),
            0,
        )

        self.assertEqual(
            complete_calls[-1]["status"],
            "completed",
        )

    def test_sales_voucher_external_version_extraction(self):
        base = {
            "guid": "vch-ext-ver-1",
            "voucher_number": "INV-VER-1",
            "date": "20261215",
            "party_name": "Aditya",
            "amount": 1000.0,
            "tax_amount": 0.0,
            "is_cancelled": False,
        }

        v_zero = TallyDataTransformer.transform_sales_voucher(
            {**base, "alter_id": "0"}
        )
        self.assertEqual(v_zero["external_version"], 0)

        v_high = TallyDataTransformer.transform_sales_voucher(
            {**base, "alter_id": 425}
        )
        self.assertEqual(v_high["external_version"], 425)
        self.assertEqual(
            v_zero["source_hash"],
            v_high["source_hash"],
        )

        v_missing = TallyDataTransformer.transform_sales_voucher(
            {**base, "alter_id": ""}
        )
        self.assertIsNone(v_missing["external_version"])

        v_negative = TallyDataTransformer.transform_sales_voucher(
            {**base, "alter_id": "-3"}
        )
        self.assertIsNone(v_negative["external_version"])

        v_non_numeric = TallyDataTransformer.transform_sales_voucher(
            {**base, "alter_id": "abc"}
        )
        self.assertIsNone(v_non_numeric["external_version"])

    def test_pending_batch_replay_failure_partial_and_recovery_lifecycle(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = AgentConfig(
                max_retries=0,
                state_db_path=str(Path(tmpdir) / "state.db"),
                bound_company_id="comp-guid-001",
            )
            ckpt_mgr = CheckpointManager(cfg.state_db_path)
            ckpt_mgr.enqueue_failed_batch(
                "comp-guid-001",
                "sales_vouchers",
                [{"external_id": "inv-replay-1", "invoice_number": "INV-R1"}],
                "initial failure",
            )
            ckpt_mgr.enqueue_failed_batch(
                "comp-guid-001",
                "receipt_vouchers",
                [{"external_id": "rcpt-replay-1", "voucher_number": "RCPT-R1"}],
                "initial failure",
            )

            mode = {"step": "partial_exception"}
            recorded_calls = []

            def mock_post(url, headers, payload, timeout):
                recorded_calls.append(payload)
                action = payload.get("action")
                if action == "report_companies":
                    return {"ok": True}
                if action == "start_run":
                    return {"sync_log_id": f"log-{mode['step']}", "checkpoints": []}
                if action == "push_batch":
                    recs = payload.get("records", [])
                    ext_ids = {r.get("external_id") for r in recs}
                    if "inv-replay-1" in ext_ids and mode["step"] == "fail_response":
                        return {"ok": True, "processed": 1, "created": 0, "updated": 0, "failed": 1}
                    if "rcpt-replay-1" in ext_ids and mode["step"] == "partial_exception":
                        raise ApiClientError("Transient replay 503")
                    return {
                        "ok": True,
                        "processed": len(recs),
                        "created": len(recs),
                        "updated": 0,
                        "failed": 0,
                    }
                if action == "reconcile_customer_balances":
                    return {
                        "ok": True,
                        "processed": len(payload.get("records", [])),
                        "matched": len(payload.get("records", [])),
                        "mismatched": 0,
                        "resolved": 0,
                        "failed": 0,
                        "errors": [],
                        "reconciliation_completed": bool(payload.get("final_batch")),
                    }
                if action == "reconcile_missing":
                    return {"ok": True, "missing_flagged": 0}
                if action == "complete_run":
                    return {"ok": True}
                return {}

            engine = SyncEngine(
                cfg,
                TallyClient(transport_fn=self._mock_tally_transport),
                RecoverFlowApiClient(
                    "https://example.com/functions/v1",
                    "anon",
                    "rfa_test",
                    http_post_fn=mock_post,
                ),
                ckpt_mgr,
                logging.getLogger("test_replay_lifecycle"),
            )

            # 1. Partial replay: sales pending batch succeeds and is cleared; receipt pending batch raises
            res_partial = engine.run_sync("incremental")
            json.dumps(res_partial)  # Ensure summary remains JSON-serializable
            self.assertEqual(res_partial["status"], "partial")
            self.assertTrue(res_partial["reconciliation_failed"])
            self.assertGreater(res_partial["pending_replay"]["failed"], 0)
            self.assertEqual(res_partial["pending_replay"]["replayed_batches"], 1)
            self.assertEqual(res_partial["pending_replay"]["failed_batches"], 1)
            self.assertIsNotNone(ckpt_mgr.get_checkpoint("comp-guid-001", "sales_vouchers"))
            self.assertIsNone(ckpt_mgr.get_checkpoint("comp-guid-001", "receipt_vouchers"))
            self.assertFalse(
                any(
                    c["action"] == "reconcile_customer_balances"
                    and c.get("sync_log_id") == "log-partial_exception"
                    for c in recorded_calls
                )
            )
            self.assertEqual(
                [c["status"] for c in recorded_calls if c["action"] == "complete_run"][-1],
                "partial",
            )
            remaining = ckpt_mgr.list_pending_batches("comp-guid-001")
            self.assertEqual(len(remaining), 1)
            self.assertEqual(remaining[0]["entity_type"], "receipt_vouchers")
            self.assertEqual(remaining[0]["attempts"], 2)

            # 2. Recovery run: previously cleared sales batch is NOT re-sent; receipt batch clears and run completes
            recorded_calls.clear()
            mode["step"] = "recover_all"
            res_ok = engine.run_sync("incremental")
            self.assertEqual(res_ok["status"], "completed")
            self.assertFalse(res_ok["reconciliation_failed"])
            self.assertEqual(res_ok["pending_replay"]["failed"], 0)
            self.assertEqual(res_ok["pending_replay"]["replayed_batches"], 1)
            self.assertEqual(len(ckpt_mgr.list_pending_batches("comp-guid-001")), 0)
            self.assertIsNotNone(ckpt_mgr.get_checkpoint("comp-guid-001", "receipt_vouchers"))
            replayed_sales_again = [
                c
                for c in recorded_calls
                if c["action"] == "push_batch"
                and any(r.get("external_id") == "inv-replay-1" for r in c.get("records", []))
            ]
            self.assertEqual(len(replayed_sales_again), 0)
            self.assertEqual(
                [c["status"] for c in recorded_calls if c["action"] == "complete_run"][-1],
                "completed",
            )

            # 3. Replay returning failed > 0 in response keeps batch recoverable and withholds checkpoint/completion
            ckpt_mgr.enqueue_failed_batch(
                "comp-guid-001",
                "sales_vouchers",
                [{"external_id": "inv-replay-1", "invoice_number": "INV-R1"}],
                "seed for resp failure",
            )
            recorded_calls.clear()
            mode["step"] = "fail_response"
            res_resp_fail = engine.run_sync("reconciliation")
            self.assertEqual(res_resp_fail["status"], "partial")
            self.assertTrue(res_resp_fail["reconciliation_failed"])
            self.assertEqual(res_resp_fail["pending_replay"]["failed_batches"], 1)
            self.assertEqual(res_resp_fail["pending_replay"]["failed"], 1)
            retained = ckpt_mgr.list_pending_batches("comp-guid-001")
            self.assertEqual(len(retained), 1)
            self.assertEqual(retained[0]["attempts"], 2)
            self.assertFalse(
                any(c["action"] == "reconcile_missing" for c in recorded_calls)
            )
            self.assertFalse(
                any(c["action"] == "reconcile_customer_balances" for c in recorded_calls)
            )
            self.assertEqual(
                [c["status"] for c in recorded_calls if c["action"] == "complete_run"][-1],
                "partial",
            )

    def test_unknown_pending_entity_replay_failure_withholds_all_checkpoints_and_reconciliation(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = AgentConfig(
                max_retries=0,
                state_db_path=str(Path(tmpdir) / "state.db"),
                bound_company_id="comp-guid-001",
            )
            ckpt_mgr = CheckpointManager(cfg.state_db_path)
            ckpt_mgr.enqueue_failed_batch(
                "comp-guid-001",
                "unknown_custom_entity",
                [{"external_id": "unk-1"}],
                "initial unknown entity failure",
            )

            recorded_calls = []

            def mock_post(url, headers, payload, timeout):
                recorded_calls.append(payload)
                action = payload.get("action")
                if action == "report_companies":
                    return {"ok": True}
                if action == "start_run":
                    return {"sync_log_id": "log-unknown-replay", "checkpoints": []}
                if action == "push_batch":
                    if payload.get("entity_type") == "unknown_custom_entity":
                        raise ApiClientError("Unknown entity replay failed")
                    recs = payload.get("records", [])
                    return {
                        "ok": True,
                        "processed": len(recs),
                        "created": len(recs),
                        "updated": 0,
                        "failed": 0,
                    }
                if action in ("reconcile_missing", "reconcile_customer_balances"):
                    raise AssertionError(f"{action} must not be called when replay failed")
                if action == "complete_run":
                    return {"ok": True}
                return {}

            engine = SyncEngine(
                cfg,
                TallyClient(transport_fn=self._mock_tally_transport),
                RecoverFlowApiClient(
                    "https://example.com/functions/v1",
                    "anon",
                    "rfa_test",
                    http_post_fn=mock_post,
                ),
                ckpt_mgr,
                logging.getLogger("test_unknown_entity_replay"),
            )

            res = engine.run_sync("incremental")
            self.assertEqual(res["status"], "partial")
            self.assertTrue(res["reconciliation_failed"])
            self.assertEqual(res["pending_replay"]["failed_batches"], 1)
            self.assertEqual(res["pending_replay"]["failed"], 1)
            self.assertEqual(res["pending_replay"]["failed_entities"], ["unknown_custom_entity"])

            for entity in ("ledgers", "sales_vouchers", "receipt_vouchers", "unknown_custom_entity"):
                self.assertIsNone(ckpt_mgr.get_checkpoint("comp-guid-001", entity))

            self.assertFalse(
                any(
                    c["action"] == "push_batch" and c.get("checkpoint") is not None
                    for c in recorded_calls
                )
            )
            self.assertFalse(
                any(
                    c["action"] in ("reconcile_missing", "reconcile_customer_balances")
                    for c in recorded_calls
                )
            )
            self.assertEqual(
                [c["status"] for c in recorded_calls if c["action"] == "complete_run"][-1],
                "partial",
            )
            retained = ckpt_mgr.list_pending_batches("comp-guid-001")
            self.assertEqual(len(retained), 1)
            self.assertEqual(retained[0]["entity_type"], "unknown_custom_entity")
            self.assertEqual(retained[0]["attempts"], 2)

    def test_sales_voucher_extracts_customer_new_ref_bill_ref_separately_from_voucher_number(self):
        xml_body = """<ENVELOPE><BODY><DATA><COLLECTION>
          <VOUCHER VCHTYPE="Sales">
            <GUID>vch-guid-1</GUID>
            <ALTERID>1</ALTERID>
            <VOUCHERNUMBER>1</VOUCHERNUMBER>
            <VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
            <DATE>20270331</DATE>
            <PARTYLEDGERNAME>RF Test Customer 1</PARTYLEDGERNAME>
            <ISCANCELLED>No</ISCANCELLED>
            <ISDELETED>No</ISDELETED>
            <ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>RF Test Customer 1</LEDGERNAME>
              <AMOUNT>-1000.00</AMOUNT>
              <BILLALLOCATIONS.LIST>
                <NAME>RF-TEST-INV-001</NAME>
                <BILLTYPE>New Ref</BILLTYPE>
                <AMOUNT>-1000.00</AMOUNT>
              </BILLALLOCATIONS.LIST>
              <BILLALLOCATIONS.LIST>
                <NAME>OLD-ADV-001</NAME>
                <BILLTYPE>Agst Ref</BILLTYPE>
                <AMOUNT>100.00</AMOUNT>
              </BILLALLOCATIONS.LIST>
            </ALLLEDGERENTRIES.LIST>
            <ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>RF Test Sales</LEDGERNAME>
              <AMOUNT>1000.00</AMOUNT>
              <BILLALLOCATIONS.LIST>
                <NAME>OTHER-LEDGER-REF</NAME>
                <BILLTYPE>New Ref</BILLTYPE>
                <AMOUNT>1000.00</AMOUNT>
              </BILLALLOCATIONS.LIST>
            </ALLLEDGERENTRIES.LIST>
          </VOUCHER>
        </COLLECTION></DATA></BODY></ENVELOPE>"""
        import xml.etree.ElementTree as ET

        parsed = TallyDataExtractor.parse_vouchers_xml(ET.fromstring(xml_body), expected_type="Sales")
        self.assertEqual(len(parsed), 1)
        transformed = TallyDataTransformer.transform_sales_voucher(parsed[0])
        self.assertIsNotNone(transformed)
        self.assertEqual(transformed["invoice_number"], "1")
        self.assertEqual(transformed["tally_bill_ref"], "RF-TEST-INV-001")

    def test_sales_voucher_missing_or_ambiguous_bill_ref_returns_none(self):
        base = {
            "guid": "vch-guid-2",
            "alter_id": "2",
            "voucher_number": "1",
            "date": "20270331",
            "party_name": "RF Test Customer 1",
            "amount": "-1000.00",
            "is_cancelled": False,
        }
        # Missing bill_allocations -> None (never falls back to voucher_number)
        t_empty = TallyDataTransformer.transform_sales_voucher({**base, "bill_allocations": []})
        self.assertIsNone(t_empty["tally_bill_ref"])

        # Only Agst Ref -> None
        t_agst = TallyDataTransformer.transform_sales_voucher({
            **base,
            "bill_allocations": [
                {"name": "AGST-1", "bill_type": "Agst Ref", "amount": "-1000.00", "ledger_name": "RF Test Customer 1", "is_party_ledger": True}
            ],
        })
        self.assertIsNone(t_agst["tally_bill_ref"])

        # Multiple distinct New Ref on customer ledger -> ambiguous -> None
        t_ambig = TallyDataTransformer.transform_sales_voucher({
            **base,
            "bill_allocations": [
                {"name": "BILL-A", "bill_type": "New Ref", "amount": "-500.00", "ledger_name": "RF Test Customer 1", "is_party_ledger": True},
                {"name": "BILL-B", "bill_type": "New Ref", "amount": "-500.00", "ledger_name": "RF Test Customer 1", "is_party_ledger": True},
            ],
        })
        self.assertIsNone(t_ambig["tally_bill_ref"])

    def test_tally_bill_ref_excluded_from_source_hash_for_noop_backfill(self):
        base = {
            "guid": "vch-guid-hash-1",
            "alter_id": "10",
            "voucher_number": "1",
            "date": "20270331",
            "party_name": "RF Test Customer 1",
            "amount": "-1000.00",
            "is_cancelled": False,
        }
        without_bill = TallyDataTransformer.transform_sales_voucher({**base, "bill_allocations": []})
        with_bill = TallyDataTransformer.transform_sales_voucher({
            **base,
            "bill_allocations": [
                {"name": "RF-TEST-INV-001", "bill_type": "New Ref", "amount": "-1000.00", "ledger_name": "RF Test Customer 1", "is_party_ledger": True}
            ],
        })
        self.assertIsNone(without_bill["tally_bill_ref"])
        self.assertEqual(with_bill["tally_bill_ref"], "RF-TEST-INV-001")
        self.assertEqual(without_bill["source_hash"], with_bill["source_hash"])
        self.assertEqual(without_bill["external_version"], with_bill["external_version"])

        # Genuine invoice change must still change source_hash
        changed_amt = TallyDataTransformer.transform_sales_voucher({
            **base,
            "amount": "-1050.00",
            "bill_allocations": [
                {"name": "RF-TEST-INV-001", "bill_type": "New Ref", "amount": "-1050.00", "ledger_name": "RF Test Customer 1", "is_party_ledger": True}
            ],
        })
        self.assertNotEqual(with_bill["source_hash"], changed_amt["source_hash"])

    def test_isolated_sales_and_receipt_preserve_voucher_number_bill_ref_and_missing_due_date(self):
        ledger_map = {"rf incremental test customer 001": "35ca8353-db28-48f6-9e3e-eba6315b5bfe-000000ce"}
        sales_raw = {
            "guid": "35ca8353-db28-48f6-9e3e-eba6315b5bfe-00000001",
            "alter_id": "1",
            "voucher_number": "1",
            "date": "20261201",
            "party_name": "RF Incremental Test Customer 001",
            "amount": "-1000.00",
            "is_cancelled": False,
            "bill_allocations": [
                {
                    "name": "RF-INC-INV-001",
                    "bill_type": "New Ref",
                    "amount": "-1000.00",
                    "credit_period": "",
                    "ledger_name": "RF Incremental Test Customer 001",
                    "is_party_ledger": True,
                }
            ],
        }
        sales_payload = TallyDataTransformer.transform_sales_voucher(sales_raw, {}, ledger_map)
        self.assertEqual(sales_payload["invoice_number"], "1")
        self.assertEqual(sales_payload["tally_bill_ref"], "RF-INC-INV-001")
        self.assertIsNone(sales_payload["due_date"])
        self.assertEqual(sales_payload["due_date_status"], "missing")

        receipt_raw = {
            "guid": "35ca8353-db28-48f6-9e3e-eba6315b5bfe-00000002",
            "alter_id": "2",
            "voucher_number": "1",
            "date": "20261201",
            "party_name": "RF Incremental Test Customer 001",
            "amount": "1000.00",
            "narration": "Cash receipt against RF-INC-INV-001",
            "is_cancelled": False,
            "bill_allocations": [
                {
                    "name": "RF-INC-INV-001",
                    "bill_type": "Agst Ref",
                    "amount": "1000.00",
                    "ledger_name": "RF Incremental Test Customer 001",
                    "is_party_ledger": True,
                }
            ],
        }
        receipt_payload = TallyDataTransformer.transform_receipt_voucher(receipt_raw, ledger_map)
        self.assertEqual(receipt_payload["amount"], 1000.0)
        self.assertEqual(receipt_payload["payment_method"], "Cash")
        self.assertEqual(len(receipt_payload["allocations"]), 1)
        self.assertEqual(receipt_payload["allocations"][0]["invoice_number"], "RF-INC-INV-001")
        self.assertEqual(receipt_payload["allocations"][0]["amount"], 1000.0)


class _StubXmlTallyClient:
    protocol = "xml"

    def __init__(self, xml_response: str):
        self.xml_response = xml_response
        self.last_xml_request: str = ""

    def request_xml(self, xml_body: str, operation: str = "") -> ET.Element:
        self.last_xml_request = xml_body
        return ET.fromstring(self.xml_response)


class TestFetchVouchersDateFiltering(unittest.TestCase):
    _VOUCHERS_XML = """<ENVELOPE>
  <BODY>
    <DATA>
      <COLLECTION>
        <VOUCHER>
          <GUID>g-old</GUID>
          <ALTERID>1</ALTERID>
          <VOUCHERNUMBER>1</VOUCHERNUMBER>
          <VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
          <DATE>20260401</DATE>
          <PARTYLEDGERNAME>Cust A</PARTYLEDGERNAME>
          <AMOUNT>-100.00</AMOUNT>
        </VOUCHER>
        <VOUCHER>
          <GUID>g-on</GUID>
          <ALTERID>2</ALTERID>
          <VOUCHERNUMBER>2</VOUCHERNUMBER>
          <VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
          <DATE>20261223</DATE>
          <PARTYLEDGERNAME>Cust A</PARTYLEDGERNAME>
          <AMOUNT>-200.00</AMOUNT>
        </VOUCHER>
        <VOUCHER>
          <GUID>g-after</GUID>
          <ALTERID>3</ALTERID>
          <VOUCHERNUMBER>3</VOUCHERNUMBER>
          <VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
          <DATE>20261225</DATE>
          <PARTYLEDGERNAME>Cust A</PARTYLEDGERNAME>
          <AMOUNT>-300.00</AMOUNT>
        </VOUCHER>
        <VOUCHER>
          <GUID>g-bad-date</GUID>
          <ALTERID>4</ALTERID>
          <VOUCHERNUMBER>4</VOUCHERNUMBER>
          <VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
          <DATE>not-a-date</DATE>
          <PARTYLEDGERNAME>Cust A</PARTYLEDGERNAME>
          <AMOUNT>-400.00</AMOUNT>
        </VOUCHER>
        <VOUCHER>
          <GUID>g-missing-date</GUID>
          <ALTERID>5</ALTERID>
          <VOUCHERNUMBER>5</VOUCHERNUMBER>
          <VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
          <DATE></DATE>
          <PARTYLEDGERNAME>Cust A</PARTYLEDGERNAME>
          <AMOUNT>-500.00</AMOUNT>
        </VOUCHER>
      </COLLECTION>
    </DATA>
  </BODY>
</ENVELOPE>"""

    def test_from_date_includes_on_and_after_excludes_before_and_invalid(self):
        client = _StubXmlTallyClient(self._VOUCHERS_XML)
        extractor = TallyDataExtractor(client)
        vouchers = extractor.fetch_vouchers(
            "Sales",
            company_name="RecoverFlow Incrremental Test",
            from_date="20261223",
        )
        self.assertEqual([v["guid"] for v in vouchers], ["g-on", "g-after"])
        self.assertIn("<SVFROMDATE>20261223</SVFROMDATE>", client.last_xml_request)
        self.assertIn('$Date &gt;= $$Date:"20261223"', client.last_xml_request)

    def test_from_date_and_to_date_bounds(self):
        client = _StubXmlTallyClient(self._VOUCHERS_XML)
        extractor = TallyDataExtractor(client)
        vouchers = extractor.fetch_vouchers(
            "Sales",
            company_name="RecoverFlow Incrremental Test",
            from_date="2026-12-23",
            to_date="2026-12-23",
        )
        self.assertEqual([v["guid"] for v in vouchers], ["g-on"])
        self.assertIn("<SVFROMDATE>20261223</SVFROMDATE>", client.last_xml_request)
        self.assertIn("<SVTODATE>20261223</SVTODATE>", client.last_xml_request)
        self.assertIn('$Date &gt;= $$Date:"20261223"', client.last_xml_request)
        self.assertIn('$Date &lt;= $$Date:"20261223"', client.last_xml_request)

    def test_from_date_none_preserves_existing_unfiltered_behavior(self):
        client = _StubXmlTallyClient(self._VOUCHERS_XML)
        extractor = TallyDataExtractor(client)
        vouchers = extractor.fetch_vouchers(
            "Sales",
            company_name="RecoverFlow Incrremental Test",
            from_date=None,
        )
        self.assertEqual(
            [v["guid"] for v in vouchers],
            ["g-old", "g-on", "g-after", "g-bad-date", "g-missing-date"],
        )
        self.assertNotIn("<SVFROMDATE>", client.last_xml_request)
        self.assertNotIn("$$Date:", client.last_xml_request)

    def test_invalid_date_bound_raises_value_error(self):
        client = _StubXmlTallyClient(self._VOUCHERS_XML)
        extractor = TallyDataExtractor(client)
        with self.assertRaises(ValueError):
            extractor.fetch_vouchers("Sales", from_date="invalid-date")
        with self.assertRaises(ValueError):
            extractor.fetch_vouchers("Sales", to_date="2026-99-99")


if __name__ == "__main__":
    unittest.main()
