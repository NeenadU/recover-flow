import io
import unittest
import urllib.error
from unittest.mock import patch

from app.api_client import ApiClientError, RecoverFlowApiClient
from app.retry_manager import NonRetryableError, RetryManager
from app.sync_engine import (
    _customer_balance_batches,
    _retry_customer_balance_batch,
)


class CustomerBalanceApiContractTests(unittest.TestCase):
    def test_reconcile_customer_balances_uses_authenticated_tally_sync_action(self):
        captured = {}

        def mock_post(url, headers, payload, timeout):
            captured.update(url=url, headers=headers, payload=payload, timeout=timeout)
            return {
                "ok": True,
                "processed": 1,
                "matched": 1,
                "mismatched": 0,
                "resolved": 0,
                "failed": 0,
                "errors": [],
                "reconciliation_completed": True,
            }

        client = RecoverFlowApiClient(
            "https://example.test/functions/v1",
            "anon-key",
            "agent-token",
            http_post_fn=mock_post,
        )
        records = [{
            "external_id": "ledger-guid-1",
            "name": "Test Customer",
            "closing_balance": 1250.0,
            "closing_direction": "debit",
        }]

        result = client.reconcile_customer_balances("sync-log-1", "company-1", records)

        self.assertTrue(result["ok"])
        self.assertEqual(captured["url"], "https://example.test/functions/v1/tally-sync")
        self.assertEqual(captured["headers"]["Authorization"], "Bearer agent-token")
        self.assertEqual(captured["payload"], {
            "action": "reconcile_customer_balances",
            "sync_log_id": "sync-log-1",
            "external_company_id": "company-1",
            "records": records,
            "final_batch": True,
        })

    def test_reconciliation_validation_http_errors_are_not_retried(self):
        client = RecoverFlowApiClient(
            "https://example.test/functions/v1",
            "anon-key",
            "agent-token",
        )

        for status in (400, 401, 403, 404, 409, 413, 415, 422):
            error = urllib.error.HTTPError(
                "https://example.test/functions/v1/tally-sync",
                status,
                "Rejected",
                None,
                io.BytesIO(b'{"error":"permanent request failure"}'),
            )
            with self.subTest(status=status):
                with patch("app.api_client.urllib.request.urlopen", side_effect=error):
                    with self.assertRaises(NonRetryableError):
                        client.reconcile_customer_balances(
                            "sync-log-1",
                            "company-1",
                            [],
                        )

    def test_reconciliation_http_server_errors_remain_retryable(self):
        client = RecoverFlowApiClient(
            "https://example.test/functions/v1",
            "anon-key",
            "agent-token",
        )
        error = urllib.error.HTTPError(
            "https://example.test/functions/v1/tally-sync",
            500,
            "Server error",
            None,
            io.BytesIO(b'{"error":"temporary failure"}'),
        )

        with patch("app.api_client.urllib.request.urlopen", side_effect=error):
            with self.assertRaises(ApiClientError):
                client.reconcile_customer_balances("sync-log-1", "company-1", [])


