import json
import logging
import re
from datetime import datetime, timezone
from logging.handlers import RotatingFileHandler
from typing import Optional


class SecretRedactingFilter(logging.Filter):
    """Redacts device tokens, Bearer headers, and pairing codes from log records."""

    _PATTERNS = [
        (re.compile(r"(Bearer\s+)[A-Za-z0-9._-]+", re.IGNORECASE), r"\1[REDACTED]"),
        (re.compile(r"\brfa_[a-f0-9]{8,}\b", re.IGNORECASE), "rfa_[REDACTED]"),
        (re.compile(r"\bsb_(?:publishable|secret)_[A-Za-z0-9_-]+\b", re.IGNORECASE), "sb_[REDACTED]"),
        (re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b"), "[REDACTED_JWT]"),
        (re.compile(r"\bRF-[A-F0-9]{4}-[A-F0-9]{4}\b", re.IGNORECASE), "RF-****-****"),
    ]

    def filter(self, record: logging.LogRecord) -> bool:
        msg = record.getMessage()
        for pattern, replacement in self._PATTERNS:
            msg = pattern.sub(replacement, msg)
        record.msg = msg
        record.args = ()
        return True


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        payload = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "level": record.levelname,
            "logger": record.name,
            "message": record.getMessage(),
        }
        if record.exc_info:
            payload["exception"] = self.formatException(record.exc_info)
        return json.dumps(payload)


def get_logger(name: str = "tally_agent", log_file_path: Optional[str] = None, level: int = logging.INFO) -> logging.Logger:
    logger = logging.getLogger(name)
    if logger.handlers:
        return logger

    logger.setLevel(level)
    redactor = SecretRedactingFilter()

    console = logging.StreamHandler()
    console.setFormatter(JsonFormatter())
    console.addFilter(redactor)
    logger.addHandler(console)

    if log_file_path:
        fh = RotatingFileHandler(log_file_path, maxBytes=2_000_000, backupCount=3, encoding="utf-8")
        fh.setFormatter(JsonFormatter())
        fh.addFilter(redactor)
        logger.addHandler(fh)

    logger.propagate = False
    return logger
