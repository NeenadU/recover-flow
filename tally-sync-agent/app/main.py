import argparse
import json
import platform
import socket
import sys
import time

from . import __version__
from .api_client import RecoverFlowApiClient
from .checkpoint_manager import CheckpointManager
from .company_detector import CompanyDetector
from .config import AgentConfig, ConfigValidationError, CredentialStore, StoredCredentials
from .health_monitor import HealthMonitor
from .logger import get_logger
from .outbound_worker import OutboundReceiptWorker
from .sync_engine import SyncEngine
from .tally_client import TallyClient


def build_machine_info() -> dict:
    return {
        "hostname": socket.gethostname(),
        "os": platform.system(),
        "os_release": platform.release(),
        "python_version": platform.python_version(),
    }


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="RecoverFlow Local TallyPrime Sync Agent")
    parser.add_argument(
        "--config",
        default=None,
        help="Path to environment config file (e.g. config.staging.json, config.production.json, or RECOVERFLOW_AGENT_CONFIG)",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    pair_cmd = sub.add_parser("pair", help="Pair this Windows machine using a RecoverFlow pairing code")
    pair_cmd.add_argument("--code", required=True, help="Single-use pairing code (e.g. RF-A1B2-C3D4)")

    sub.add_parser("test-tally", help="Test local TallyPrime HTTP XML/JSON connectivity")
    sub.add_parser("companies", help="List available TallyPrime companies")
    sync_cmd = sub.add_parser("sync-once", help="Run a single synchronization cycle")
    sync_cmd.add_argument("--type", choices=["initial", "incremental"], default="incremental")
    targeted_cmd = sub.add_parser(
        "sync-sales-voucher",
        help="Targeted inbound sync for a single identified Tally Sales Voucher (by GUID)",
    )
    targeted_cmd.add_argument(
        "--voucher-guid",
        required=True,
        help="Exact Tally Sales Voucher GUID to import",
    )
    out_cmd = sub.add_parser("push-outbound-once", help="Process outbound Receipt Voucher operations once")
    out_cmd.add_argument("--limit", type=int, default=5, help="Maximum outbound operations to claim")
    out_cmd.add_argument(
        "--dry-run",
        action="store_true",
        help="Read-only preflight: verify heartbeat binding, active Tally company, optional snapshot XML, and REMOTEID lookup without importing or mutating backend state",
    )
    out_cmd.add_argument(
        "--snapshot-file",
        default=None,
        help="Optional JSON file containing a payload_snapshot to validate during --dry-run",
    )
    rec_cmd = sub.add_parser(
        "reconcile-dead-letter",
        help="Verify an existing corrected Tally Receipt voucher and reconcile a dead-letter operation",
    )
    rec_cmd.add_argument("--operation-id", required=True, help="Dead-letter operation UUID")
    rec_cmd.add_argument("--snapshot-file", required=True, help="JSON file with expected corrected snapshot")
    rec_cmd.add_argument("--voucher-guid", required=True, help="Expected Tally voucher GUID")
    rec_cmd.add_argument("--master-id", required=True, help="Expected Tally voucher MASTERID")
    rec_cmd.add_argument("--voucher-number", required=True, help="Expected Tally voucher number")
    rec_cmd.add_argument(
        "--reason",
        default="historical_bill_ref_correction",
        help="Reconciliation reason",
    )
    rec_cancel_cmd = sub.add_parser(
        "reconcile-dead-letter-sales-cancel",
        help="Verify an already-cancelled Tally Sales voucher and recover a dead-letter cancellation operation",
    )
    rec_cancel_cmd.add_argument("--operation-id", required=True, help="Dead-letter cancel_sales_voucher operation UUID")
    rec_cancel_cmd.add_argument("--snapshot-file", required=True, help="JSON file with expected cancellation payload_snapshot")
    rec_cancel_cmd.add_argument(
        "--reason",
        default="post_cancel_tally_verification_recovery",
        help="Reconciliation reason",
    )
    sub.add_parser("daemon", help="Run continuous heartbeat & scheduled synchronization")
    sub.add_parser("status", help="Check Tally and RecoverFlow backend health")
    sub.add_parser("disconnect", help="Remove local device credentials")

    args = parser.parse_args(argv)
    try:
        require_backend = args.command in (
            "pair",
            "status",
            "sync-once",
            "sync-sales-voucher",
            "push-outbound-once",
            "reconcile-dead-letter",
            "reconcile-dead-letter-sales-cancel",
            "daemon",
        )
        cfg = AgentConfig.load(args.config, require_file=require_backend)
        cfg.validate(require_backend=require_backend)
    except ConfigValidationError as exc:
        print(f"Configuration error: {exc}", file=sys.stderr)
        return 1

    logger = get_logger("tally_agent", log_file_path=cfg.log_file_path)
    cred_store = CredentialStore(cfg.credentials_path)
    tally_client = TallyClient(
        host=cfg.tally_host,
        port=cfg.tally_port,
        protocol=cfg.tally_protocol,
        timeout_seconds=cfg.tally_timeout_seconds,
    )

    if args.command == "test-tally":
        res = tally_client.test_connection()
        print(json.dumps(res, indent=2))
        return 0

    if args.command == "companies":
        detector = CompanyDetector(tally_client)
        companies = [c.to_dict() for c in detector.list_companies()]
        print(json.dumps(companies, indent=2))
        return 0

    if args.command == "disconnect":
        cred_store.clear()
        logger.info("Local device credentials cleared.")
        print("Disconnected locally. Also revoke the agent in RecoverFlow Settings -> Integrations if needed.")
        return 0

    if args.command == "pair":
        api = RecoverFlowApiClient(cfg.api_base_url, cfg.supabase_anon_key)
        resp = api.exchange_pairing_code(
            pairing_code=args.code,
            agent_name=cfg.agent_name,
            agent_version=__version__,
            machine_info=build_machine_info(),
        )
        creds = StoredCredentials(
            agent_id=resp["agent_id"],
            business_id=resp["business_id"],
            connection_id=resp["connection_id"],
            agent_token=resp["agent_token"],
        )
        cred_store.save(creds)
        logger.info("Paired successfully with RecoverFlow.")
        print(json.dumps({"paired": True, "agent_id": creds.agent_id, "business_id": creds.business_id}, indent=2))
        return 0

    creds = cred_store.load()
    if not creds:
        print("Error: Agent is not paired. Run 'python -m app.main pair --code RF-XXXX-XXXX' first.", file=sys.stderr)
        return 1

    api = RecoverFlowApiClient(cfg.api_base_url, cfg.supabase_anon_key, agent_token=creds.agent_token)

    if args.command == "status":
        monitor = HealthMonitor(tally_client, api, cfg.bound_company_id, cfg.bound_company_name)
        print(json.dumps(monitor.check().to_dict(), indent=2))
        return 0

    checkpoints = CheckpointManager(cfg.state_db_path)
    engine = SyncEngine(cfg, tally_client, api, checkpoints, logger)

    if args.command == "sync-once":
        summary = engine.run_sync(sync_type=args.type)
        print(json.dumps(summary, indent=2))
        return 0

    if args.command == "sync-sales-voucher":
        summary = engine.sync_sales_voucher(voucher_guid=args.voucher_guid)
        print(json.dumps(summary, indent=2))
        return 0

    outbound_worker = OutboundReceiptWorker(cfg, tally_client, api, logger)

    if args.command == "push-outbound-once":
        if args.dry_run:
            snapshot = None
            if args.snapshot_file:
                with open(args.snapshot_file, "r", encoding="utf-8") as fh:
                    snapshot = json.load(fh)
            summary = outbound_worker.dry_run(snapshot=snapshot)
        else:
            summary = outbound_worker.run_once(limit=args.limit)
        print(json.dumps(summary, indent=2))
        return 0

    if args.command == "reconcile-dead-letter":
        with open(args.snapshot_file, "r", encoding="utf-8") as fh:
            snapshot = json.load(fh)
        result = outbound_worker.reconcile_dead_letter_operation(
            operation_id=args.operation_id,
            snapshot=snapshot,
            expected_voucher_guid=args.voucher_guid,
            expected_master_id=args.master_id,
            expected_voucher_number=args.voucher_number,
            reconciliation_reason=args.reason,
        )
        print(json.dumps(result, indent=2))
        return 0 if result.get("reconciled") else 1

    if args.command == "reconcile-dead-letter-sales-cancel":
        with open(args.snapshot_file, "r", encoding="utf-8") as fh:
            snapshot = json.load(fh)
        result = outbound_worker.reconcile_dead_letter_sales_cancel(
            operation_id=args.operation_id,
            snapshot=snapshot,
            reconciliation_reason=args.reason,
        )
        print(json.dumps(result, indent=2))
        return 0 if result.get("reconciled") else 1

    if args.command == "daemon":
        logger.info("Starting TallyPrime sync daemon...")
        last_sync_at = 0.0
        last_seen_sync_request = None
        while True:
            try:
                hb = api.send_heartbeat(build_machine_info())
                if hb.get("external_company_id") and not cfg.bound_company_id:
                    cfg.bound_company_id = hb["external_company_id"]
                    cfg.bound_company_name = hb.get("external_company_name") or ""

                sync_requested = hb.get("sync_requested_at")
                should_sync = (time.time() - last_sync_at >= cfg.sync_interval_seconds) or (
                    sync_requested and sync_requested != last_seen_sync_request
                )
                if should_sync:
                    last_seen_sync_request = sync_requested
                    result = engine.run_sync(sync_type="incremental")
                    last_sync_at = time.time()
                    logger.info(f"Sync cycle completed: {result.get('status')}")

                if cfg.bound_company_id:
                    try:
                        out_res = outbound_worker.run_once()
                        if out_res.get("claimed", 0) > 0:
                            logger.info(f"Outbound cycle completed: {out_res.get('status')} (succeeded={out_res.get('succeeded', 0)})")
                    except Exception as out_exc:
                        logger.warning(f"Outbound cycle error (inbound unaffected): {out_exc}")
            except Exception as exc:
                logger.error(f"Daemon cycle error: {exc}")
            time.sleep(cfg.heartbeat_interval_seconds)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
