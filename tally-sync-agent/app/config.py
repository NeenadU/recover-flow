import base64
import ctypes
import ctypes.wintypes
import json
import os
import stat
from dataclasses import dataclass, field, asdict
from pathlib import Path
from typing import List, Optional


@dataclass
class AgentConfig:
    api_base_url: str = "https://xboxpmihpscndexsxytq.supabase.co/functions/v1"
    supabase_anon_key: str = ""
    tally_host: str = "localhost"
    tally_port: int = 9000
    tally_protocol: str = "xml"  # "xml" or "json"
    tally_timeout_seconds: int = 30
    customer_ledger_groups: List[str] = field(default_factory=lambda: ["Sundry Debtors"])
    agent_name: str = "Windows TallyPrime Agent"
    sync_interval_seconds: int = 300
    heartbeat_interval_seconds: int = 60
    batch_size: int = 50
    overlap_days: int = 7
    max_retries: int = 4
    retry_base_delay_seconds: float = 2.0
    state_db_path: str = "agent_state.db"
    credentials_path: str = ".credentials.dat"
    log_file_path: str = "tally_agent.log"
    bound_company_id: str = ""
    bound_company_name: str = ""

    @property
    def tally_url(self) -> str:
        return f"http://{self.tally_host}:{self.tally_port}"

    @classmethod
    def load(cls, path: str = "config.json") -> "AgentConfig":
        cfg_path = Path(path)
        if not cfg_path.exists():
            return cls()
        data = json.loads(cfg_path.read_text(encoding="utf-8"))
        valid_fields = {f for f in cls.__dataclass_fields__}
        filtered = {k: v for k, v in data.items() if k in valid_fields}
        return cls(**filtered)

    def save(self, path: str = "config.json") -> None:
        Path(path).write_text(json.dumps(asdict(self), indent=2), encoding="utf-8")


@dataclass
class StoredCredentials:
    agent_id: str
    business_id: str
    connection_id: str
    agent_token: str


class _DataBlob(ctypes.Structure):
    _fields_ = [
        ("cbData", ctypes.wintypes.DWORD),
        ("pbData", ctypes.POINTER(ctypes.c_char)),
    ]


def _dpapi_protect(raw_bytes: bytes) -> bytes:
    if os.name != "nt":
        raise RuntimeError("DPAPI only available on Windows")
    crypt32 = ctypes.windll.crypt32
    kernel32 = ctypes.windll.kernel32
    blob_in = _DataBlob(len(raw_bytes), ctypes.create_string_buffer(raw_bytes, len(raw_bytes)))
    blob_out = _DataBlob()
    if not crypt32.CryptProtectData(ctypes.byref(blob_in), "RecoverFlowTallyAgent", None, None, None, 0, ctypes.byref(blob_out)):
        raise ctypes.WinError()
    try:
        return ctypes.string_at(blob_out.pbData, blob_out.cbData)
    finally:
        kernel32.LocalFree(blob_out.pbData)


def _dpapi_unprotect(enc_bytes: bytes) -> bytes:
    if os.name != "nt":
        raise RuntimeError("DPAPI only available on Windows")
    crypt32 = ctypes.windll.crypt32
    kernel32 = ctypes.windll.kernel32
    blob_in = _DataBlob(len(enc_bytes), ctypes.create_string_buffer(enc_bytes, len(enc_bytes)))
    blob_out = _DataBlob()
    if not crypt32.CryptUnprotectData(ctypes.byref(blob_in), None, None, None, None, 0, ctypes.byref(blob_out)):
        raise ctypes.WinError()
    try:
        return ctypes.string_at(blob_out.pbData, blob_out.cbData)
    finally:
        kernel32.LocalFree(blob_out.pbData)


class CredentialStore:
    """Stores scoped device credentials using Windows DPAPI encryption (with owner-only file fallback)."""

    def __init__(self, path: str = ".credentials.dat"):
        self.path = Path(path)

    def save(self, creds: StoredCredentials) -> None:
        raw = json.dumps(asdict(creds)).encode("utf-8")
        if os.name == "nt":
            protected = _dpapi_protect(raw)
            envelope = {"scheme": "dpapi", "payload": base64.b64encode(protected).decode("ascii")}
        else:
            envelope = {"scheme": "b64_restricted", "payload": base64.b64encode(raw).decode("ascii")}
        self.path.write_text(json.dumps(envelope), encoding="utf-8")
        try:
            os.chmod(self.path, stat.S_IRUSR | stat.S_IWUSR)
        except OSError:
            pass

    def load(self) -> Optional[StoredCredentials]:
        if not self.path.exists():
            return None
        envelope = json.loads(self.path.read_text(encoding="utf-8"))
        scheme = envelope.get("scheme")
        raw_payload = base64.b64decode(envelope["payload"])
        if scheme == "dpapi":
            raw = _dpapi_unprotect(raw_payload)
        else:
            raw = raw_payload
        data = json.loads(raw.decode("utf-8"))
        return StoredCredentials(**data)

    def clear(self) -> None:
        if self.path.exists():
            self.path.unlink()
