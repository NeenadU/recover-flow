import json
import os
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from app import main as cli_main
from app.api_client import ApiClientError
from app.checkpoint_manager import CheckpointManager
from app.company_detector import CompanyMismatchError
from app.config import AgentConfig, CredentialStore, StoredCredentials
from app.logger import get_logger
from app.retry_manager import NonRetryableError
from app.sync_engine import SyncEngine
from app.tally_client import TallyClient


COMPANY_ID = "4d846d77-d006-48ca-9e0c-d6835b048b6c"
OTHER_COMPANY_ID = "99999999-8888-4777-8666-555555555555"
COMPANY_NAME = "RecoverFlow Test"
VOUCHER_GUID = f"{COMPANY_ID}-00000009"
LEDGER_GUID = f"{COMPANY_ID}-000000c1"


def _make_companies_xml(company_id: str = COMPANY_ID, company_name: str = COMPANY_NAME) -> str:
    return f"""<ENVELOPE>
  <BODY>
    <DATA>
      <COLLECTION>
        <COMPANY NAME="{company_name}">
          <NAME>{company_name}</NAME>
          <GUID>{company_id}</GUID>
          <STARTINGFROM>20260401</STARTINGFROM>
        </COMPANY>
      </COLLECTION>
    </DATA>
  </BODY>
</ENVELOPE>"""


def _make_sales_voucher_xml(
    guid: str = VOUCHER_GUID,
    voucher_number: str = "4",
    party_name: str = "RF Test Customer 1",
    bill_ref: str = "RF-TEST-INV-002",
    bill_type: str = "New Ref",
    extra_vouchers_xml: str = "",
) -> str:
    bill_block = ""
    if bill_ref:
        bill_block = f"""
          <BILLALLOCATIONS.LIST>
            <NAME>{bill_ref}</NAME>
            <BILLTYPE>{bill_type}</BILLTYPE>
            <AMOUNT>-1.00</AMOUNT>
          </BILLALLOCATIONS.LIST>"""
    return f"""<ENVELOPE>
  <BODY>
    <DATA>
      <COLLECTION>
        <VOUCHER VCHTYPE="Sales">
          <GUID>{guid}</GUID>
          <MASTERID>9</MASTERID>
          <ALTERID>42</ALTERID>
          <VOUCHERNUMBER>{voucher_number}</VOUCHERNUMBER>
          <VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
          <DATE>20261229</DATE>
          <PARTYLEDGERNAME>{party_name}</PARTYLEDGERNAME>
          <AMOUNT>-1.00</AMOUNT>
          <ISCANCELLED>No</ISCANCELLED>
          <ISDELETED>No</ISDELETED>
          <NARRATION>Clean targeted test invoice</NARRATION>
          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>{party_name}</LEDGERNAME>
            <AMOUNT>-1.00</AMOUNT>
            {bill_block}
          </ALLLEDGERENTRIES.LIST>
          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>RF Test Sales</LEDGERNAME>
            <AMOUNT>1.00</AMOUNT>
          </ALLLEDGERENTRIES.LIST>
        </VOUCHER>
        {extra_vouchers_xml}
      </COLLECTION>
    </DATA>
  </BODY>
</ENVELOPE>"""


def _make_ledger_xml(
    name: str = "RF Test Customer 1",
    guid: str = LEDGER_GUID,
    parent: str = "Sundry Debtors",
) -> str:
    return f"""<ENVELOPE>
  <BODY>
    <DATA>
      <COLLECTION>
        <LEDGER NAME="{name}">
          <NAME>{name}</NAME>
          <PARENT>{parent}</PARENT>
          <GUID>{guid}</GUID>
          <CLOSINGBALANCE>-1001.00</CLOSINGBALANCE>
        </LEDGER>
      </COLLECTION>
    </DATA>
  </BODY>
</ENVELOPE>"""


def _make_bills_xml(bill_ref: str = "RF-TEST-INV-002", party_name: str = "RF Test Customer 1") -> str:
    return f"""<ENVELOPE>
  <BODY>
    <DATA>
      <COLLECTION>
        <BILL NAME="{bill_ref}">
          <NAME>{bill_ref}</NAME>
          <PARENT>{party_name}</PARENT>
          <BILLDATE>20261229</BILLDATE>
          <BILLDUE>20270128</BILLDUE>
        </BILL>
      </COLLECTION>
    </DATA>
  </BODY>
</ENVELOPE>"""


