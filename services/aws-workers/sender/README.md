# Notification Sender

The Lambda consumes the notification jobs queue, matches each job to its durable
backend envelope, and claims the attempt before requesting a provider send. It
stores the outcome through the internal API before publishing it to the shared
Results queue. When SQS delivery retries, a cached outcome is republished
unchanged. A backend `NO_OP` completes the job. A busy claim or a failed result
write or publication is returned to the event source mapping for retry.

## Build and configure

Run from the repository root.

```sh
python services/aws-workers/build.py --worker sender
```

The build writes `services/aws-workers/.build/sender.zip`. Deploy with Python
3.12 on x86_64, handler `handler.lambda_handler`, and a 30-second timeout
(increase timeout to **45 seconds** and memory to **>= 256 MB** when enabling
`SES_FROM_EMAIL` to cover inline snapshot fetch and SNS fallback headroom). Configure
the notification jobs event source mapping with a batch size of 1 and enable
`ReportBatchItemFailures`. An existing function configured for a stub handler
needs the handler setting updated when this ZIP is deployed.

| Setting                                                                         | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AWS_REGION`                                                                    | Lambda runtime Region.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `APPLICATION_RESULTS_QUEUE_URL`                                                 | Shared Results queue URL for the same environment.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `INTERNAL_API_BASE_URL`                                                         | Reachable HTTPS backend URL ending in `/api/v1`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `INTERNAL_SERVICE_TOKEN`                                                        | Internal API token with at least 32 characters.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `APP_ENV`                                                                       | `dev`, `staging`, or `production`. The worker checks the matching `[ArgusAI][ENV]` prefix before a provider call.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `SENDER_DRY_RUN`                                                                | Defaults to `true`. Set to `false` for a deployment authorized for real sends by the backend.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `SNS_TOPIC_ARN`                                                                 | Exact email topic authorized by the backend.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `SNS_EMAIL_TOPIC_PREFIX_ARN`                                                    | Prefix ARN for per-user personal email topics (`arn:aws:sns:<region>:<account>:argusai-<env>-incident-email-user-`). Required for personal email opt-in verification (`sole_confirmed_email`) and SES delivery.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `SES_FROM_EMAIL`                                                                | Optional verified Amazon SES sender address on a DKIM-verified domain (e.g. `Argus AI <alerts@example.com>`, do not use `@gmail.com`). Applies **only** to verified personal email topics (`SNS_EMAIL_TOPIC_PREFIX_ARN`) with a valid ASCII `destination`; shared topics always use SNS. Requires `ses:SendEmail` and `ses:SendRawEmail` IAM permissions and **SES Production access** (out of Sandbox) to send to unverified recipients. On definite SES rejection (`MessageRejected`, `AccessDeniedException`, `TooManyRequestsException`, `LimitExceededException`, `SendingPausedException`, etc.), automatically falls back to the confirmed SNS topic when lease and time budget remain. |
| `SES_INLINE_IMAGE_ENABLED`                                                      | Defaults to `false` (privacy-first: keeps the expiring S3 presigned link in the HTML card instead of embedding permanent home snapshots into email inboxes). Set to `true` only if the team explicitly opts in to inline CID snapshot attachments.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `CONNECT_INSTANCE_ID`, `CONNECT_CONTACT_FLOW_ID`, `CONNECT_SOURCE_PHONE_NUMBER` | Required for real Connect calls. Values must match the claim. The source phone number uses E.164 format.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

SNS SMS uses the E.164 destination issued by the backend. Connect provides the
backend message as the `message` contact attribute and uses the notification ID
as the Connect client token. Configure the contact flow to consume that attribute.

The SNS, SESv2, and Connect clients use one SDK attempt. A request that might have
reached the provider without a confirmed response produces an `UNCERTAIN`
outcome. If the process lost its result before persisting it, the backend claim
fence governs a subsequent job delivery. `PROVIDER_ACCEPTED` means the provider
accepted the request. Confirming delivery or acknowledgement is a separate action.

## Verify locally

Use a Python 3.12 virtual environment.

```sh
python -m pip install -r services/aws-workers/sender/requirements.txt coverage
python services/aws-workers/verify_sender.py
```

The gate requires both metrics to exceed 90% and writes the split counts to
`services/aws-workers/.build/sender-coverage.json`. The unit
tests stub the internal API and AWS clients.
