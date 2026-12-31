import copy
import json
import os
import unittest
from datetime import UTC
from pathlib import Path
from unittest.mock import MagicMock, patch
from urllib.error import HTTPError

import handler
from botocore.exceptions import (
    ClientError,
    ConnectTimeoutError,
    EndpointConnectionError,
    NoCredentialsError,
    ReadTimeoutError,
)

FIXTURES = Path(__file__).resolve().parents[3] / "aws/sprint4/contracts/fixtures"
JOB = json.loads((FIXTURES / "notification-job.valid.json").read_text())
CACHED = json.loads((FIXTURES / "notification-outcome.valid.json").read_text())
ID = JOB["payload"]["notificationId"]
EVENT = JOB["payload"]["eventId"]
ATTEMPT = CACHED["payload"]["attemptId"]
TOPIC = "arn:aws:sns:ap-southeast-1:123456789012:argusai-dev-incident-email"
PREFIX = "[ArgusAI][DEV]"
PHONE = "+12025550101"
SOURCE_PHONE = "+12025550102"


class SenderTests(unittest.TestCase):
    def setUp(self):
        self.job = copy.deepcopy(JOB)
        self.delivery = {
            "channel": "SNS_EMAIL",
            "recipientRef": "owner",
            "topicArn": TOPIC,
            "message": f"{PREFIX} Incident",
            "subject": f"{PREFIX} Alarm",
        }
        self.claim = {
            "notificationId": ID,
            "disposition": "CLAIMED",
            "attemptId": ATTEMPT,
            "leaseUntil": "2099-01-01T00:00:00Z",
            "mode": "REAL",
            "delivery": self.delivery,
        }
        self.cached = None
        self.trace = []
        self.sqs = MagicMock()
        self.sns = MagicMock()
        self.sesv2 = MagicMock()
        self.connect = MagicMock()
        self.sqs.send_message.side_effect = self.send
        self.sns.publish.return_value = {"MessageId": "provider-42"}
        self.sesv2.send_email.return_value = {"MessageId": "ses-42"}
        self.sesv2.get_suppressed_destination.side_effect = ClientError(
            {"Error": {"Code": "NotFoundException", "Message": "not suppressed"}},
            "GetSuppressedDestination",
        )
        self.connect.start_outbound_voice_contact.return_value = {
            "ContactId": "call-42"
        }
        self.start_patch(
            patch.dict(
                os.environ,
                {
                    "APP_ENV": "dev",
                    "AWS_REGION": "ap-southeast-1",
                    "SENDER_DRY_RUN": "false",
                    "SNS_TOPIC_ARN": TOPIC,
                    "APPLICATION_RESULTS_QUEUE_URL": "https://sqs.example/results",
                    "INTERNAL_API_BASE_URL": "https://example.com/api/v1",
                    "INTERNAL_SERVICE_TOKEN": "x" * 32,
                },
                clear=True,
            )
        )
        self.api_mock = self.start_patch(
            patch.object(handler, "backend", side_effect=self.api)
        )
        self.client = self.start_patch(
            patch.object(
                handler,
                "client",
                side_effect={
                    "sns": self.sns,
                    "sesv2": self.sesv2,
                    "sqs": self.sqs,
                    "connect": self.connect,
                }.__getitem__,
            )
        )

    def start_patch(self, patcher):
        self.addCleanup(patcher.stop)
        return patcher.start()

    def api(self, path, *, method="GET", data=None):
        base = f"/internal/notifications/{ID}"
        self.trace.append(method)
        if method == "GET":
            self.assertEqual(path, base)
            return {"envelope": self.job, "cached_result": self.cached}
        if method == "POST":
            self.assertEqual(path, base + "/claim")
            self.assertEqual(
                data,
                {
                    "schemaVersion": 1,
                    "claimId": ID,
                    "eventId": EVENT,
                    "expectedEventVersion": 3,
                },
            )
            return self.claim
        self.assertEqual(path, base + "/result")
        self.cached = copy.deepcopy(data)
        return self.cached

    def send(self, **arguments):
        self.trace.append("SQS")
        self.assertEqual(json.loads(arguments["MessageBody"]), self.cached)

    def personal_email(self):
        email = "caregiver@example.test"
        prefix = TOPIC + "-user-"
        os.environ["SNS_EMAIL_TOPIC_PREFIX_ARN"] = prefix
        topic = prefix + "96af2868-7871-4101-98ec-6596d102fed4"
        self.delivery.update(topicArn=topic, destination=email)
        return {
            "TopicArn": topic,
            "Protocol": "email",
            "Endpoint": email,
            "SubscriptionArn": topic + ":confirmed",
        }

    def test_personal_email_checks_the_only_confirmed_recipient_before_publishing(self):
        subscription = self.personal_email()
        self.sns.list_subscriptions_by_topic.return_value = {
            "Subscriptions": [subscription]
        }
        self.assert_outcome("PROVIDER_ACCEPTED", True, "provider-42")
        self.sns.publish.assert_called_once()
        self.assertEqual(
            self.sns.publish.call_args.kwargs["TopicArn"], subscription["TopicArn"]
        )

    def test_personal_email_rejects_extra_subscription(self):
        subscription = self.personal_email()
        self.sns.list_subscriptions_by_topic.return_value = {
            "Subscriptions": [
                subscription,
                dict(subscription, Endpoint="foreign@example.test"),
            ]
        }
        self.assert_outcome("FAILED", False, reason="BLOCKED_PROVIDER")
        self.sns.publish.assert_not_called()

    def test_personal_email_never_authorizes_another_environment(self):
        self.personal_email()
        self.delivery["topicArn"] = self.delivery["topicArn"].replace(
            "argusai-dev-", "argusai-production-"
        )
        self.assert_outcome("FAILED", False, reason="BLOCKED_PROVIDER")
        self.sns.list_subscriptions_by_topic.assert_not_called()
        self.sns.publish.assert_not_called()

    def test_personal_email_rejects_missing_destination(self):
        self.personal_email()
        self.delivery["destination"] = ""
        self.assert_outcome("FAILED", False, reason="BLOCKED_PROVIDER")
        self.sns.list_subscriptions_by_topic.assert_not_called()
        self.sns.publish.assert_not_called()

    def test_personal_email_respects_lambda_time_budget_before_subscription_check(self):
        self.personal_email()
        context = MagicMock()
        context.get_remaining_time_in_millis.side_effect = [
            30_000,
            26_000,
            15_000,
            11_000,
            9_000,
        ]
        self.assertEqual(
            self.run_batch(self.job, context=context), {"batchItemFailures": []}
        )
        self.assertEqual(self.trace, ["GET", "POST", "PUT", "SQS"])
        self.sns.list_subscriptions_by_topic.assert_not_called()
        self.sns.publish.assert_not_called()
        self.assertEqual(self.cached["payload"]["status"], "FAILED")
        self.assertFalse(self.cached["payload"]["providerCalled"])
        self.assertEqual(self.cached["payload"]["reason"], "LAMBDA_TIME_BUDGET")

    def run_batch(self, *messages, context=None):
        records = [
            {"messageId": str(i), "body": json.dumps(m)} for i, m in enumerate(messages)
        ]
        return handler.lambda_handler({"Records": records}, context)

    def assert_outcome(self, status, called, provider_id=None, reason=None):
        self.assertEqual(self.run_batch(self.job), {"batchItemFailures": []})
        self.assertEqual(self.trace, ["GET", "POST", "PUT", "SQS"])
        outcome = self.cached["payload"]
        self.assertEqual(outcome["status"], status)
        self.assertEqual(outcome["providerCalled"], called)
        self.assertEqual(outcome["providerId"], provider_id)
        self.assertEqual(outcome["reason"], reason)
        self.assertEqual(outcome["attemptId"], ATTEMPT)

    def test_cached_result_is_republished_unchanged_without_new_claim(self):
        self.cached = copy.deepcopy(CACHED)
        self.assertEqual(self.run_batch(self.job), {"batchItemFailures": []})
        self.assertEqual(self.trace, ["GET", "SQS"])
        self.sns.publish.assert_not_called()

    def test_backend_dry_run_ignores_enabled_worker(self):
        self.claim["mode"] = "DRY_RUN"
        self.assert_outcome("DRY_RUN", False, reason="LAB_DRY_RUN")
        self.client.assert_called_once_with("sqs")

    def test_backend_blocked_dry_run_reports_reason(self):
        self.claim.update(mode="DRY_RUN", reason="BLOCKED_PROVIDER")
        self.assert_outcome("DRY_RUN", False, reason="BLOCKED_PROVIDER")
        self.client.assert_called_once_with("sqs")

    def test_lambda_defaults_to_dry_run(self):
        del os.environ["SENDER_DRY_RUN"]
        self.assert_outcome("DRY_RUN", False, reason="SENDER_DRY_RUN")
        self.sns.publish.assert_not_called()

    def test_email_uses_authorized_topic_and_content(self):
        self.assert_outcome("PROVIDER_ACCEPTED", True, "provider-42")
        self.sns.publish.assert_called_once_with(
            TopicArn=TOPIC, Message=f"{PREFIX} Incident", Subject=f"{PREFIX} Alarm"
        )

    def test_email_rejects_mismatched_topic(self):
        self.delivery["topicArn"] += "-other"
        self.assert_outcome("FAILED", False, reason="BLOCKED_PROVIDER")
        self.sns.publish.assert_not_called()

    def test_email_subject_is_optional(self):
        del self.delivery["subject"]
        self.assert_outcome("PROVIDER_ACCEPTED", True, "provider-42")
        self.sns.publish.assert_called_once_with(
            TopicArn=TOPIC, Message=f"{PREFIX} Incident"
        )

    def test_email_subject_must_be_valid_single_line(self):
        self.delivery["subject"] += "\nInvalid subject"
        self.assert_outcome("FAILED", False, reason="BLOCKED_PROVIDER")
        self.sns.publish.assert_not_called()

    def test_email_requires_environment_prefix(self):
        self.delivery["message"] = "Missing environment"
        self.assert_outcome("FAILED", False, reason="BLOCKED_PROVIDER")
        self.sns.publish.assert_not_called()

    def test_email_requires_known_environment(self):
        os.environ["APP_ENV"] = "local"
        self.assert_outcome("FAILED", False, reason="BLOCKED_PROVIDER")
        self.sns.publish.assert_not_called()

    def phone_channel(self, name, phone=PHONE):
        self.job["payload"]["channel"] = name
        self.delivery.update(channel=name, destination=phone)

    def test_sms_uses_authorized_e164_destination(self):
        self.phone_channel("SNS_SMS")
        self.assert_outcome("PROVIDER_ACCEPTED", True, "provider-42")
        self.sns.publish.assert_called_once_with(
            PhoneNumber=PHONE, Message=f"{PREFIX} Incident"
        )

    def test_sms_rejects_invalid_destination(self):
        self.phone_channel("SNS_SMS", "555-0101")
        self.assert_outcome("FAILED", False, reason="BLOCKED_PROVIDER")
        self.client.assert_called_once_with("sqs")

    def configure_connect(self):
        self.phone_channel("CONNECT_CALL")
        self.delivery.update(
            instanceId="instance", contactFlowId="flow", sourcePhoneNumber=SOURCE_PHONE
        )
        os.environ.update(
            CONNECT_INSTANCE_ID="instance",
            CONNECT_CONTACT_FLOW_ID="flow",
            CONNECT_SOURCE_PHONE_NUMBER=SOURCE_PHONE,
        )

    def test_connect_uses_stable_token_and_configured_source(self):
        self.configure_connect()
        self.assert_outcome("PROVIDER_ACCEPTED", True, "call-42")
        self.connect.start_outbound_voice_contact.assert_called_once_with(
            DestinationPhoneNumber=PHONE,
            InstanceId="instance",
            ContactFlowId="flow",
            SourcePhoneNumber=SOURCE_PHONE,
            ClientToken=ID,
            Attributes={"message": f"{PREFIX} Incident"},
        )

    def test_connect_rejects_unapproved_flow(self):
        self.configure_connect()
        self.delivery["contactFlowId"] = "other-flow"
        self.assert_outcome("FAILED", False, reason="BLOCKED_PROVIDER")
        self.client.assert_called_once_with("sqs")

    def test_expired_grant_cannot_call_provider(self):
        self.claim["leaseUntil"] = "2000-01-01T00:00:00Z"
        self.assert_outcome("FAILED", False, reason="LEASE_EXPIRED")
        self.sns.publish.assert_not_called()

    def test_invalid_lease_cannot_call_provider(self):
        self.claim["leaseUntil"] = "2099-01-01T00:00:00"
        self.assertEqual(
            self.run_batch(self.job), {"batchItemFailures": [{"itemIdentifier": "0"}]}
        )
        self.client.assert_not_called()

    def test_no_op_completes_without_provider_or_results(self):
        self.claim = {
            "notificationId": ID,
            "disposition": "NO_OP",
            "reason": "UNCERTAIN",
        }
        self.assertEqual(self.run_batch(self.job), {"batchItemFailures": []})
        self.assertEqual(self.trace, ["GET", "POST"])
        self.client.assert_not_called()

    def test_wrong_claim_scope_is_retried_without_send(self):
        self.claim["notificationId"] = EVENT
        self.assertEqual(
            self.run_batch(self.job), {"batchItemFailures": [{"itemIdentifier": "0"}]}
        )
        self.client.assert_not_called()

    def test_unknown_disposition_is_retried_without_send(self):
        self.claim["disposition"] = "GARBAGE"
        self.assertEqual(
            self.run_batch(self.job), {"batchItemFailures": [{"itemIdentifier": "0"}]}
        )
        self.client.assert_not_called()

    def test_unknown_claim_mode_is_retried_without_send(self):
        self.claim["mode"] = "UNKNOWN"
        self.assertEqual(
            self.run_batch(self.job), {"batchItemFailures": [{"itemIdentifier": "0"}]}
        )
        self.client.assert_not_called()

    def test_channel_swap_is_retried_without_send(self):
        self.delivery["channel"] = "SNS_SMS"
        self.assertEqual(
            self.run_batch(self.job), {"batchItemFailures": [{"itemIdentifier": "0"}]}
        )
        self.client.assert_not_called()

    def test_busy_is_partial_batch_failure(self):
        self.api_mock.side_effect = [
            {"envelope": self.job, "cached_result": None},
            HTTPError("https://example.com", 409, "BUSY", {}, None),
            {"envelope": self.job, "cached_result": CACHED},
        ]
        self.cached = CACHED
        self.assertEqual(
            self.run_batch(self.job, self.job),
            {"batchItemFailures": [{"itemIdentifier": "0"}]},
        )
        self.sns.publish.assert_not_called()

    def test_context_404_from_wrong_tunnel_route_is_retained_for_retry(self):
        self.api_mock.side_effect = HTTPError(
            "https://example.com", 404, "Missing", {}, None
        )
        self.assertEqual(
            self.run_batch(self.job), {"batchItemFailures": [{"itemIdentifier": "0"}]}
        )
        self.client.assert_not_called()

    def test_live_invocation_with_thirty_seconds_sends_and_persists(self):
        context = MagicMock()
        context.get_remaining_time_in_millis.return_value = 30_000
        self.assertEqual(
            self.run_batch(self.job, context=context), {"batchItemFailures": []}
        )
        self.assertEqual(self.trace, ["GET", "POST", "PUT", "SQS"])
        self.assertEqual(self.cached["payload"]["status"], "PROVIDER_ACCEPTED")
        self.assertGreaterEqual(context.get_remaining_time_in_millis.call_count, 4)

    def test_low_remaining_time_after_context_lookup_blocks_claim(self):
        context = MagicMock()
        context.get_remaining_time_in_millis.side_effect = [30_000, 10_000]
        self.assertEqual(
            self.run_batch(self.job, context=context),
            {"batchItemFailures": [{"itemIdentifier": "0"}]},
        )
        self.assertEqual(self.trace, ["GET"])
        self.client.assert_not_called()

    def test_time_runs_low_after_claim_and_worker_persists_failure_without_provider_call(
        self,
    ):
        context = MagicMock()
        context.get_remaining_time_in_millis.side_effect = [
            30_000,
            26_000,
            12_000,
            11_000,
            9_000,
        ]
        self.assertEqual(
            self.run_batch(self.job, context=context), {"batchItemFailures": []}
        )
        self.assertEqual(self.trace, ["GET", "POST", "PUT", "SQS"])
        self.sns.publish.assert_not_called()
        self.assertEqual(self.cached["payload"]["status"], "FAILED")
        self.assertFalse(self.cached["payload"]["providerCalled"])
        self.assertEqual(self.cached["payload"]["reason"], "LAMBDA_TIME_BUDGET")

    def test_time_runs_low_after_provider_and_worker_prioritizes_durable_cache(self):
        context = MagicMock()
        context.get_remaining_time_in_millis.side_effect = [
            30_000,
            26_000,
            22_000,
            8_000,
            3_000,
        ]
        self.assertEqual(
            self.run_batch(self.job, context=context),
            {"batchItemFailures": [{"itemIdentifier": "0"}]},
        )
        self.assertEqual(self.trace, ["GET", "POST", "PUT"])
        self.assertEqual(self.cached["payload"]["status"], "PROVIDER_ACCEPTED")
        self.sqs.send_message.assert_not_called()

    def test_cached_publish_is_retained_when_remaining_time_cannot_cover_sqs(self):
        self.cached = CACHED
        context = MagicMock()
        context.get_remaining_time_in_millis.side_effect = [12_000, 6_000]
        self.assertEqual(
            self.run_batch(self.job, context=context),
            {"batchItemFailures": [{"itemIdentifier": "0"}]},
        )
        self.assertEqual(self.trace, ["GET"])
        self.client.assert_not_called()

    def test_low_remaining_time_never_starts_context_lookup(self):
        context = MagicMock()
        context.get_remaining_time_in_millis.return_value = 1_000
        self.assertEqual(
            self.run_batch(self.job, context=context),
            {"batchItemFailures": [{"itemIdentifier": "0"}]},
        )
        self.api_mock.assert_not_called()

    def test_forged_payload_never_reaches_claim(self):
        forged = copy.deepcopy(self.job)
        forged["payload"]["expectedEventVersion"] += 1
        self.assertEqual(
            self.run_batch(forged), {"batchItemFailures": [{"itemIdentifier": "0"}]}
        )
        self.assertEqual(self.trace, ["GET"])
        self.client.assert_not_called()

    def test_wrong_queue_type_never_reaches_backend(self):
        self.assertEqual(
            self.run_batch(CACHED), {"batchItemFailures": [{"itemIdentifier": "0"}]}
        )
        self.api_mock.assert_not_called()

    def test_cached_result_must_be_for_matching_owner(self):
        self.cached = copy.deepcopy(CACHED)
        self.cached["payload"]["ownerScopeId"] = ID
        self.assertEqual(
            self.run_batch(self.job), {"batchItemFailures": [{"itemIdentifier": "0"}]}
        )
        self.client.assert_not_called()

    def test_provider_timeout_caches_uncertain(self):
        self.sns.publish.side_effect = TimeoutError("delivery outcome unknown")
        self.assert_outcome("UNCERTAIN", True, reason="PROVIDER_CALL_UNCERTAIN")

    def test_provider_5xx_caches_uncertain(self):
        self.sns.publish.side_effect = ClientError(
            {"Error": {"Code": "InternalError"}}, "Publish"
        )
        self.assert_outcome("UNCERTAIN", True, reason="PROVIDER_CALL_UNCERTAIN")

    def test_provider_rejection_caches_failed(self):
        self.sns.publish.side_effect = ClientError(
            {"Error": {"Code": "AccessDenied"}}, "Publish"
        )
        self.assert_outcome("FAILED", True, reason="BLOCKED_PROVIDER")

    def test_missing_credentials_caches_failed_without_provider_called(self):
        self.sns.publish.side_effect = NoCredentialsError()
        self.assert_outcome("FAILED", False, reason="BLOCKED_PROVIDER")

    def test_empty_provider_id_caches_uncertain(self):
        self.sns.publish.return_value = {"MessageId": ""}
        self.assert_outcome("UNCERTAIN", True, reason="PROVIDER_CALL_UNCERTAIN")

    def test_cache_failure_never_publishes_unstored_result(self):
        def fail_put(path, *, method="GET", data=None):
            if method == "PUT":
                raise TimeoutError
            return self.api(path, method=method, data=data)

        self.api_mock.side_effect = fail_put
        self.assertEqual(
            self.run_batch(self.job), {"batchItemFailures": [{"itemIdentifier": "0"}]}
        )
        self.sns.publish.assert_called_once()
        self.sqs.send_message.assert_not_called()

    def test_publish_failure_retries_stored_result_without_second_provider_call(self):
        self.sqs.send_message.side_effect = [TimeoutError, None]
        self.assertEqual(
            self.run_batch(self.job), {"batchItemFailures": [{"itemIdentifier": "0"}]}
        )
        self.assertEqual(self.run_batch(self.job), {"batchItemFailures": []})
        self.sns.publish.assert_called_once()
        self.assertEqual(
            self.sqs.send_message.call_args_list[0],
            self.sqs.send_message.call_args_list[1],
        )

    def test_invalid_attempt_id_is_retried_before_any_provider_call(self):
        self.claim["attemptId"] = "not-an-attempt"
        self.assertEqual(
            self.run_batch(self.job), {"batchItemFailures": [{"itemIdentifier": "0"}]}
        )
        self.client.assert_not_called()

    def test_client_setup_cannot_outlast_lease(self):
        from datetime import datetime

        clock = MagicMock(wraps=datetime)
        clock.now.side_effect = [
            datetime(2026, 11, 21, tzinfo=UTC),
            datetime(2100, 1, 1, tzinfo=UTC),
            datetime(2100, 1, 1, tzinfo=UTC),
        ]
        with patch.object(handler, "datetime", clock):
            self.assert_outcome("FAILED", False, reason="LEASE_EXPIRED")
        self.sns.publish.assert_not_called()

    def test_backend_lookup_5xx_is_retried(self):
        self.api_mock.side_effect = HTTPError(
            "https://example.com", 502, "Bad Gateway", {}, None
        )
        self.assertEqual(
            self.run_batch(self.job), {"batchItemFailures": [{"itemIdentifier": "0"}]}
        )
        self.client.assert_not_called()

    def test_publishes_canonical_first_writer_after_cache_put(self):
        self.claim["mode"] = "DRY_RUN"
        self.api_mock.side_effect = [
            {"envelope": self.job, "cached_result": None},
            self.claim,
            CACHED,
        ]
        self.cached = CACHED
        self.assertEqual(self.run_batch(self.job), {"batchItemFailures": []})
        self.sqs.send_message.assert_called_once()

    def test_replay_without_cache_relies_on_backend_no_op_fence(self):
        original = self.api_mock.side_effect

        def fence_after_first_claim(path, *, method="GET", data=None):
            if method == "PUT":
                self.claim = {
                    "notificationId": ID,
                    "disposition": "NO_OP",
                    "reason": "UNCERTAIN",
                }
                raise TimeoutError
            return original(path, method=method, data=data)

        self.api_mock.side_effect = fence_after_first_claim
        self.assertEqual(
            self.run_batch(self.job), {"batchItemFailures": [{"itemIdentifier": "0"}]}
        )
        self.assertEqual(self.run_batch(self.job), {"batchItemFailures": []})
        self.sns.publish.assert_called_once()
        self.sqs.send_message.assert_not_called()

    def test_bundled_schema_matches_canonical_contract(self):
        packaged = Path(handler.__file__).with_name("queue-v1.schema.json")
        canonical = FIXTURES.parent / "queue-v1.schema.json"
        self.assertEqual(packaged.read_bytes(), canonical.read_bytes())

    def test_empty_batch_has_no_side_effects(self):
        self.assertEqual(self.run_batch(), {"batchItemFailures": []})
        self.api_mock.assert_not_called()
        self.client.assert_not_called()

    def test_ses_html_email_with_inline_image_and_pr105_contract(self):
        personal = self.personal_email()
        self.sns.list_subscriptions_by_topic.return_value = {"Subscriptions": [personal]}
        self.delivery["message"] = (
            f"{PREFIX} CẢNH BÁO: Phát hiện lửa/khói 🔥\n"
            "========================================\n\n"
            "[THÔNG TIN SỰ CỐ]\n"
            "- Mức độ: 🔴 Khẩn cấp (P0)\n"
            "- Thời gian phát hiện: 16:38:00 22/11/2026 (Asia/Ho_Chi_Minh)\n"
            "- Camera: Phòng khách - CẢNH BÁO: Khu vực bếp\n"
            "- Khu vực: Bếp\n"
            "- Độ tin cậy nhận diện: 93%\n"
            "- Mã sự kiện: evt-123\n\n"
            "[ẢNH BẰNG CHỨNG]\n"
            "Ảnh bằng chứng của sự kiện:\n"
            "https://evidence.example.test/snap.jpg?X-Amz-Signature=abc\n"
            "- Liên kết ảnh hết hạn: 16:53:00 22/11/2026 (Asia/Ho_Chi_Minh)\n\n"
            "[XỬ LÝ NHANH]\n"
            "Mở ArgusAI:\n"
            "https://argusai-staging.duckdns.org\n"
            "----------------------------------------"
        )
        with (
            patch.dict(
                os.environ,
                {
                    "SES_FROM_EMAIL": "Hệ thống Argus AI <noreply@example.test>",
                    "SES_INLINE_IMAGE_ENABLED": "true",
                },
            ),
            patch.object(
                handler, "_fetch_evidence_image", return_value=(b"\xff\xd8\xff\xe0", "jpeg")
            ),
        ):
            status, called, provider_id, reason = handler.deliver(
                self.claim, self.job["payload"], None
            )
        self.assertEqual(
            (status, called, provider_id, reason),
            ("PROVIDER_ACCEPTED", True, "ses-42", None),
        )
        self.sns.list_subscriptions_by_topic.assert_called_once()
        self.sns.publish.assert_not_called()
        call_kwargs = self.sesv2.send_email.call_args.kwargs
        self.assertEqual(call_kwargs["FromEmailAddress"], "noreply@example.test")
        raw_bytes = call_kwargs["Content"]["Raw"]["Data"]
        import email as email_lib

        parsed = email_lib.message_from_bytes(raw_bytes)
        self.assertIn("<noreply@example.test>", parsed["From"])
        html_parts = [
            part.get_payload(decode=True).decode("utf-8")
            for part in parsed.walk()
            if part.get_content_type() == "text/html"
        ]
        self.assertEqual(len(html_parts), 1)
        self.assertIn("cid:incident-snapshot", html_parts[0])
        self.assertIn("Phát hiện lửa/khói", html_parts[0])
        self.assertIn("Phòng khách - CẢNH BÁO: Khu vực bếp", html_parts[0])
        self.assertIn("P0 · KHẨN CẤP", html_parts[0])
        self.assertIn("https://argusai-staging.duckdns.org", html_parts[0])
        self.assertIn("Quản lý hoặc tắt thông báo email trong Cài đặt Argus AI", html_parts[0])

    def test_ses_shared_topic_never_bypasses_opt_in_even_with_destination(self):
        self.delivery["destination"] = "unverified@example.test"
        with patch.dict(os.environ, {"SES_FROM_EMAIL": "Argus AI <noreply@example.test>"}):
            status, called, provider_id, reason = handler.deliver(
                self.claim, self.job["payload"], None
            )
        self.assertEqual(
            (status, called, provider_id, reason),
            ("PROVIDER_ACCEPTED", True, "provider-42", None),
        )
        self.sns.publish.assert_called_once()
        self.sesv2.send_email.assert_not_called()

    def test_invalid_ses_from_email_uses_sns_without_crashing(self):
        personal = self.personal_email()
        self.sns.list_subscriptions_by_topic.return_value = {"Subscriptions": [personal]}
        for bad_from in (
            "Argus AI\nReply-To: evil@example.test",
            "not-an-email",
            "a@b.test, c@d.test",
        ):
            with self.subTest(bad_from=bad_from):
                self.sns.publish.reset_mock()
                self.sesv2.send_email.reset_mock()
                with (
                    patch.dict(os.environ, {"SES_FROM_EMAIL": bad_from}),
                    self.assertLogs(handler.LOGGER, level="WARNING") as logs,
                ):
                    status, called, provider_id, reason = handler.deliver(
                        self.claim, self.job["payload"], None
                    )
                self.assertEqual(
                    (status, called, provider_id, reason),
                    ("PROVIDER_ACCEPTED", True, "provider-42", None),
                )
                self.sns.publish.assert_called_once()
                self.sesv2.send_email.assert_not_called()
                joined = "\n".join(logs.output)
                self.assertIn(ID, joined)
                self.assertIn("SES_FROM_EMAIL invalid", joined)
                self.assertNotIn("caregiver@example.test", joined)
                self.assertNotIn(bad_from, joined)

    def test_ses_build_or_client_failure_falls_back_to_sns(self):
        personal = self.personal_email()
        self.sns.list_subscriptions_by_topic.return_value = {"Subscriptions": [personal]}
        with (
            patch.dict(os.environ, {"SES_FROM_EMAIL": "noreply@example.test"}),
            patch.object(handler, "_build_ses_raw_email", side_effect=ValueError("bad mime")),
        ):
            status, called, provider_id, reason = handler.deliver(
                self.claim, self.job["payload"], None
            )
        self.assertEqual(
            (status, called, provider_id, reason),
            ("PROVIDER_ACCEPTED", True, "provider-42", None),
        )
        self.sns.publish.assert_called_once()

    def test_ses_skips_image_fetch_when_lambda_budget_is_tight_and_keeps_link(self):
        personal = self.personal_email()
        self.sns.list_subscriptions_by_topic.return_value = {"Subscriptions": [personal]}
        self.delivery["message"] = (
            f"{PREFIX} CẢNH BÁO: Té ngã\n"
            "Ảnh bằng chứng của sự kiện:\n"
            "https://evidence.example.test/snap.jpg?signed=1\n"
            "- Liên kết ảnh hết hạn: 16:53:00 22/11/2026 (Asia/Ho_Chi_Minh)"
        )
        del self.delivery["subject"]
        context = MagicMock()
        # Enough for personal check (23s), SES gate (29s), and send (17s),
        # but below full inline-image + fallback headroom (32s).
        context.get_remaining_time_in_millis.side_effect = [31_000, 31_000, 31_500, 18_000]
        with (
            patch.dict(
                os.environ,
                {"SES_FROM_EMAIL": "noreply@example.test", "SES_INLINE_IMAGE_ENABLED": "true"},
            ),
            patch.object(handler, "_fetch_evidence_image") as fetch_mock,
        ):
            status, called, provider_id, reason = handler.deliver(
                self.claim, self.job["payload"], context
            )
        self.assertEqual(
            (status, called, provider_id, reason),
            ("PROVIDER_ACCEPTED", True, "ses-42", None),
        )
        fetch_mock.assert_not_called()
        raw_bytes = self.sesv2.send_email.call_args.kwargs["Content"]["Raw"]["Data"]
        import email as email_lib

        parsed = email_lib.message_from_bytes(raw_bytes)
        self.assertNotIn(f"{PREFIX} {PREFIX}", str(parsed["Subject"]))
        html_part = next(
            p.get_payload(decode=True).decode("utf-8")
            for p in parsed.walk()
            if p.get_content_type() == "text/html"
        )
        self.assertIn("https://evidence.example.test/snap.jpg?signed=1", html_part)
        self.assertIn("Xem ảnh bằng chứng", html_part)
        self.assertIn("16:53:00 22/11/2026 (Asia/Ho_Chi_Minh)", html_part)
        self.assertNotIn("Không thể nhúng trực tiếp ảnh", html_part)

    def test_ses_inline_image_disabled_by_default_keeps_expiring_link(self):
        personal = self.personal_email()
        self.sns.list_subscriptions_by_topic.return_value = {"Subscriptions": [personal]}
        self.delivery["message"] = (
            f"{PREFIX} CẢNH BÁO: Người lạ\n"
            "Ảnh bằng chứng của sự kiện:\n"
            "https://evidence.example.test/snap.jpg?signed=1\n"
            "- Liên kết ảnh hết hạn: 16:53:00 22/11/2026 (Asia/Ho_Chi_Minh)"
        )
        with (
            patch.dict(os.environ, {"SES_FROM_EMAIL": "Argus AI <alerts@example.test>"}),
            patch.object(handler, "_fetch_evidence_image") as fetch_mock,
        ):
            status, called, provider_id, reason = handler.deliver(
                self.claim, self.job["payload"], None
            )
        self.assertEqual(
            (status, called, provider_id, reason),
            ("PROVIDER_ACCEPTED", True, "ses-42", None),
        )
        fetch_mock.assert_not_called()
        raw_bytes = self.sesv2.send_email.call_args.kwargs["Content"]["Raw"]["Data"]
        import email as email_lib

        parsed = email_lib.message_from_bytes(raw_bytes)
        html_part = next(
            p.get_payload(decode=True).decode("utf-8")
            for p in parsed.walk()
            if p.get_content_type() == "text/html"
        )
        self.assertNotIn("cid:incident-snapshot", html_part)
        self.assertIn("https://evidence.example.test/snap.jpg?signed=1", html_part)
        self.assertIn("Xem ảnh bằng chứng", html_part)
        self.assertIn("16:53:00 22/11/2026 (Asia/Ho_Chi_Minh)", html_part)
        self.assertNotIn("Không thể nhúng trực tiếp ảnh", html_part)

    def test_ses_definite_rejection_falls_back_to_confirmed_sns_topic(self):
        personal = self.personal_email()
        self.sns.list_subscriptions_by_topic.return_value = {"Subscriptions": [personal]}
        for code in (
            "MessageRejected",
            "AccessDeniedException",
            "ExpiredTokenException",
            "MailFromDomainNotVerifiedException",
            "ThrottlingException",
            "TooManyRequestsException",
            "LimitExceededException",
            "UnrecognizedClientException",
        ):
            with self.subTest(code=code):
                self.sns.publish.reset_mock()
                self.sesv2.send_email.side_effect = ClientError(
                    {"Error": {"Code": code, "Message": "rejected"}}, "SendEmail"
                )
                with (
                    patch.dict(
                        os.environ, {"SES_FROM_EMAIL": "Argus AI <noreply@example.test>"}
                    ),
                    self.assertLogs(handler.LOGGER, level="WARNING") as logs,
                ):
                    status, called, provider_id, reason = handler.deliver(
                        self.claim, self.job["payload"], None
                    )
                self.assertEqual(
                    (status, called, provider_id, reason),
                    ("PROVIDER_ACCEPTED", True, "provider-42", None),
                )
                self.sns.publish.assert_called_once()
                joined = "\n".join(logs.output)
                self.assertIn(ID, joined)
                self.assertIn(code, joined)
                self.assertNotIn("caregiver@example.test", joined)

    def test_ses_rejection_then_sns_local_error_preserves_provider_called_true(self):
        personal = self.personal_email()
        self.sns.list_subscriptions_by_topic.return_value = {"Subscriptions": [personal]}
        self.sesv2.send_email.side_effect = ClientError(
            {"Error": {"Code": "MessageRejected", "Message": "sandbox"}}, "SendEmail"
        )
        self.sns.publish.side_effect = NoCredentialsError()
        with (
            patch.dict(os.environ, {"SES_FROM_EMAIL": "noreply@example.test"}),
            patch.object(handler, "_fetch_evidence_image", return_value=None),
        ):
            status, called, provider_id, reason = handler.deliver(
                self.claim, self.job["payload"], None
            )
        self.assertEqual(
            (status, called, provider_id, reason),
            ("FAILED", True, None, "BLOCKED_PROVIDER"),
        )

    def test_ses_rejection_without_fallback_budget_returns_blocked_provider(self):
        personal = self.personal_email()
        self.sns.list_subscriptions_by_topic.return_value = {"Subscriptions": [personal]}
        self.sesv2.send_email.side_effect = ClientError(
            {"Error": {"Code": "MessageRejected", "Message": "sandbox"}}, "SendEmail"
        )
        context = MagicMock()
        context.get_remaining_time_in_millis.side_effect = [31_000, 31_000, 18_000, 5_000]
        with (
            patch.dict(os.environ, {"SES_FROM_EMAIL": "Argus AI <noreply@example.test>"}),
            patch.object(handler, "_fetch_evidence_image", return_value=None),
        ):
            status, called, provider_id, reason = handler.deliver(
                self.claim, self.job["payload"], context
            )
        self.assertEqual(
            (status, called, provider_id, reason),
            ("FAILED", True, None, "BLOCKED_PROVIDER"),
        )
        self.sns.publish.assert_not_called()

    def test_ses_connection_errors_fall_back_to_sns_while_read_timeout_stays_uncertain(self):
        personal = self.personal_email()
        self.sns.list_subscriptions_by_topic.return_value = {"Subscriptions": [personal]}
        for err in (
            EndpointConnectionError(endpoint_url="https://email.ap-southeast-1.amazonaws.com"),
            ConnectTimeoutError(endpoint_url="https://email.ap-southeast-1.amazonaws.com"),
        ):
            with self.subTest(err=type(err).__name__):
                self.sns.publish.reset_mock()
                self.sesv2.send_email.side_effect = err
                with patch.dict(
                    os.environ, {"SES_FROM_EMAIL": "Argus AI <alerts@example.test>"}
                ):
                    status, called, provider_id, reason = handler.deliver(
                        self.claim, self.job["payload"], None
                    )
                self.assertEqual(
                    (status, called, provider_id, reason),
                    ("PROVIDER_ACCEPTED", True, "provider-42", None),
                )
                self.sns.publish.assert_called_once()

        self.sns.publish.reset_mock()
        self.sesv2.send_email.side_effect = ReadTimeoutError(
            endpoint_url="https://email.ap-southeast-1.amazonaws.com"
        )
        with patch.dict(os.environ, {"SES_FROM_EMAIL": "Argus AI <alerts@example.test>"}):
            status, called, provider_id, reason = handler.deliver(
                self.claim, self.job["payload"], None
            )
        self.assertEqual(
            (status, called, provider_id, reason),
            ("UNCERTAIN", True, None, "PROVIDER_CALL_UNCERTAIN"),
        )
        self.sns.publish.assert_not_called()

    def test_ses_suppressed_destination_skips_ses_and_falls_back_to_sns(self):
        personal = self.personal_email()
        self.sns.list_subscriptions_by_topic.return_value = {"Subscriptions": [personal]}
        self.sesv2.get_suppressed_destination.side_effect = None
        self.sesv2.get_suppressed_destination.return_value = {
            "SuppressedDestination": {"EmailAddress": "caregiver@example.test", "Reason": "BOUNCE"}
        }
        with patch.dict(os.environ, {"SES_FROM_EMAIL": "Argus AI <alerts@example.test>"}):
            status, called, provider_id, reason = handler.deliver(
                self.claim, self.job["payload"], None
            )
        self.assertEqual(
            (status, called, provider_id, reason),
            ("PROVIDER_ACCEPTED", True, "provider-42", None),
        )
        self.sesv2.send_email.assert_not_called()
        self.sns.publish.assert_called_once()

    def test_ses_complaint_suppression_blocks_both_ses_and_sns(self):
        personal = self.personal_email()
        self.sns.list_subscriptions_by_topic.return_value = {"Subscriptions": [personal]}
        self.sesv2.get_suppressed_destination.side_effect = None
        self.sesv2.get_suppressed_destination.return_value = {
            "SuppressedDestination": {"EmailAddress": "caregiver@example.test", "Reason": "COMPLAINT"}
        }
        with (
            patch.dict(os.environ, {"SES_FROM_EMAIL": "Argus AI <alerts@example.test>"}),
            self.assertLogs(handler.LOGGER, level="WARNING") as logs,
        ):
            status, called, provider_id, reason = handler.deliver(
                self.claim, self.job["payload"], None
            )
        self.assertEqual(
            (status, called, provider_id, reason),
            ("FAILED", False, None, "BLOCKED_PROVIDER"),
        )
        self.sesv2.send_email.assert_not_called()
        self.sns.publish.assert_not_called()
        self.assertIn("reason=COMPLAINT", logs.output[0])

    def test_ses_suppression_status_change_between_alerts_is_not_cached(self):
        personal = self.personal_email()
        self.sns.list_subscriptions_by_topic.return_value = {"Subscriptions": [personal]}
        self.sesv2.get_suppressed_destination.side_effect = [
            ClientError(
                {"Error": {"Code": "NotFoundException", "Message": "not suppressed"}},
                "GetSuppressedDestination",
            ),
            {"SuppressedDestination": {"EmailAddress": "caregiver@example.test", "Reason": "BOUNCE"}},
        ]
        with patch.dict(os.environ, {"SES_FROM_EMAIL": "Argus AI <alerts@example.test>"}):
            first = handler.deliver(self.claim, self.job["payload"], None)
            second = handler.deliver(self.claim, self.job["payload"], None)
        self.assertEqual(first, ("PROVIDER_ACCEPTED", True, "ses-42", None))
        self.assertEqual(second, ("PROVIDER_ACCEPTED", True, "provider-42", None))
        self.assertEqual(self.sesv2.get_suppressed_destination.call_count, 2)
        self.assertEqual(self.sesv2.send_email.call_count, 1)
        self.assertEqual(self.sns.publish.call_count, 1)

    def test_smtp_delivers_html_email_for_verified_personal_topic_when_ses_unset(self):
        personal = self.personal_email()
        self.sns.list_subscriptions_by_topic.return_value = {"Subscriptions": [personal]}
        smtp_env = {
            "SMTP_HOST": "smtp.gmail.com",
            "SMTP_PORT": "465",
            "SMTP_USERNAME": "alerts@example.test",
            "SMTP_PASSWORD": "test-app-password-value",
            "SMTP_FROM_EMAIL": "Argus AI <alerts@example.test>",
        }
        with (
            patch.dict(os.environ, smtp_env),
            patch.object(
                handler,
                "_send_smtp_email",
                return_value=("PROVIDER_ACCEPTED", True, "<msg-1@example.test>", None, None),
            ) as send_smtp,
        ):
            status, called, provider_id, reason = handler.deliver(
                self.claim, self.job["payload"], None
            )
        self.assertEqual(
            (status, called, provider_id, reason),
            ("PROVIDER_ACCEPTED", True, "<msg-1@example.test>", None),
        )
        send_smtp.assert_called_once()
        self.sns.publish.assert_not_called()
        self.sesv2.send_email.assert_not_called()

    def test_ses_takes_precedence_over_smtp_when_both_configured(self):
        personal = self.personal_email()
        self.sns.list_subscriptions_by_topic.return_value = {"Subscriptions": [personal]}
        both_env = {
            "SES_FROM_EMAIL": "Argus AI <alerts@example.test>",
            "SMTP_HOST": "smtp.gmail.com",
            "SMTP_USERNAME": "alerts@example.test",
            "SMTP_PASSWORD": "test-app-password-value",
        }
        with (
            patch.dict(os.environ, both_env),
            patch.object(handler, "_send_smtp_email") as send_smtp,
        ):
            status, called, provider_id, reason = handler.deliver(
                self.claim, self.job["payload"], None
            )
        self.assertEqual((status, called, provider_id, reason), ("PROVIDER_ACCEPTED", True, "ses-42", None))
        send_smtp.assert_not_called()

    def test_smtp_invalid_config_logs_warning_and_uses_sns(self):
        personal = self.personal_email()
        self.sns.list_subscriptions_by_topic.return_value = {"Subscriptions": [personal]}
        with (
            patch.dict(os.environ, {"SMTP_HOST": "smtp.gmail.com", "SMTP_PORT": "25"}),
            self.assertLogs(handler.LOGGER, level="WARNING") as logs,
        ):
            status, called, provider_id, reason = handler.deliver(
                self.claim, self.job["payload"], None
            )
        self.assertEqual((status, called, provider_id, reason), ("PROVIDER_ACCEPTED", True, "provider-42", None))
        self.assertIn("SMTP config invalid", "\n".join(logs.output))
        self.sns.publish.assert_called_once()

    def test_smtp_budget_prep_and_send_failures_fall_back_to_sns(self):
        personal = self.personal_email()
        self.sns.list_subscriptions_by_topic.return_value = {"Subscriptions": [personal]}
        smtp_env = {
            "SMTP_HOST": "smtp.gmail.com",
            "SMTP_USERNAME": "alerts@example.test",
            "SMTP_PASSWORD": "test-app-password-value",
        }
        # Insufficient budget skips SMTP and falls back to SNS.
        context = MagicMock()
        context.get_remaining_time_in_millis.side_effect = [28_000, 29_000, 18_000]
        with (
            patch.dict(os.environ, smtp_env),
            self.assertLogs(handler.LOGGER, level="WARNING") as logs,
        ):
            status, called, provider_id, reason = handler.deliver(
                self.claim, self.job["payload"], context
            )
        self.assertEqual((status, called, provider_id, reason), ("PROVIDER_ACCEPTED", True, "provider-42", None))
        self.assertIn("INSUFFICIENT_BUDGET", "\n".join(logs.output))

        # Preparation error falls back to SNS.
        self.sns.publish.reset_mock()
        with (
            patch.dict(os.environ, smtp_env),
            patch.object(handler, "_build_ses_raw_email", side_effect=RuntimeError("boom")),
            self.assertLogs(handler.LOGGER, level="WARNING") as logs2,
        ):
            status2, _, provider_id2, _ = handler.deliver(
                self.claim, self.job["payload"], None
            )
        self.assertEqual((status2, provider_id2), ("PROVIDER_ACCEPTED", "provider-42"))
        self.assertIn("SMTP preparation failed", "\n".join(logs2.output))

        # Definite SMTP send failure falls back to SNS; UNCERTAIN does not.
        self.sns.publish.reset_mock()
        with (
            patch.dict(os.environ, smtp_env),
            patch.object(
                handler,
                "_send_smtp_email",
                return_value=("FAILED", False, None, "BLOCKED_PROVIDER", "SMTPAuthenticationError"),
            ),
            self.assertLogs(handler.LOGGER, level="WARNING") as logs3,
        ):
            status3, called3, provider_id3, reason3 = handler.deliver(
                self.claim, self.job["payload"], None
            )
        self.assertEqual((status3, called3, provider_id3, reason3), ("PROVIDER_ACCEPTED", True, "provider-42", None))
        self.assertIn("SMTP send failed; falling back to SNS", "\n".join(logs3.output))

        self.sns.publish.reset_mock()
        with (
            patch.dict(os.environ, smtp_env),
            patch.object(
                handler,
                "_send_smtp_email",
                return_value=("UNCERTAIN", True, None, "PROVIDER_CALL_UNCERTAIN", "UNCERTAIN"),
            ),
        ):
            status4, called4, provider_id4, reason4 = handler.deliver(
                self.claim, self.job["payload"], None
            )
        self.assertEqual((status4, called4, provider_id4, reason4), ("UNCERTAIN", True, None, "PROVIDER_CALL_UNCERTAIN"))
        self.sns.publish.assert_not_called()

        # SMTP send failure without SNS fallback budget logs warning and returns FAILED.
        self.sns.publish.reset_mock()
        ctx_no_fb = MagicMock()
        ctx_no_fb.get_remaining_time_in_millis.side_effect = [31_000, 31_000, 18_000, 5_000]
        with (
            patch.dict(os.environ, smtp_env),
            patch.object(
                handler,
                "_send_smtp_email",
                return_value=("FAILED", False, None, "BLOCKED_PROVIDER", "TimeoutError"),
            ),
            self.assertLogs(handler.LOGGER, level="WARNING") as logs4,
        ):
            status5, called5, _, reason5 = handler.deliver(
                self.claim, self.job["payload"], ctx_no_fb
            )
        self.assertEqual((status5, called5, reason5), ("FAILED", False, "BLOCKED_PROVIDER"))
        self.assertIn("SMTP send failed without SNS fallback", "\n".join(logs4.output))

    def test_ses_suppression_check_tight_budget_or_error_falls_back_to_sns(self):
        personal = self.personal_email()
        self.sns.list_subscriptions_by_topic.return_value = {"Subscriptions": [personal]}
        context = MagicMock()
        context.get_remaining_time_in_millis.side_effect = [28_000, 29_000, 18_000]
        with (
            patch.dict(os.environ, {"SES_FROM_EMAIL": "Argus AI <alerts@example.test>"}),
            self.assertLogs(handler.LOGGER, level="WARNING") as logs,
        ):
            status, called, provider_id, reason = handler.deliver(
                self.claim, self.job["payload"], context
            )
        self.assertEqual(
            (status, called, provider_id, reason),
            ("PROVIDER_ACCEPTED", True, "provider-42", None),
        )
        self.sesv2.send_email.assert_not_called()
        self.sns.publish.assert_called_once()
        self.assertIn("INSUFFICIENT_BUDGET", "\n".join(logs.output))

        self.sns.publish.reset_mock()
        self.sesv2.get_suppressed_destination.side_effect = ClientError(
            {"Error": {"Code": "AccessDeniedException", "Message": "denied"}},
            "GetSuppressedDestination",
        )
        with (
            patch.dict(os.environ, {"SES_FROM_EMAIL": "Argus AI <alerts@example.test>"}),
            self.assertLogs(handler.LOGGER, level="WARNING") as logs,
        ):
            status, called, provider_id, reason = handler.deliver(
                self.claim, self.job["payload"], None
            )
        self.assertEqual(
            (status, called, provider_id, reason),
            ("PROVIDER_ACCEPTED", True, "provider-42", None),
        )
        self.sns.publish.assert_called_once()
        self.assertIn("AccessDeniedException", "\n".join(logs.output))

    def test_ses_uncertain_error_does_not_fallback_to_sns(self):
        personal = self.personal_email()
        self.sns.list_subscriptions_by_topic.return_value = {"Subscriptions": [personal]}
        self.sesv2.send_email.side_effect = TimeoutError("read timed out")
        with (
            patch.dict(os.environ, {"SES_FROM_EMAIL": "Argus AI <noreply@example.test>"}),
            patch.object(handler, "_fetch_evidence_image", return_value=None),
        ):
            status, called, provider_id, reason = handler.deliver(
                self.claim, self.job["payload"], None
            )
        self.assertEqual(
            (status, called, provider_id, reason),
            ("UNCERTAIN", True, None, "PROVIDER_CALL_UNCERTAIN"),
        )
        self.sns.publish.assert_not_called()

    def test_ses_html_email_without_image_still_sends(self):
        personal = self.personal_email()
        self.sns.list_subscriptions_by_topic.return_value = {"Subscriptions": [personal]}
        with (
            patch.dict(os.environ, {"SES_FROM_EMAIL": "Argus AI <noreply@example.test>"}),
            patch.object(handler, "_fetch_evidence_image", return_value=None),
        ):
            status, called, provider_id, reason = handler.deliver(
                self.claim, self.job["payload"], None
            )
        self.assertEqual(
            (status, called, provider_id, reason),
            ("PROVIDER_ACCEPTED", True, "ses-42", None),
        )
        self.sns.list_subscriptions_by_topic.assert_called_once()
        raw_bytes = self.sesv2.send_email.call_args.kwargs["Content"]["Raw"]["Data"]
        self.assertNotIn(b"cid:incident-snapshot", raw_bytes)

    def test_ses_priority_badges_and_ssrf_safe_image_fetch_branches(self):
        self.assertEqual(handler._priority_badge("P1")[3], "P1 · NGUY CƠ CAO")
        self.assertEqual(handler._priority_badge("P2")[3], "P2 · CẦN CHÚ Ý")
        self.assertEqual(handler._priority_badge("P3")[3], "P3 · GHI NHẬN")
        self.assertEqual(handler._priority_badge("OTHER")[3], "THÔNG BÁO")
        self.assertIsNone(handler._parse_ses_sender(None))
        self.assertIsNone(handler._fetch_evidence_image(None, "staging"))
        self.assertIsNone(handler._fetch_evidence_image("http://insecure.test/a.jpg", "staging"))
        self.assertIsNone(
            handler._fetch_evidence_image("https://user:pass@ok.test/a.jpg", "staging")
        )

        # Reject private/loopback/metadata IPs (SSRF defense)
        with patch.object(
            handler.socket,
            "getaddrinfo",
            side_effect=[
                [(2, 1, 6, "", ("127.0.0.1", 0))],
                [(2, 1, 6, "", ("169.254.169.254", 0))],
                OSError("dns failed"),
            ],
        ):
            self.assertFalse(handler._is_global_host("localhost"))
            self.assertFalse(handler._is_global_host("metadata.internal"))
            self.assertFalse(handler._is_global_host("missing.invalid"))

        ok_resp = MagicMock()
        ok_resp.headers = {"Content-Type": "image/png", "Content-Length": "4"}
        ok_resp.read.side_effect = [b"\x89PNG", b""]
        ok_resp.__enter__.return_value = ok_resp

        trunc_resp = MagicMock()
        trunc_resp.headers = {"Content-Type": "image/jpeg", "Content-Length": "200000"}
        trunc_resp.read.side_effect = [b"\xff\xd8" * 2500, b""]
        trunc_resp.__enter__.return_value = trunc_resp

        bad_len_resp = MagicMock()
        bad_len_resp.headers = {"Content-Type": "image/jpeg", "Content-Length": "abc"}
        bad_len_resp.__enter__.return_value = bad_len_resp

        over_len_resp = MagicMock()
        over_len_resp.headers = {
            "Content-Type": "image/jpeg",
            "Content-Length": str(handler.MAX_IMAGE_BYTES + 1),
        }
        over_len_resp.__enter__.return_value = over_len_resp

        no_ct_resp = MagicMock()
        no_ct_resp.headers = {}
        no_ct_resp.__enter__.return_value = no_ct_resp

        svg_resp = MagicMock()
        svg_resp.headers = {"Content-Type": "image/svg+xml"}
        svg_resp.__enter__.return_value = svg_resp

        big_resp = MagicMock()
        big_resp.headers = {"Content-Type": "image/jpeg"}
        big_resp.read.side_effect = [b"x" * (handler.MAX_IMAGE_BYTES + 1)]
        big_resp.__enter__.return_value = big_resp

        # Reject arbitrary / DNS-rebinding hosts before DNS or HTTP
        self.assertFalse(handler._allowed_evidence_host("rebind.attacker.test"))
        self.assertTrue(
            handler._allowed_evidence_host(
                "argusai-staging-media-399363133443.s3.ap-southeast-1.amazonaws.com"
            )
        )
        with patch.dict(os.environ, {"EVIDENCE_IMAGE_ALLOWED_HOSTS": "cdn.example.test"}):
            self.assertTrue(handler._allowed_evidence_host("cdn.example.test"))
            self.assertFalse(handler._allowed_evidence_host("other.example.test"))
        with patch.dict(os.environ, {"AWS_REGION": ""}):
            self.assertFalse(handler._allowed_evidence_host("s3.ap-southeast-1.amazonaws.com"))

        s3_host = "bucket.s3.ap-southeast-1.amazonaws.com"
        with (
            patch.object(
                handler,
                "_is_global_host",
                side_effect=[False, True, True, True, True, True, True, True, True],
            ),
            patch.object(
                handler.BACKEND_OPENER,
                "open",
                side_effect=[
                    ok_resp,
                    trunc_resp,
                    bad_len_resp,
                    over_len_resp,
                    no_ct_resp,
                    svg_resp,
                    big_resp,
                    ValueError("redirect"),
                ],
            ),
        ):
            self.assertIsNone(handler._fetch_evidence_image("https://rebind.attacker.test/a.png", "staging"))
            self.assertIsNone(handler._fetch_evidence_image(f"https://{s3_host}/blocked.png", "staging"))
            self.assertEqual(
                handler._fetch_evidence_image(f"https://{s3_host}/a.png", "staging"),
                (b"\x89PNG", "png"),
            )
            self.assertIsNone(handler._fetch_evidence_image(f"https://{s3_host}/trunc.jpg", "staging"))
            self.assertIsNone(handler._fetch_evidence_image(f"https://{s3_host}/badlen.jpg", "staging"))
            self.assertIsNone(handler._fetch_evidence_image(f"https://{s3_host}/overlen.jpg", "staging"))
            self.assertIsNone(handler._fetch_evidence_image(f"https://{s3_host}/noct", "staging"))
            self.assertIsNone(handler._fetch_evidence_image(f"https://{s3_host}/a.svg", "staging"))
            self.assertIsNone(handler._fetch_evidence_image(f"https://{s3_host}/big.jpg", "staging"))
            self.assertIsNone(handler._fetch_evidence_image(f"https://{s3_host}/redir.jpg", "staging"))

    def test_image_fetch_enforces_total_wall_clock_deadline(self):
        import time as time_lib

        def slow_open(*_args, **_kwargs):
            time_lib.sleep(0.5)
            return MagicMock()

        with (
            patch.object(handler, "IMAGE_FETCH_TIMEOUT", 0.05),
            patch.object(handler, "_is_global_host", return_value=True),
            patch.object(handler.BACKEND_OPENER, "open", side_effect=slow_open),
        ):
            started = time_lib.monotonic()
            result = handler._fetch_evidence_image(
                "https://bucket.s3.ap-southeast-1.amazonaws.com/snap.jpg", "staging"
            )
            elapsed = time_lib.monotonic() - started
        self.assertIsNone(result)
        self.assertLess(elapsed, 0.4)


