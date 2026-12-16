import base64
import ctypes
import ctypes.wintypes
import json
import os
import stat
from dataclasses import dataclass, field, asdict
from pathlib import Path
from typing import List, Optional


from urllib.parse import urlparse


class ConfigValidationError(ValueError):
    """Raised when the agent configuration is missing or invalid."""


@dataclass
class AgentConfig:
    environment: str = "production"
    api_base_url: str = ""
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

    def validate(self, require_backend: bool = True) -> None:
        errors: List[str] = []

        if not self.tally_host or not str(self.tally_host).strip():
            errors.append("tally_host must not be empty.")
        if not isinstance(self.tally_port, int) or self.tally_port < 1 or self.tally_port > 65535:
            errors.append("tally_port must be an integer between 1 and 65535.")
        if self.tally_protocol not in ("xml", "json"):
            errors.append("tally_protocol must be 'xml' or 'json'.")
        if self.batch_size < 1:
            errors.append("batch_size must be at least 1.")

        if require_backend:
            url = (self.api_base_url or "").strip()
            anon = (self.supabase_anon_key or "").strip()
            if not url or "your-project-ref" in url:
                errors.append("api_base_url is missing or still uses the example placeholder.")
            else:
                parsed = urlparse(url)
                is_local = parsed.hostname in ("localhost", "127.0.0.1")
                if parsed.scheme != "https" and not (is_local and parsed.scheme == "http"):
                    errors.append("api_base_url must use https:// (http:// allowed only for localhost).")

            if not anon or "your-supabase-anon-key" in anon:
                errors.append("supabase_anon_key is missing or still uses the example placeholder.")
            elif anon.startswith("sb_secret_"):
                errors.append("supabase_anon_key must not contain a Supabase secret/service_role key.")
            elif len(anon.split(".")) == 3:
                try:
                    payload_b64 = anon.split(".")[1]
                    payload_b64 += "=" * (-len(payload_b64) % 4)
                    claims = json.loads(base64.urlsafe_b64decode(payload_b64).decode("utf-8"))
                    if claims.get("role") == "service_role":
                        errors.append("supabase_anon_key must not contain a Supabase service_role JWT.")
                except Exception:
                    pass

        if errors:
            raise ConfigValidationError("; ".join(errors))

    @classmethod
    def load(cls, path: Optional[str] = None, require_file: bool = False) -> "AgentConfig":
        resolved_path = path or os.environ.get("RECOVERFLOW_AGENT_CONFIG") or "config.json"
        cfg_path = Path(resolved_path)
        if not cfg_path.exists():
            if require_file:
                raise ConfigValidationError(
                    f"Configuration file not found: {resolved_path}. Copy config.example.json to config.staging.json or config.production.json."
                )
            cfg = cls()
        else:
            data = json.loads(cfg_path.read_text(encoding="utf-8"))
            valid_fields = {f for f in cls.__dataclass_fields__}
            filtered = {k: v for k, v in data.items() if k in valid_fields}
            cfg = cls(**filtered)

        # Allow environment variable overrides without writing secrets to disk
        if os.environ.get("RECOVERFLOW_API_BASE_URL"):
            cfg.api_base_url = os.environ["RECOVERFLOW_API_BASE_URL"].strip()
        if os.environ.get("RECOVERFLOW_SUPABASE_ANON_KEY"):
            cfg.supabase_anon_key = os.environ["RECOVERFLOW_SUPABASE_ANON_KEY"].strip()
        if os.environ.get("RECOVERFLOW_AGENT_ENV"):
            cfg.environment = os.environ["RECOVERFLOW_AGENT_ENV"].strip()
        return cfg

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