class FakeTallyTransport:
    def __init__(self, responses_by_op=None):
        self.requests = []
        self.responses_by_op = responses_by_op or {}

    def __call__(self, url: str, body: str, timeout: int) -> str:
        self.requests.append(body)
        if "<ID>RecoverFlowCompanies</ID>" in body:
            return self.responses_by_op.get("companies", _make_companies_xml())
        if "<ID>RecoverFlowSingleSalesVoucher</ID>" in body:
            return self.responses_by_op.get("sales_voucher", _make_sales_voucher_xml())
        if "<ID>RecoverFlowSingleLedger</ID>" in body:
            return self.responses_by_op.get("ledger", _make_ledger_xml())
        if "<ID>RecoverFlowPartyBills</ID>" in body:
            return self.responses_by_op.get("bills", _make_bills_xml())
        raise AssertionError(f"Unexpected Tally XML request: {body[:200]}")


class FakeRecoverFlowApi:
    def __init__(self, fail_sales_once: bool = False, fail_sales_always: bool = False):
        self.calls = []
        self.pushed_batches = []
        self.reconcile_balance_calls = []
        self.reconcile_missing_calls = []
        self.completed_runs = []
        self.fail_sales_once = fail_sales_once
        self.fail_sales_always = fail_sales_always
        self._sales_attempts = 0
        self._run_seq = 0

    def send_heartbeat(self, machine_info=None):
        self.calls.append(("send_heartbeat", machine_info))
        return {
            "external_company_id": COMPANY_ID,
            "external_company_name": COMPANY_NAME,
        }

    def start_sync_run(self, external_company_id: str, external_company_name: str, sync_type: str = "incremental"):
        self._run_seq += 1
        self.calls.append(("start_sync_run", external_company_id, external_company_name, sync_type))
        return {"sync_log_id": f"sync-log-{self._run_seq}"}

    def push_batch(self, sync_log_id: str, external_company_id: str, entity_type: str, records, checkpoint=None):
        self.calls.append(("push_batch", entity_type, len(records), checkpoint))
        if entity_type == "sales_vouchers":
            self._sales_attempts += 1
            if self.fail_sales_always:
                raise ApiClientError("Simulated persistent 503")
            if self.fail_sales_once and self._sales_attempts == 1:
                raise ApiClientError("Simulated transient 503")
        self.pushed_batches.append({
            "sync_log_id": sync_log_id,
            "external_company_id": external_company_id,
            "entity_type": entity_type,
            "records": records,
            "checkpoint": checkpoint,
        })
        return {"ok": True, "processed": len(records), "created": len(records), "updated": 0, "failed": 0}

    def reconcile_customer_balances(self, **kwargs):
        self.reconcile_balance_calls.append(kwargs)
        raise AssertionError("reconcile_customer_balances must NOT be called during targeted sync")

    def reconcile_missing(self, *args, **kwargs):
        self.reconcile_missing_calls.append((args, kwargs))
        raise AssertionError("reconcile_missing must NOT be called during targeted sync")

    def complete_sync_run(self, sync_log_id: str, status: str = "completed", error_message=None):
        self.completed_runs.append({"sync_log_id": sync_log_id, "status": status, "error_message": error_message})
        return {"ok": True, "connection_status": "connected"}