class TransportTests(unittest.TestCase):
    def test_https_request_options(self):
        with (
            patch.dict(
                os.environ,
                {
                    "INTERNAL_API_BASE_URL": "https://example.com/api/v1",
                    "INTERNAL_SERVICE_TOKEN": "x" * 32,
                },
            ),
            patch.object(handler, "BACKEND_OPENER") as opener,
        ):
            opener.open.return_value.__enter__.return_value.read.return_value = (
                b'{"ok":true}'
            )
            self.assertEqual(
                handler.backend("/check", method="PUT", data={"version": 1}),
                {"ok": True},
            )
            request = opener.open.call_args.args[0]
            self.assertEqual(request.full_url, "https://example.com/api/v1/check")
            self.assertEqual(request.method, "PUT")
            self.assertEqual(request.get_header("X-internal-token"), "x" * 32)
            self.assertEqual(json.loads(request.data), {"version": 1})

    def test_backend_url_requires_https_api_v1(self):
        for base in (
            "http://example.com/api/v1",
            "https://example.com",
            "https://example.com/api/v1?x=y",
        ):
            with (
                self.subTest(base=base),
                patch.dict(os.environ, {"INTERNAL_API_BASE_URL": base}),
                self.assertRaises(ValueError),
            ):
                handler.backend("/check")

    def test_rejects_short_token(self):
        with (
            patch.dict(
                os.environ,
                {
                    "INTERNAL_API_BASE_URL": "https://example.com/api/v1",
                    "INTERNAL_SERVICE_TOKEN": "short",
                },
            ),
            self.assertRaises(ValueError),
        ):
            handler.backend("/check")

    def test_rejects_redirect_including_token_forward(self):
        with self.assertRaises(ValueError):
            handler.NoRedirect().redirect_request(
                None, None, 302, "", {}, "https://other.example"
            )

    def test_provider_client_is_reused_and_has_no_sdk_retry(self):
        with (
            patch.dict(os.environ, {"AWS_REGION": "ap-southeast-1"}),
            patch.dict(handler.CLIENTS, clear=True),
            patch.object(handler.boto3, "client") as boto,
        ):
            self.assertIs(handler.client("sns"), handler.client("sns"))
            self.assertEqual(boto.call_count, 1)
            self.assertEqual(
                boto.call_args.kwargs["config"].retries["total_max_attempts"], 1
            )

    def test_non_ses_connect_timeout_retries_once_then_logs_warning(self):
        context = MagicMock()
        context.get_remaining_time_in_millis.return_value = 30_000
        lease = handler.datetime(2099, 1, 1, tzinfo=handler.UTC)
        send = MagicMock(
            side_effect=[
                handler.ConnectTimeoutError(endpoint_url="https://sns.example"),
                {"MessageId": "sns-ok-2"},
            ]
        )
        status, called, provider_id, reason, err = handler._invoke_with_connect_retry(
            send, {"TopicArn": TOPIC}, "MessageId", "sns", ID, context, lease
        )
        self.assertEqual((status, called, provider_id, reason, err), ("PROVIDER_ACCEPTED", True, "sns-ok-2", None, None))
        self.assertEqual(send.call_count, 2)

        send_fail = MagicMock(
            side_effect=handler.EndpointConnectionError(endpoint_url="https://sns.example")
        )
        with self.assertLogs(handler.LOGGER, level="WARNING") as logs:
            status2, called2, _, reason2, err2 = handler._invoke_with_connect_retry(
                send_fail, {"TopicArn": TOPIC}, "MessageId", "sns", ID, context, lease
            )
        self.assertEqual((status2, called2, reason2, err2), ("FAILED", False, "BLOCKED_PROVIDER", "EndpointConnectionError"))
        self.assertIn("service=sns", logs.output[0])

    def test_ses_suppression_reason_defaults_to_suppressed_when_reason_missing(self):
        ses = MagicMock()
        ses.get_suppressed_destination.return_value = {}
        self.assertEqual(handler._ses_suppression_reason(ses, "user@example.com"), "SUPPRESSED")

    def test_fetch_evidence_image_rejects_non_identity_content_encoding(self):
        resp = MagicMock()
        resp.headers = {"Content-Type": "image/jpeg", "Content-Encoding": "gzip"}
        resp.__enter__ = MagicMock(return_value=resp)
        resp.__exit__ = MagicMock(return_value=False)
        opener = MagicMock()
        opener.open.return_value = resp
        with (
            patch.dict(os.environ, {"AWS_REGION": "ap-southeast-1"}),
            patch.object(handler, "_is_global_host", return_value=True),
            patch.object(handler, "BACKEND_OPENER", opener),
        ):
            out = handler._fetch_evidence_image(
                "https://argusai-staging-media.s3.ap-southeast-1.amazonaws.com/snap.jpg",
                "staging",
            )
        opener.open.assert_called_once()
        self.assertIsNone(out)

    def test_ses_raw_email_mime_root_and_layout_attributes(self):
        raw_no_img = handler._build_ses_raw_email(
            "alerts@argusai-mail.dns.army",
            "user@example.com",
            "[ArgusAI][STAGING] Fire",
            f"{PREFIX} Fire\nCamera: Cam 1\nMã sự kiện: evt-1",
            "staging",
            allow_image=False,
        )
        import email as email_pkg

        msg_no_img = email_pkg.message_from_bytes(raw_no_img)
        self.assertEqual(msg_no_img.get_content_type(), "multipart/alternative")
        html_no_img = next(
            p.get_payload(decode=True).decode("utf-8")
            for p in msg_no_img.walk()
            if p.get_content_type() == "text/html"
        )
        self.assertIn("overflow-wrap:anywhere;word-break:break-word;", html_no_img)

        with patch.object(handler, "_fetch_evidence_image", return_value=(b"\xff\xd8\xff", "jpeg")):
            raw_with_img = handler._build_ses_raw_email(
                "alerts@argusai-mail.dns.army",
                "user@example.com",
                "[ArgusAI][STAGING] Fire",
                f"{PREFIX} Fire\nẢnh bằng chứng: https://argusai-staging-media.s3.ap-southeast-1.amazonaws.com/a.jpg",
                "staging",
                allow_image=True,
            )
        msg_with_img = email_pkg.message_from_bytes(raw_with_img)
        self.assertEqual(msg_with_img.get_content_type(), "multipart/related")
        html_with_img = next(
            p.get_payload(decode=True).decode("utf-8")
            for p in msg_with_img.walk()
            if p.get_content_type() == "text/html"
        )
        self.assertIn('width="532"', html_with_img)

        raw_with_mid = handler._build_ses_raw_email(
            "Argus AI <alerts@example.test>",
            "user@example.com",
            "[ArgusAI][STAGING] Fire",
            f"{PREFIX} Fire\nCamera: Cam 1",
            "staging",
            allow_image=False,
            message_id="<mid-1@example.test>",
        )
        msg_mid = email_pkg.message_from_bytes(raw_with_mid)
        self.assertEqual(msg_mid["Message-ID"], "<mid-1@example.test>")
        self.assertIsNotNone(msg_mid["Date"])

    def test_parse_smtp_config_validation_cases(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(handler._parse_smtp_config(), (None, False))

        base = {
            "SMTP_HOST": "smtp.gmail.com",
            "SMTP_USERNAME": "alerts@example.test",
            "SMTP_PASSWORD": "test-app-password-value",
        }
        with patch.dict(os.environ, base, clear=True):
            cfg, configured = handler._parse_smtp_config()
            self.assertTrue(configured)
            self.assertEqual(cfg["port"], 465)
            self.assertEqual(cfg["from_addr"], "alerts@example.test")

        for bad in (
            {**base, "SMTP_PORT": "not-a-number"},
            {**base, "SMTP_PORT": "25"},
            {**base, "SMTP_HOST": ".bad.host"},
            {**base, "SMTP_FROM_EMAIL": "bad-email"},
            {**base, "SMTP_PASSWORD": "bad\npassword"},
        ):
            with patch.dict(os.environ, bad, clear=True):
                self.assertEqual(handler._parse_smtp_config(), (None, True))

    def test_send_smtp_email_phases_ports_and_error_classification(self):
        cfg_465 = {
            "host": "smtp.gmail.com",
            "port": 465,
            "username": "alerts@example.test",
            "password": "test-app-password-value",
            "from_addr": "alerts@example.test",
            "header_from": "Argus AI <alerts@example.test>",
        }
        cfg_587 = {**cfg_465, "port": 587}

        # Non-global host blocked outside dev.
        with patch.object(handler, "_is_global_host", return_value=False):
            self.assertEqual(
                handler._send_smtp_email(cfg_465, "u@example.com", b"raw", "<m1>", "staging"),
                ("FAILED", False, None, "BLOCKED_PROVIDER", "SMTP_BLOCKED_HOST"),
            )

        # Port 465 happy path (even when quit raises).
        conn = MagicMock()
        conn.sock = MagicMock()
        conn.mail.return_value = (250, b"OK")
        conn.rcpt.return_value = (250, b"OK")
        conn.data.return_value = (250, b"OK")
        conn.quit.side_effect = OSError("quit reset")
        with (
            patch.object(handler, "_is_global_host", return_value=True),
            patch.object(handler.smtplib, "SMTP_SSL", return_value=conn),
        ):
            res = handler._send_smtp_email(cfg_465, "u@example.com", b"raw", "<m1>", "staging")
        self.assertEqual(res, ("PROVIDER_ACCEPTED", True, "<m1>", None, None))
        conn.close.assert_called_once()

        # Port 587 STARTTLS happy path.
        conn587 = MagicMock()
        conn587.sock = MagicMock()
        conn587.mail.return_value = (250, b"OK")
        conn587.rcpt.return_value = (251, b"OK")
        conn587.data.return_value = (250, b"OK")
        with (
            patch.object(handler, "_is_global_host", return_value=True),
            patch.object(handler.smtplib, "SMTP", return_value=conn587),
        ):
            res587 = handler._send_smtp_email(cfg_587, "u@example.com", b"raw", "<m2>", "staging")
        self.assertEqual(res587, ("PROVIDER_ACCEPTED", True, "<m2>", None, None))
        conn587.starttls.assert_called_once()

        # Phase 1 MAIL / RCPT non-250 and login error -> definite FAILED (called=False).
        for mail_ret, rcpt_ret, expected_code in (
            ((550, b"no"), (250, b"ok"), "SMTP_MAIL_550"),
            ((250, b"ok"), (550, b"no"), "SMTP_RCPT_550"),
        ):
            c = MagicMock()
            c.sock = MagicMock()
            c.mail.return_value = mail_ret
            c.rcpt.return_value = rcpt_ret
            with (
                patch.object(handler, "_is_global_host", return_value=True),
                patch.object(handler.smtplib, "SMTP_SSL", return_value=c),
            ):
                self.assertEqual(
                    handler._send_smtp_email(cfg_465, "u@example.com", b"raw", "<m>", "staging"),
                    ("FAILED", False, None, "BLOCKED_PROVIDER", expected_code),
                )

        c_auth = MagicMock()
        c_auth.sock = None
        c_auth.login.side_effect = handler.smtplib.SMTPAuthenticationError(535, b"bad auth")
        c_auth.close.side_effect = OSError("close err")
        with (
            patch.object(handler, "_is_global_host", return_value=True),
            patch.object(handler.smtplib, "SMTP_SSL", return_value=c_auth),
        ):
            self.assertEqual(
                handler._send_smtp_email(cfg_465, "u@example.com", b"raw", "<m>", "staging"),
                ("FAILED", False, None, "BLOCKED_PROVIDER", "SMTPAuthenticationError"),
            )

        # Deadline expired before connect -> FAILED (called=False).
        with (
            patch.object(handler, "_is_global_host", return_value=True),
            patch.object(handler.time, "monotonic", side_effect=[100.0, 107.0]),
        ):
            self.assertEqual(
                handler._send_smtp_email(cfg_465, "u@example.com", b"raw", "<m>", "staging"),
                ("FAILED", False, None, "BLOCKED_PROVIDER", "TimeoutError"),
            )

        # Phase 2 DATA: non-250 reply, SMTPDataError -> FAILED (called=True); TimeoutError -> UNCERTAIN.
        c_data_reject = MagicMock()
        c_data_reject.sock = MagicMock()
        c_data_reject.mail.return_value = (250, b"ok")
        c_data_reject.rcpt.return_value = (250, b"ok")
        c_data_reject.data.return_value = (552, b"too large")
        c_data_reject.close.side_effect = OSError("close err")
        with (
            patch.object(handler, "_is_global_host", return_value=True),
            patch.object(handler.smtplib, "SMTP_SSL", return_value=c_data_reject),
        ):
            self.assertEqual(
                handler._send_smtp_email(cfg_465, "u@example.com", b"raw", "<m>", "staging"),
                ("FAILED", True, None, "BLOCKED_PROVIDER", "SMTP_DATA_552"),
            )

        c_data_err = MagicMock()
        c_data_err.sock = MagicMock()
        c_data_err.mail.return_value = (250, b"ok")
        c_data_err.rcpt.return_value = (250, b"ok")
        c_data_err.data.side_effect = handler.smtplib.SMTPDataError(421, b"busy")
        with (
            patch.object(handler, "_is_global_host", return_value=True),
            patch.object(handler.smtplib, "SMTP_SSL", return_value=c_data_err),
        ):
            self.assertEqual(
                handler._send_smtp_email(cfg_465, "u@example.com", b"raw", "<m>", "staging"),
                ("FAILED", True, None, "BLOCKED_PROVIDER", "SMTP_DATA_421"),
            )

        c_data_timeout = MagicMock()
        c_data_timeout.sock = MagicMock()
        c_data_timeout.mail.return_value = (250, b"ok")
        c_data_timeout.rcpt.return_value = (250, b"ok")
        c_data_timeout.data.side_effect = TimeoutError("read timeout after DATA")
        with (
            patch.object(handler, "_is_global_host", return_value=True),
            patch.object(handler.smtplib, "SMTP_SSL", return_value=c_data_timeout),
        ):
            self.assertEqual(
                handler._send_smtp_email(cfg_465, "u@example.com", b"raw", "<m>", "staging"),
                ("UNCERTAIN", True, None, "PROVIDER_CALL_UNCERTAIN", "UNCERTAIN"),
            )
