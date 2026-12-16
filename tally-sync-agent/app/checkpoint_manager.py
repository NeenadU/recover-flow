from contextlib import closing
import json
import sqlite3
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional


class CheckpointManager:
    """SQLite-backed local persistence for checkpoints and failed batch retry recovery."""

    def __init__(self, db_path: str = "agent_state.db"):
        self.db_path = db_path
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        return conn

    def _init_db(self) -> None:
        with closing(self._connect()) as conn:
            with conn:
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS checkpoints (
                        company_id TEXT NOT NULL,
                        entity_type TEXT NOT NULL,
                        checkpoint_value TEXT NOT NULL,
                        updated_at TEXT NOT NULL,
                        PRIMARY KEY (company_id, entity_type)
                    )
                    """
                )
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS pending_batches (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        company_id TEXT NOT NULL,
                        entity_type TEXT NOT NULL,
                        payload_json TEXT NOT NULL,
                        attempts INTEGER NOT NULL DEFAULT 0,
                        last_error TEXT,
                        created_at TEXT NOT NULL
                    )
                    """
                )

    def get_checkpoint(self, company_id: str, entity_type: str) -> Optional[str]:
        with closing(self._connect()) as conn:
            row = conn.execute(
                "SELECT checkpoint_value FROM checkpoints WHERE company_id = ? AND entity_type = ?",
                (company_id, entity_type),
            ).fetchone()
            return row["checkpoint_value"] if row else None

    def set_checkpoint(self, company_id: str, entity_type: str, checkpoint_value: str) -> None:
        now = datetime.now(timezone.utc).isoformat()
        with closing(self._connect()) as conn:
            with conn:
                conn.execute(
                    """
                    INSERT INTO checkpoints (company_id, entity_type, checkpoint_value, updated_at)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(company_id, entity_type) DO UPDATE SET
                        checkpoint_value = excluded.checkpoint_value,
                        updated_at = excluded.updated_at
                    """,
                    (company_id, entity_type, checkpoint_value, now),
                )

    def enqueue_failed_batch(self, company_id: str, entity_type: str, records: List[Dict[str, Any]], error_msg: str) -> None:
        now = datetime.now(timezone.utc).isoformat()
        with closing(self._connect()) as conn:
            with conn:
                conn.execute(
                    """
                    INSERT INTO pending_batches (company_id, entity_type, payload_json, attempts, last_error, created_at)
                    VALUES (?, ?, ?, 1, ?, ?)
                    """,
                    (company_id, entity_type, json.dumps(records), error_msg, now),
                )

    def list_pending_batches(self, company_id: str) -> List[Dict[str, Any]]:
        with closing(self._connect()) as conn:
            rows = conn.execute(
                "SELECT id, entity_type, payload_json, attempts, last_error FROM pending_batches WHERE company_id = ? ORDER BY id ASC",
                (company_id,),
            ).fetchall()
            return [
                {
                    "id": r["id"],
                    "entity_type": r["entity_type"],
                    "records": json.loads(r["payload_json"]),
                    "attempts": r["attempts"],
                    "last_error": r["last_error"],
                }
                for r in rows
            ]

    def mark_batch_succeeded(self, batch_id: int) -> None:
        with closing(self._connect()) as conn:
            with conn:
                conn.execute("DELETE FROM pending_batches WHERE id = ?", (batch_id,))

    def increment_batch_attempt(self, batch_id: int, error_msg: str) -> None:
        with closing(self._connect()) as conn:
            with conn:
                conn.execute(
                    "UPDATE pending_batches SET attempts = attempts + 1, last_error = ? WHERE id = ?",
                    (error_msg, batch_id),
                )