class TestTargetedSalesVoucherSync(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmpdir.name, "agent_state.db")
        self.log_path = os.path.join(self.tmpdir.name, "agent.log")
        self.checkpoints = CheckpointManager(self.db_path)
        self.checkpoints.set_checkpoint(COMPANY_ID, "ledgers", "2026-12-19")
        self.checkpoints.set_checkpoint(COMPANY_ID, "sales_vouchers", "2026-12-19")
        self.checkpoints.set_checkpoint(COMPANY_ID, "receipt_vouchers", "2026-12-19")
        self.checkpoints.enqueue_failed_batch(
            COMPANY_ID,
            "receipt_vouchers",
            [{"external_id": "unrelated-pending-rcpt"}],
            "previous failure",
        )
        self.cfg = AgentConfig(
            environment="staging",
            api_base_url="https://oxmxzisoysquoabnvlwu.supabase.co/functions/v1",
            supabase_anon_key="anon-key",
            bound_company_id=COMPANY_ID,
            bound_company_name=COMPANY_NAME,
            state_db_path=self.db_path,
            log_file_path=self.log_path,
            max_retries=2,
            retry_base_delay_seconds=0.0,
        )
        self.logger = get_logger("test_targeted_sales", log_file_path=self.log_path)

    def tearDown(self):
        for h in list(self.logger.handlers):
            h.close()
            self.logger.removeHandler(h)
        tally_logger = get_logger("tally_agent")
        for h in list(tally_logger.handlers):
            h.close()
            tally_logger.removeHandler(h)
        self.tmpdir.cleanup()

    def _build_engine(self, transport=None, api=None):
        tc = TallyClient(transport_fn=transport or FakeTallyTransport())
        return SyncEngine(self.cfg, tc, api or FakeRecoverFlowApi(), self.checkpoints, self.logger)

    def test_1_and_2_successful_targeted_sync_and_tally_bill_ref_capture(self):
        transport = FakeTallyTransport()
        api = FakeRecoverFlowApi()
        engine = self._build_engine(transport=transport, api=api)

        result = engine.sync_sales_voucher(VOUCHER_GUID)

        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["voucher_guid"], VOUCHER_GUID)
        self.assertEqual(result["invoice_number"], "4")
        self.assertEqual(result["tally_bill_ref"], "RF-TEST-INV-002")
        self.assertEqual([b["entity_type"] for b in api.pushed_batches], ["ledgers", "sales_vouchers"])
        self.assertEqual(len(api.pushed_batches[0]["records"]), 1)
        self.assertEqual(api.pushed_batches[0]["records"][0]["external_id"], LEDGER_GUID)
        self.assertEqual(len(api.pushed_batches[1]["records"]), 1)
        sales_rec = api.pushed_batches[1]["records"][0]
        self.assertEqual(sales_rec["external_id"], VOUCHER_GUID)
        self.assertEqual(sales_rec["tally_bill_ref"], "RF-TEST-INV-002")
        self.assertEqual(sales_rec["due_date"], "2027-01-28")
        self.assertEqual(api.completed_runs[-1]["status"], "partial")

    def test_3_rejects_missing_or_ambiguous_voucher_or_missing_bill_ref(self):
        engine = self._build_engine()
        with self.assertRaises(ValueError):
            engine.sync_sales_voucher("   ")

        empty_vch_xml = "<ENVELOPE><BODY><DATA><COLLECTION></COLLECTION></DATA></BODY></ENVELOPE>"
        engine_missing = self._build_engine(
            transport=FakeTallyTransport({"sales_voucher": empty_vch_xml})
        )
        with self.assertRaises(NonRetryableError):
            engine_missing.sync_sales_voucher(VOUCHER_GUID)

        dup_vch_xml = _make_sales_voucher_xml(
            extra_vouchers_xml=f"""
            <VOUCHER VCHTYPE="Sales">
              <GUID>{VOUCHER_GUID}</GUID>
              <VOUCHERNUMBER>4</VOUCHERNUMBER>
              <VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
              <DATE>20261229</DATE>
              <PARTYLEDGERNAME>RF Test Customer 1</PARTYLEDGERNAME>
              <AMOUNT>-1.00</AMOUNT>
            </VOUCHER>"""
        )
        engine_dup = self._build_engine(
            transport=FakeTallyTransport({"sales_voucher": dup_vch_xml})
        )
        with self.assertRaises(NonRetryableError):
            engine_dup.sync_sales_voucher(VOUCHER_GUID)

        no_bill_ref_xml = _make_sales_voucher_xml(bill_ref="")
        engine_no_ref = self._build_engine(
            transport=FakeTallyTransport({"sales_voucher": no_bill_ref_xml})
        )
        with self.assertRaises(NonRetryableError):
            engine_no_ref.sync_sales_voucher(VOUCHER_GUID)

    def test_4_rejects_voucher_from_different_company(self):
        api = FakeRecoverFlowApi()
        engine = self._build_engine(api=api)

        other_guid = f"{OTHER_COMPANY_ID}-00000009"
        with self.assertRaises(NonRetryableError):
            engine.sync_sales_voucher(other_guid)
        self.assertEqual(api.pushed_batches, [])

        wrong_active_companies = _make_companies_xml(company_id=OTHER_COMPANY_ID, company_name="Other Co")
        engine_wrong_co = self._build_engine(
            transport=FakeTallyTransport({"companies": wrong_active_companies}),
            api=api,
        )
        with self.assertRaises(CompanyMismatchError):
            engine_wrong_co.sync_sales_voucher(VOUCHER_GUID)
        self.assertEqual(api.pushed_batches, [])

    def test_5_6_7_8_no_receipts_no_balance_reconcile_no_pending_replay_no_checkpoints(self):
        transport = FakeTallyTransport()
        api = FakeRecoverFlowApi()
        engine = self._build_engine(transport=transport, api=api)

        engine.sync_sales_voucher(VOUCHER_GUID)

        # 5. No Receipt Voucher extraction or submission
        self.assertFalse(any("Receipt" in req for req in transport.requests))
        self.assertNotIn("receipt_vouchers", [b["entity_type"] for b in api.pushed_batches])

        # 6. No company-wide balance reconciliation or missing-voucher reconciliation
        self.assertEqual(api.reconcile_balance_calls, [])
        self.assertEqual(api.reconcile_missing_calls, [])

        # 7. Unrelated pending batches remain untouched and un-replayed
        pending = self.checkpoints.list_pending_batches(COMPANY_ID)
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]["entity_type"], "receipt_vouchers")

        # 8. No checkpoint passed to backend and no SQLite checkpoint advancement
        for batch in api.pushed_batches:
            self.assertIsNone(batch["checkpoint"])
        self.assertEqual(self.checkpoints.get_checkpoint(COMPANY_ID, "sales_vouchers"), "2026-12-19")
        self.assertEqual(self.checkpoints.get_checkpoint(COMPANY_ID, "ledgers"), "2026-12-19")
        self.assertEqual(self.checkpoints.get_checkpoint(COMPANY_ID, "receipt_vouchers"), "2026-12-19")

    def test_9_idempotent_repeated_invocation(self):
        api = FakeRecoverFlowApi()
        engine = self._build_engine(api=api)

        res1 = engine.sync_sales_voucher(VOUCHER_GUID)
        res2 = engine.sync_sales_voucher(VOUCHER_GUID)

        self.assertEqual(res1["status"], "completed")
        self.assertEqual(res2["status"], "completed")
        sales_batches = [b for b in api.pushed_batches if b["entity_type"] == "sales_vouchers"]
        self.assertEqual(len(sales_batches), 2)
        self.assertEqual(sales_batches[0]["records"][0]["external_id"], sales_batches[1]["records"][0]["external_id"])
        self.assertEqual(sales_batches[0]["records"][0]["source_hash"], sales_batches[1]["records"][0]["source_hash"])
        self.assertEqual(sales_batches[0]["records"][0]["tally_bill_ref"], sales_batches[1]["records"][0]["tally_bill_ref"])

    def test_10_transient_retry_and_permanent_failure_finalization(self):
        api_retry = FakeRecoverFlowApi(fail_sales_once=True)
        engine_retry = self._build_engine(api=api_retry)
        res = engine_retry.sync_sales_voucher(VOUCHER_GUID)
        self.assertEqual(res["status"], "completed")
        self.assertEqual(len([b for b in api_retry.pushed_batches if b["entity_type"] == "sales_vouchers"]), 1)

        api_fail = FakeRecoverFlowApi(fail_sales_always=True)
        engine_fail = self._build_engine(api=api_fail)
        with self.assertRaises(ApiClientError):
            engine_fail.sync_sales_voucher(VOUCHER_GUID)
        self.assertEqual(api_fail.completed_runs[-1]["status"], "failed")
        # Pending batches must NOT be polluted by targeted sync failures
        pending = self.checkpoints.list_pending_batches(COMPANY_ID)
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]["entity_type"], "receipt_vouchers")

    def test_cli_sync_sales_voucher_dispatches_cleanly(self):
        cfg_path = os.path.join(self.tmpdir.name, "config.json")
        cred_path = os.path.join(self.tmpdir.name, "creds.dat")
        cfg = AgentConfig(
            environment="staging",
            api_base_url="https://oxmxzisoysquoabnvlwu.supabase.co/functions/v1",
            supabase_anon_key="anon-key",
            bound_company_id=COMPANY_ID,
            bound_company_name=COMPANY_NAME,
            state_db_path=self.db_path,
            credentials_path=cred_path,
            log_file_path=self.log_path,
        )
        cfg.save(cfg_path)
        CredentialStore(cred_path).save(
            StoredCredentials(
                agent_id="agent-1",
                business_id="biz-1",
                connection_id="conn-1",
                agent_token="rfa_test_token",
            )
        )

        with patch.object(SyncEngine, "sync_sales_voucher", return_value={"status": "completed", "voucher_guid": VOUCHER_GUID}) as mock_sync:
            rc = cli_main.main(["--config", cfg_path, "sync-sales-voucher", "--voucher-guid", VOUCHER_GUID])
        self.assertEqual(rc, 0)
        mock_sync.assert_called_once_with(voucher_guid=VOUCHER_GUID)


if __name__ == "__main__":
    unittest.main()
