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
from app.tally_client import TallyClient, TallyCompanyUnavailableError, TallyConnectionError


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

    def test_ledger_filtering_only_sundry_debtors(self):
        client = TallyClient(transport_fn=self._mock_tally_transport)
        extractor = TallyDataExtractor(client, customer_groups=["Sundry Debtors"])
        ledgers = extractor.fetch_ledgers("UttarwarTraders")
        self.assertEqual(len(ledgers), 1)
        self.assertEqual(ledgers[0]["name"], "Aditya")
        transformed = TallyDataTransformer.transform_ledger(ledgers[0], "20260401")
        self.assertEqual(transformed["opening_balance"], 15000.0)
        self.assertEqual(transformed["opening_direction"], "debit")
        self.assertEqual(transformed["opening_date"], "2026-04-01")

    def test_sales_and_receipt_extraction_and_bill_allocations(self):
        client = TallyClient(transport_fn=self._mock_tally_transport)
        extractor = TallyDataExtractor(client)
        bills = extractor.fetch_bills_outstanding("UttarwarTraders")
        due_map = {b["bill_ref"].lower(): normalize_tally_date(b["due_date"]) for b in bills}

        sales = extractor.fetch_vouchers("Sales", "UttarwarTraders")
        self.assertEqual(len(sales), 1)
        t_sale = TallyDataTransformer.transform_sales_voucher(sales[0], due_map)
        self.assertIsNotNone(t_sale)
        self.assertEqual(t_sale["invoice_number"], "INV-1006")
        self.assertEqual(t_sale["total_amount"], 30680.0)
        self.assertEqual(t_sale["tax_amount"], 4680.0)
        self.assertEqual(t_sale["due_date"], "2027-01-13")

        receipts = extractor.fetch_vouchers("Receipt", "UttarwarTraders")
        t_rcpt = TallyDataTransformer.transform_receipt_voucher(receipts[0])
        self.assertIsNotNone(t_rcpt)
        self.assertEqual(t_rcpt["amount"], 10000.0)
        self.assertEqual(t_rcpt["payment_method"], "UPI")
        self.assertEqual(len(t_rcpt["allocations"]), 1)
        self.assertEqual(t_rcpt["allocations"][0]["invoice_number"], "INV-1006")

    def test_secret_redaction_and_credential_store(self):
        filt = SecretRedactingFilter()
        rec = logging.LogRecord("test", logging.INFO, "", 0, "Auth Bearer rfa_1234567890abcdef and code RF-ABCD-1234", (), None)
        filt.filter(rec)
        self.assertNotIn("rfa_1234567890abcdef", rec.msg)
        self.assertNotIn("RF-ABCD-1234", rec.msg)
        self.assertIn("[REDACTED]", rec.msg)

        with tempfile.TemporaryDirectory() as tmpdir:
            cred_path = str(Path(tmpdir) / ".creds.dat")
            store = CredentialStore(cred_path)
            creds = StoredCredentials("ag1", "biz1", "conn1", "rfa_supersecret")
            store.save(creds)
            loaded = store.load()
            self.assertEqual(loaded, creds)

    def test_retry_manager_and_non_retryable(self):
        attempts = {"count": 0}
        rm = RetryManager(max_retries=2, base_delay_seconds=0.01, sleep_fn=lambda _: None)

        def flaky():
            attempts["count"] += 1
            if attempts["count"] < 2:
                raise ApiClientError("Temporary timeout")
            return "ok"

        self.assertEqual(rm.execute(flaky, retry_exceptions=(ApiClientError,)), "ok")
        self.assertEqual(attempts["count"], 2)

        def revoked():
            raise NonRetryableError("Revoked token")

        with self.assertRaises(NonRetryableError):
            rm.execute(revoked, retry_exceptions=(ApiClientError,))

    def test_sync_engine_checkpoints_and_retry_without_duplication(self):
        calls = []
        fail_once = {"sales": True}

        def mock_post(url, headers, payload, timeout):
            calls.append(payload)
            action = payload.get("action")
            if action == "report_companies":
                return {"ok": True}
            if action == "start_run":
                return {"sync_log_id": "log-123", "checkpoints": []}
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
            if action == "complete_run":
                return {"ok": True}
            return {}

        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = AgentConfig(
                max_retries=0,  # Force enqueueing failed batch for replay verification
                state_db_path=str(Path(tmpdir) / "state.db"),
                bound_company_id="comp-guid-001",
            )
            tally_client = TallyClient(transport_fn=self._mock_tally_transport)
            api_client = RecoverFlowApiClient("https://example.com/functions/v1", "anon", "rfa_test", http_post_fn=mock_post)
            ckpt_mgr = CheckpointManager(cfg.state_db_path)
            logger = logging.getLogger("test_sync")
            engine = SyncEngine(cfg, tally_client, api_client, ckpt_mgr, logger)

            res1 = engine.run_sync("initial")
            self.assertEqual(res1["status"], "partial")
            self.assertIsNotNone(ckpt_mgr.get_checkpoint("comp-guid-001", "ledgers"))
            # Sales checkpoint must NOT advance on failure
            self.assertIsNone(ckpt_mgr.get_checkpoint("comp-guid-001", "sales_vouchers"))
            self.assertEqual(len(ckpt_mgr.list_pending_batches("comp-guid-001")), 1)

            # Run second sync: pending batch replays cleanly and sales checkpoint advances
            res2 = engine.run_sync("incremental")
            self.assertEqual(res2["status"], "completed")
            self.assertEqual(len(ckpt_mgr.list_pending_batches("comp-guid-001")), 0)
            self.assertIsNotNone(ckpt_mgr.get_checkpoint("comp-guid-001", "sales_vouchers"))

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
            cfg = AgentConfig(state_db_path=str(Path(tmpdir) / "state.db"))
            tally_client = TallyClient(transport_fn=self._mock_tally_transport)
            api_client = RecoverFlowApiClient("https://example.com/functions/v1", "anon", "rfa_test", http_post_fn=mock_post)
            ckpt_mgr = CheckpointManager(cfg.state_db_path)
            engine = SyncEngine(cfg, tally_client, api_client, ckpt_mgr, logging.getLogger("test_bound"))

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
        transformed = TallyDataTransformer.transform_sales_voucher(raw_sale, bill_due_map={})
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
                {"name": "INV-2002", "bill_type": "New Ref", "amount": "-20000", "credit_period": "30 Days"}
            ],
        }
        transformed = TallyDataTransformer.transform_sales_voucher(raw_sale, bill_due_map={})
        self.assertEqual(transformed["due_date"], "2026-12-31")
        self.assertEqual(transformed["due_date_status"], "estimated")
        self.assertEqual(transformed["due_date_source"], "tally_credit_period")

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
        transformed = TallyDataTransformer.transform_receipt_voucher(raw_cancelled_rcpt)
        self.assertIsNotNone(transformed)
        self.assertTrue(transformed["is_cancelled"])
        self.assertEqual(transformed["external_id"], "vch-rcpt-501")

    def test_regression_opening_balance_zero_positive_and_credit_and_reconcile_missing(self):
        op_zero = TallyDataTransformer.transform_ledger(
            {"guid": "l0", "name": "ZeroCo", "opening_balance": "0"}, "20260401"
        )
        self.assertEqual(op_zero["opening_balance"], 0.0)

        op_credit = TallyDataTransformer.transform_ledger(
            {"guid": "l1", "name": "AdvCo", "opening_balance": "5000.00 Cr"}, "20260401"
        )
        self.assertEqual(op_credit["opening_balance"], 5000.0)
        self.assertEqual(op_credit["opening_direction"], "credit")

        # Verify initial sync invokes single combined reconcile_missing with both seen invoice and payment IDs
        reconcile_calls = []

        def mock_post(url, headers, payload, timeout):
            if payload.get("action") == "reconcile_missing":
                reconcile_calls.append(payload)
            if payload.get("action") == "start_run":
                return {"sync_log_id": "log-99", "checkpoints": []}
            if payload.get("action") == "push_batch":
                return {"ok": True, "processed": len(payload["records"]), "created": len(payload["records"]), "updated": 0, "failed": 0}
            return {"ok": True}

        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = AgentConfig(state_db_path=str(Path(tmpdir) / "state.db"), bound_company_id="comp-guid-001")
            tally_client = TallyClient(transport_fn=self._mock_tally_transport)
            api_client = RecoverFlowApiClient("https://example.com/functions/v1", "anon", "rfa_test", http_post_fn=mock_post)
            ckpt_mgr = CheckpointManager(cfg.state_db_path)
            engine = SyncEngine(cfg, tally_client, api_client, ckpt_mgr, logging.getLogger("test_missing"))
            res = engine.run_sync("initial")
            self.assertEqual(res["status"], "completed")
            self.assertEqual(len(reconcile_calls), 1)
            self.assertIsInstance(reconcile_calls[0].get("seen_invoice_external_ids"), list)
            self.assertIsInstance(reconcile_calls[0].get("seen_payment_external_ids"), list)
            self.assertIs(reconcile_calls[0].get("scan_complete"), True)
            self.assertTrue(reconcile_calls[0].get("checkpoint"))

    def test_regression_opening_date_change_updates_source_hash_and_company_checkpoints_isolate(self):
        l_apr = TallyDataTransformer.transform_ledger(
            {"guid": "l-op", "name": "Aditya", "opening_balance": "-15000.00"}, "20260401"
        )
        l_may = TallyDataTransformer.transform_ledger(
            {"guid": "l-op", "name": "Aditya", "opening_balance": "-15000.00"}, "20260501"
        )
        self.assertEqual(l_apr["opening_date"], "2026-04-01")
        self.assertEqual(l_may["opening_date"], "2026-05-01")
        self.assertNotEqual(l_apr["source_hash"], l_may["source_hash"])

        with tempfile.TemporaryDirectory() as tmpdir:
            ckpt = CheckpointManager(str(Path(tmpdir) / "multi.db"))
            ckpt.set_checkpoint("comp-A", "ledgers", "100")
            ckpt.set_checkpoint("comp-B", "ledgers", "200")
            self.assertEqual(ckpt.get_checkpoint("comp-A", "ledgers"), "100")
            self.assertEqual(ckpt.get_checkpoint("comp-B", "ledgers"), "200")

    def test_config_validation_and_multi_environment_loading(self):
        # Missing/placeholder config must raise ConfigValidationError
        empty_cfg = AgentConfig()
        with self.assertRaises(ConfigValidationError):
            empty_cfg.validate(require_backend=True)

        # Reject service_role / sb_secret_ keys
        bad_secret_cfg = AgentConfig(
            api_base_url="https://staging-ref.supabase.co/functions/v1",
            supabase_anon_key="sb_secret_not_allowed_in_client",
        )
        with self.assertRaises(ConfigValidationError):
            bad_secret_cfg.validate(require_backend=True)

        # Support separate staging and production config files cleanly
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
            stg = AgentConfig.load(str(staging_path), require_file=True)
            stg.validate(require_backend=True)
            prd = AgentConfig.load(str(prod_path), require_file=True)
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
                return {"sync_log_id": "log-fail-1", "checkpoints": []}
            if action == "complete_run":
                complete_calls.append(payload)
                return {"ok": True}
            return {"ok": True}

        secret_exc_msg = (
            "Fatal crash Bearer tok_secret999 while hitting "
            "postgresql://postgres:SuperSecretPw@db.internal:5432/postgres with rfa_abc123456"
        )

        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = AgentConfig(state_db_path=str(Path(tmpdir) / "state.db"), bound_company_id="comp-guid-001")
            tally_client = TallyClient(transport_fn=self._mock_tally_transport)
            api_client = RecoverFlowApiClient("https://example.com/functions/v1", "anon", "rfa_test", http_post_fn=mock_post)
            ckpt_mgr = CheckpointManager(cfg.state_db_path)
            engine = SyncEngine(cfg, tally_client, api_client, ckpt_mgr, logging.getLogger("test_err"))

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
        self.assertEqual(payload["error_message"], "Tally sync failed. Check local agent logs for details.")
        serialized = json.dumps(payload)
        for leaked in ("Bearer", "tok_secret999", "postgresql://", "SuperSecretPw", "rfa_abc123456"):
            self.assertNotIn(leaked, serialized)

    def test_regression_reconciliation_failure_and_retry_checkpoint_ordering(self):
        push_payloads = []
        reconcile_payloads = []
        complete_calls = []
        fail_combined_rec = {"flag": True}

        def mock_post(url, headers, payload, timeout):
            action = payload.get("action")
            if action == "start_run":
                return {"sync_log_id": "log-rec-retry", "checkpoints": []}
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
                    raise ApiClientError("HTTP 500: Failed to load mapped records")
                return {"ok": True, "missing_flagged": 0}
            if action == "complete_run":
                complete_calls.append(payload)
                return {"ok": True}
            return {"ok": True}

        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = AgentConfig(state_db_path=str(Path(tmpdir) / "state.db"), bound_company_id="comp-guid-001")
            tally_client = TallyClient(transport_fn=self._mock_tally_transport)
            api_client = RecoverFlowApiClient("https://example.com/functions/v1", "anon", "rfa_test", http_post_fn=mock_post)
            ckpt_mgr = CheckpointManager(cfg.state_db_path)
            ckpt_mgr.set_checkpoint("comp-guid-001", "sales_vouchers", "2026-12-01")
            ckpt_mgr.set_checkpoint("comp-guid-001", "receipt_vouchers", "2026-12-01")
            engine = SyncEngine(cfg, tally_client, api_client, ckpt_mgr, logging.getLogger("test_rec_fail"))

            # Combined reconciliation fails -> status='partial', NEITHER SQLite checkpoint advances
            res1 = engine.run_sync("reconciliation")
            self.assertEqual(res1["status"], "partial")
            self.assertTrue(res1["reconciliation_failed"])
            self.assertEqual(ckpt_mgr.get_checkpoint("comp-guid-001", "sales_vouchers"), "2026-12-01")
            self.assertEqual(ckpt_mgr.get_checkpoint("comp-guid-001", "receipt_vouchers"), "2026-12-01")
            self.assertEqual(complete_calls[-1]["status"], "partial")

            # Retry succeeds -> single combined reconcile_missing advances BOTH SQLite checkpoints
            fail_combined_rec["flag"] = False
            res2 = engine.run_sync("reconciliation")
            self.assertEqual(res2["status"], "completed")
            self.assertFalse(res2["reconciliation_failed"])
            self.assertNotEqual(ckpt_mgr.get_checkpoint("comp-guid-001", "sales_vouchers"), "2026-12-01")
            self.assertNotEqual(ckpt_mgr.get_checkpoint("comp-guid-001", "receipt_vouchers"), "2026-12-01")
            self.assertEqual(complete_calls[-1]["status"], "completed")

        # Initial/reconciliation push_batch payloads for vouchers must never carry checkpoints prematurely
        for p in push_payloads:
            if p.get("entity_type") in ("sales_vouchers", "receipt_vouchers"):
                self.assertIsNone(p.get("checkpoint"))
        # Combined reconcile_missing payload must carry both ID lists, checkpoint, and scan_complete=True
        self.assertEqual(len(reconcile_payloads), 2)
        for rp in reconcile_payloads:
            self.assertIs(rp.get("scan_complete"), True)
            self.assertIsInstance(rp.get("seen_invoice_external_ids"), list)
            self.assertIsInstance(rp.get("seen_payment_external_ids"), list)
            self.assertTrue(rp.get("checkpoint"))
            self.assertNotIn("entity_type", rp)

    def test_regression_reconciliation_success_advances_checkpoints_and_sends_scan_complete(self):
        reconcile_payloads = []
        complete_calls = []

        def mock_post(url, headers, payload, timeout):
            action = payload.get("action")
            if action == "start_run":
                return {"sync_log_id": "log-rec-ok", "checkpoints": []}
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
                return {"ok": True, "missing_flagged": 0}
            if action == "complete_run":
                complete_calls.append(payload)
                return {"ok": True}
            return {"ok": True}

        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = AgentConfig(state_db_path=str(Path(tmpdir) / "state.db"), bound_company_id="comp-guid-001")
            tally_client = TallyClient(transport_fn=self._mock_tally_transport)
            api_client = RecoverFlowApiClient("https://example.com/functions/v1", "anon", "rfa_test", http_post_fn=mock_post)
            ckpt_mgr = CheckpointManager(cfg.state_db_path)
            engine = SyncEngine(cfg, tally_client, api_client, ckpt_mgr, logging.getLogger("test_rec_ok"))

            res = engine.run_sync("reconciliation")

            self.assertEqual(res["status"], "completed")
            self.assertFalse(res["reconciliation_failed"])
            self.assertIsNotNone(ckpt_mgr.get_checkpoint("comp-guid-001", "sales_vouchers"))
            self.assertIsNotNone(ckpt_mgr.get_checkpoint("comp-guid-001", "receipt_vouchers"))
            self.assertFalse(hasattr(api_client, "finalize_reconciliation"))

        self.assertEqual(len(reconcile_payloads), 1)
        rp = reconcile_payloads[0]
        self.assertIs(rp.get("scan_complete"), True)
        self.assertTrue(rp.get("checkpoint"))
        self.assertGreater(len(rp.get("seen_invoice_external_ids", [])), 0)
        self.assertGreater(len(rp.get("seen_payment_external_ids", [])), 0)
        self.assertEqual(complete_calls[-1]["status"], "completed")


if __name__ == "__main__":
    unittest.main()