class CustomerBalanceRetryTests(unittest.TestCase):
    def setUp(self):
        self.retry_manager = RetryManager(
            max_retries=2,
            base_delay_seconds=0,
            sleep_fn=lambda _: None,
        )

    @staticmethod
    def response(
        *,
        ok=True,
        processed=1,
        matched=1,
        mismatched=0,
        resolved=0,
        failed=0,
        errors=None,
        reconciliation_completed=False,
    ):
        return {
            "ok": ok,
            "processed": processed,
            "matched": matched,
            "mismatched": mismatched,
            "resolved": resolved,
            "failed": failed,
            "errors": [] if errors is None else errors,
            "reconciliation_completed": reconciliation_completed,
        }

    def test_successful_non_final_batch_requires_false_completion(self):
        response = self.response(reconciliation_completed=False)

        result = _retry_customer_balance_batch(
            lambda: response,
            self.retry_manager,
            logger=None,
            operation_name="balance-reconciliation",
            final_batch=False,
        )

        self.assertIs(result["ok"], True)
        self.assertIs(result["reconciliation_completed"], False)

    def test_successful_final_batch_requires_completion_confirmation(self):
        response = self.response(reconciliation_completed=True)

        result = _retry_customer_balance_batch(
            lambda: response,
            self.retry_manager,
            logger=None,
            operation_name="balance-reconciliation",
            final_batch=True,
        )

        self.assertIs(result["ok"], True)
        self.assertIs(result["reconciliation_completed"], True)

    def test_transient_application_failure_retries_then_succeeds(self):
        attempts = {"count": 0}
        responses = [
            self.response(
                ok=False,
                processed=0,
                matched=0,
                failed=1,
                errors=[{
                    "code": "TRANSIENT_PROCESSING_ERROR",
                    "message": "Temporary database failure",
                }],
            ),
            self.response(reconciliation_completed=True),
        ]

        def reconcile_call():
            attempts["count"] += 1
            return responses.pop(0)

        response = _retry_customer_balance_batch(
            reconcile_call,
            self.retry_manager,
            logger=None,
            operation_name="balance-reconciliation",
            final_batch=True,
        )

        self.assertEqual(attempts["count"], 2)
        self.assertIs(response["reconciliation_completed"], True)

    def test_each_permanent_application_error_code_is_not_retried(self):
        permanent_codes = (
            "INVALID_REQUEST",
            "INVALID_RECORD",
            "BALANCE_NOT_REGISTERED",
            "BALANCE_RECORD_MISMATCH",
            "CUSTOMER_MAPPING_MISSING",
            "CUSTOMER_MAPPING_CHANGED",
            "CUSTOMER_NOT_FOUND",
            "RECONCILIATION_INCOMPLETE",
            "SYNC_RUN_NOT_ACTIVE",
            "ENTITY_BATCH_FAILED",
            "TALLY_COMPANY_UNBOUND",
            "TALLY_COMPANY_MISMATCH",
        )

        for code in permanent_codes:
            attempts = {"count": 0}

            def reconcile_call():
                attempts["count"] += 1
                return self.response(
                    ok=False,
                    processed=0,
                    matched=0,
                    failed=1,
                    errors=[{"code": code, "message": "Safe explanatory message"}],
                )

            with self.subTest(code=code):
                with self.assertRaises(NonRetryableError):
                    _retry_customer_balance_batch(
                        reconcile_call,
                        self.retry_manager,
                        logger=None,
                        operation_name="balance-reconciliation",
                        final_batch=True,
                    )

                self.assertEqual(attempts["count"], 1)

    def test_application_failures_raise_after_retries_are_exhausted(self):
        attempts = {"count": 0}

        def reconcile_call():
            attempts["count"] += 1
            return self.response(
                ok=False,
                processed=0,
                matched=0,
                failed=1,
                errors=[{
                    "code": "TRANSIENT_FINALIZATION_ERROR",
                    "message": "Temporary database failure",
                }],
            )

        with self.assertRaises(ApiClientError):
            _retry_customer_balance_batch(
                reconcile_call,
                self.retry_manager,
                logger=None,
                operation_name="balance-reconciliation",
                final_batch=True,
            )

        self.assertEqual(attempts["count"], 3)

    def test_final_batch_requires_server_completion_confirmation(self):
        attempts = {"count": 0}

        def reconcile_call():
            attempts["count"] += 1
            response = self.response()
            del response["reconciliation_completed"]
            return response

        with self.assertRaises(NonRetryableError):
            _retry_customer_balance_batch(
                reconcile_call,
                self.retry_manager,
                logger=None,
                operation_name="balance-reconciliation",
                final_batch=True,
            )

        self.assertEqual(attempts["count"], 1)

    def test_malformed_and_unknown_error_responses_are_not_retried(self):
        responses = (
            None,
            {"ok": True},
            self.response(
                ok=False,
                processed=0,
                matched=0,
                failed=1,
                errors=[{"message": "missing code"}],
            ),
            self.response(
                ok=False,
                processed=0,
                matched=0,
                failed=1,
                errors=[{"code": "UNRECOGNIZED_CODE", "message": "unknown"}],
            ),
        )

        for response in responses:
            attempts = {"count": 0}

            def reconcile_call():
                attempts["count"] += 1
                return response

            with self.subTest(response=response):
                with self.assertRaises(NonRetryableError):
                    _retry_customer_balance_batch(
                        reconcile_call,
                        self.retry_manager,
                        logger=None,
                        operation_name="balance-reconciliation",
                        final_batch=True,
                    )

                self.assertEqual(attempts["count"], 1)


class CustomerBalanceBatchingTests(unittest.TestCase):
    def test_batch_boundaries_preserve_records_and_mark_only_last_batch_final(self):
        cases = (
            (0, [0], [True]),
            (1, [1], [True]),
            (500, [500], [True]),
            (501, [500, 1], [False, True]),
            (1000, [500, 500], [False, True]),
            (1001, [500, 500, 1], [False, False, True]),
        )

        for record_count, expected_sizes, expected_final_flags in cases:
            with self.subTest(record_count=record_count):
                records = [{"external_id": str(index)} for index in range(record_count)]
                batches = _customer_balance_batches(records, configured_batch_size=1000)

                self.assertEqual(
                    [len(batch) for batch, _ in batches],
                    expected_sizes,
                )
                self.assertEqual(
                    [is_final for _, is_final in batches],
                    expected_final_flags,
                )
                self.assertEqual(
                    [record for batch, _ in batches for record in batch],
                    records,
                )
                self.assertTrue(all(len(batch) <= 500 for batch, _ in batches))


if __name__ == "__main__":
    unittest.main()
