"""Send and look up eVoice template calls without exposing credentials."""

import argparse
import json
import os
import re
import sys
from collections.abc import Mapping
from http.client import HTTPResponse
from typing import NoReturn
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

VOICE_API = "https://voiceapi.esms.vn/MainService.svc/json/"
VIETNAM_MOBILE = re.compile(r"\+84[35789][0-9]{8}")
CALL_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
REJECTED_CALL_CODES = {"102", "103", "104", "105"}
DEFAULT_HTTP_TIMEOUT_SECONDS = 4
# Keep network time below the Sender's outbound call budget.
MAX_HTTP_TIMEOUT_SECONDS = 4
MAX_RESPONSE_BYTES = 16 * 1024
TEMPLATE_VARIABLE_COUNT = 3
MAX_TEMPLATE_VARIABLE_LENGTH = 80
MAX_TEST_CONTACTS = 3


class EVoiceConfigError(ValueError):
    """The authorized test call does not match the Sender configuration."""


class EVoiceRejected(ValueError):
    """The provider rejected the call before accepting it."""


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(
        self,
        req: Request,
        fp: HTTPResponse,
        code: int,
        msg: str,
        headers: object,
        newurl: str,
    ) -> NoReturn:
        raise ValueError("eVoice redirects are not allowed")


OPENER = build_opener(NoRedirect)


def credentials() -> dict[str, str]:
    key = os.environ.get("EVOICE_API_KEY")
    secret = os.environ.get("EVOICE_SECRET_KEY")
    if not key or not secret:
        raise EVoiceConfigError("Missing eVoice credentials")
    return {"ApiKey": key, "SecretKey": secret}


def read_http_timeout() -> int:
    configured = os.getenv(
        "EVOICE_HTTP_TIMEOUT_SECONDS", str(DEFAULT_HTTP_TIMEOUT_SECONDS)
    )
    if (
        not re.fullmatch(r"[0-9]", configured)
        or not 1 <= int(configured) <= MAX_HTTP_TIMEOUT_SECONDS
    ):
        raise EVoiceConfigError("Invalid eVoice HTTP timeout")
    return int(configured)


def request_fields(
    delivery: Mapping[str, object], *, destination: str, environment: str | None
) -> dict[str, str | int]:
    voice = delivery.get("evoice")
    recipient = delivery.get("recipientRef")
    phones = {
        phone.strip()
        for phone in (
            os.getenv("EVOICE_TEST_PHONES") or os.getenv("EVOICE_TEST_PHONE") or ""
        ).split(",")
        if phone.strip()
    }
    if (
        environment != "staging"
        or os.getenv("NOTIFICATION_VOICE_PROVIDER") != "evoice"
        or not VIETNAM_MOBILE.fullmatch(destination)
        or destination not in phones
        or len(phones) > MAX_TEST_CONTACTS
        or any(not VIETNAM_MOBILE.fullmatch(phone) for phone in phones)
        or not isinstance(recipient, str)
        or not recipient.startswith("contact:")
        or not isinstance(voice, dict)
    ):
        raise EVoiceConfigError("eVoice requires an authorized Staging test contact")
    template = os.getenv("EVOICE_TEMPLATE_ID")
    variables = voice.get("variables")
    if (
        not template
        or template != voice.get("templateId")
        or not isinstance(variables, list)
        or len(variables) != TEMPLATE_VARIABLE_COUNT
        or any(
            not isinstance(value, str)
            or not value.strip()
            or len(value) > MAX_TEMPLATE_VARIABLE_LENGTH
            or "|" in value
            or not value.isprintable()
            for value in variables
        )
    ):
        raise EVoiceConfigError("Invalid eVoice template or variables")
    fields: dict[str, str | int] = {
        **credentials(),
        "timeout": read_http_timeout(),
        "TemplateId": template,
        # The template API documents the domestic Vietnamese number format.
        "Phone": "0" + destination[3:],
        "VariableListStr": "||".join(variables),
    }
    callback = os.getenv("EVOICE_CALLBACK_URL")
    if callback:
        url = urlsplit(callback)
        if (
            url.scheme != "https"
            or not url.hostname
            or url.username is not None
            or url.path != "/api/v1/webhooks/evoice"
            or url.query
            or url.fragment
        ):
            raise EVoiceConfigError("Invalid eVoice callback URL")
        fields["CallbackUrl"] = callback
    return fields


def request_json(
    operation: str, fields: Mapping[str, str], *, timeout: int
) -> dict[str, object]:
    request = Request(VOICE_API + operation + "?" + urlencode(fields))
    with OPENER.open(request, timeout=timeout) as response:
        body = response.read(MAX_RESPONSE_BYTES + 1)
    if len(body) > MAX_RESPONSE_BYTES:
        raise ValueError("eVoice response exceeded size limit")
    data = json.loads(body)
    if not isinstance(data, dict):
        raise TypeError("Invalid eVoice response")
    return data


def send_call(*, timeout: int, **fields: str) -> dict[str, str]:
    data = request_json("MakeCallTemplate_V2", fields, timeout=timeout)
    code = str(data.get("CodeResult"))
    if code in REJECTED_CALL_CODES:
        raise EVoiceRejected("eVoice rejected the call")
    call_id = data.get("SMSID")
    if (
        code != "100"
        or not isinstance(call_id, str)
        or not CALL_ID.fullmatch(call_id.strip())
    ):
        raise ValueError("Call acceptance is unconfirmed")
    return {"SMSID": call_id.strip()}


def read_status(call_id: str) -> dict[str, str | int | None]:
    if not CALL_ID.fullmatch(call_id):
        raise ValueError("Invalid eVoice call ID")
    data = request_json(
        "GetSendStatus",
        {**credentials(), "ReferenceId": call_id},
        timeout=read_http_timeout(),
    )
    if str(data.get("CodeResponse")) != "100":
        raise ValueError("Call status is unavailable")
    # The provider combines a failed call and a missed call in NOANSWERED.
    provider_status = str(data.get("callstatus", "")).upper().replace(" ", "")
    status = {
        "ANSWERED": "ANSWERED",
        "NOANSWER": "NOT_ANSWERED_OR_FAILED",
        "NOANSWERED": "NOT_ANSWERED_OR_FAILED",
    }.get(provider_status, "UNKNOWN")
    duration = str(data.get("callduration", ""))
    return {
        "providerId": call_id,
        "status": status,
        "durationSeconds": int(duration)
        if re.fullmatch(r"[0-9]{1,8}", duration)
        else None,
    }


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Read the status of an existing eVoice call"
    )
    parser.add_argument("provider_id", help="eVoice ID recorded by Sender")
    args = parser.parse_args()
    try:
        result = read_status(args.provider_id)
    except (TypeError, ValueError, OSError):
        # URL and provider responses can contain credentials and call data.
        parser.exit(
            1, "Unable to verify eVoice call status. Check the ID and configuration.\n"
        )
    sys.stdout.write(json.dumps(result) + "\n")


if __name__ == "__main__":
    main()
