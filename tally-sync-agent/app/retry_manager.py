import random
import time
from typing import Callable, Tuple, Type, TypeVar

T = TypeVar("T")


class NonRetryableError(Exception):
    """Error that should abort retries immediately (e.g., 401/403 revoked credential or company mismatch)."""


class RetryManager:
    def __init__(self, max_retries: int = 4, base_delay_seconds: float = 2.0, sleep_fn: Callable[[float], None] = time.sleep):
        self.max_retries = max_retries
        self.base_delay_seconds = base_delay_seconds
        self.sleep_fn = sleep_fn

    def execute(
        self,
        fn: Callable[[], T],
        retry_exceptions: Tuple[Type[BaseException], ...] = (Exception,),
        logger=None,
        operation_name: str = "operation",
    ) -> T:
        attempt = 0
        while True:
            try:
                return fn()
            except NonRetryableError:
                raise
            except retry_exceptions as exc:
                attempt += 1
                if attempt > self.max_retries:
                    raise
                delay = self.base_delay_seconds * (2 ** (attempt - 1))
                jitter = random.uniform(0, 0.25 * delay)
                wait = delay + jitter
                if logger:
                    logger.warning(
                        f"{operation_name} failed (attempt {attempt}/{self.max_retries}): {exc}. Retrying in {wait:.2f}s"
                    )
                self.sleep_fn(wait)
