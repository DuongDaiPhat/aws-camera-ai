"""Send only notifications authorized by the internal notification API."""

import html
import ipaddress
import json
import logging
import os
import re
import smtplib
import socket
import ssl
import threading
import time
from datetime import UTC, datetime
from email import policy as email_policy
from email.mime.image import MIMEImage
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from email.utils import formataddr, formatdate, make_msgid, parseaddr
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from uuid import uuid4

import boto3
from botocore.config import Config
from botocore.exceptions import (
    BotoCoreError,
    ClientError,
    ConnectTimeoutError,
    EndpointConnectionError,
    NoCredentialsError,
    ParamValidationError,
    PartialCredentialsError,
)
from jsonschema import Draft202012Validator, FormatChecker

VALIDATOR = Draft202012Validator(
    json.loads(
        Path(__file__).with_name("queue-v1.schema.json").read_text(encoding="utf-8")
    ),
    format_checker=FormatChecker(),
)
LOGGER = logging.getLogger(__name__)
CLIENTS = {}
HTTP_TIMEOUT = 4
SDK_CONNECT_TIMEOUT = 2
SDK_READ_TIMEOUT = 4
SDK_BUDGET = SDK_CONNECT_TIMEOUT + SDK_READ_TIMEOUT
RESULT_BUDGET = HTTP_TIMEOUT + SDK_BUDGET
DELIVERY_BUDGET = SDK_BUDGET + RESULT_BUDGET
PHONE = re.compile(r"\+[1-9][0-9]{1,14}")
REGISTRATION_ID = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
)
DEFINITE_REJECTIONS = {
    "AccessDenied",
    "AccessDeniedException",
    "AccountSuspendedException",
    "AuthorizationError",
    "BadRequestException",
    "EndpointDisabled",
    "ExpiredTokenException",
    "InvalidParameter",
    "InvalidParameterException",
    "InvalidParameterValue",
    "InvalidRequestException",
    "InvalidSecurity",
    "KMSAccessDenied",
    "LimitExceededException",
    "MailFromDomainNotVerifiedException",
    "MessageRejected",
    "NotFound",
    "NotFoundException",
    "OutboundContactNotPermittedException",
    "ResourceNotFoundException",
    "SendingPausedException",
    "ThrottlingException",
    "TooManyRequestsException",
    "UnrecognizedClientException",
    "UnsupportedOperationException",
    "ValidationException",
}


class BlockedProviderError(Exception):
    """A delivery or deployment setting prevents the send."""


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ValueError("Backend redirects are not allowed")


BACKEND_OPENER = build_opener(NoRedirect)


def backend(path, *, method="GET", data=None):
    base = os.environ["INTERNAL_API_BASE_URL"].rstrip("/")
    origin = urlsplit(base)
    if (
        origin.scheme != "https"
        or not origin.hostname
        or origin.username is not None
        or origin.path != "/api/v1"
        or origin.query
        or origin.fragment
    ):
        raise ValueError("Expected HTTPS backend ending in /api/v1")
    token = os.environ["INTERNAL_SERVICE_TOKEN"]
    if len(token) < 32:
        raise ValueError("Internal token too short")
    request = Request(
        base + path,
        data=None if data is None else json.dumps(data).encode(),
        method=method,
        headers={"X-Internal-Token": token, "Content-Type": "application/json"},
    )
    with BACKEND_OPENER.open(request, timeout=HTTP_TIMEOUT) as response:
        return json.load(response)


def client(service):
    if service not in CLIENTS:
        CLIENTS[service] = boto3.client(
            service,
            region_name=os.environ["AWS_REGION"],
            config=Config(
                retries={"total_max_attempts": 1, "mode": "standard"},
                connect_timeout=SDK_CONNECT_TIMEOUT,
                read_timeout=SDK_READ_TIMEOUT,
            ),
        )
    return CLIENTS[service]


def personal_email_topic(topic):
    prefix = os.environ.get("SNS_EMAIL_TOPIC_PREFIX_ARN", "")
    match = re.fullmatch(
        r"arn:aws:sns:([a-z0-9-]+):[0-9]{12}:argusai-(dev|staging|production)-incident-email-user-",
        prefix,
    )
    return bool(
        match
        and match[1] == os.environ.get("AWS_REGION")
        and match[2] == os.environ.get("APP_ENV")
        and isinstance(topic, str)
        and topic.startswith(prefix)
        and REGISTRATION_ID.fullmatch(topic[len(prefix) :])
    )


def sole_confirmed_email(sns, topic, destination):
    if not isinstance(destination, str) or not destination:
        return False
    page = sns.list_subscriptions_by_topic(TopicArn=topic)
    subscriptions = page.get("Subscriptions", [])
    if page.get("NextToken") or len(subscriptions) != 1:
        return False
    subscription = subscriptions[0]
    return (
        subscription.get("TopicArn") == topic
        and subscription.get("Protocol") == "email"
        and subscription.get("Endpoint", "").lower() == destination.lower()
        and subscription.get("SubscriptionArn", "").startswith(topic + ":")
    )


MAX_IMAGE_BYTES = 2 * 1024 * 1024
IMAGE_CHUNK_BYTES = 65536
IMAGE_FETCH_TIMEOUT = 2
IMAGE_SUBTYPES = {"jpeg": "jpeg", "jpg": "jpeg", "png": "png", "webp": "webp"}
STRICT_EMAIL_RE = re.compile(
    r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$"
)


def _valid_email_addr(value):
    return isinstance(value, str) and len(value) <= 254 and bool(STRICT_EMAIL_RE.fullmatch(value))


def _parse_ses_sender(raw_value):
    if not isinstance(raw_value, str):
        return None
    cleaned = raw_value.strip()
    if (
        not cleaned
        or "," in cleaned
        or ";" in cleaned
        or any(ord(char) < 32 or ord(char) == 127 for char in cleaned)
    ):
        return None
    display_name, addr = parseaddr(cleaned)
    if not _valid_email_addr(addr):
        return None
    header_from = formataddr((display_name, addr)) if display_name else addr
    return addr, header_from


SMTP_ALLOWED_PORTS = {465, 587}
SMTP_HOST_RE = re.compile(r"^[A-Za-z0-9.-]+$")


def _has_ctrl(value):
    return any(ord(char) < 32 or ord(char) == 127 for char in value)


def _parse_smtp_config():
    raw_host = os.environ.get("SMTP_HOST", "").strip()
    raw_port = os.environ.get("SMTP_PORT", "").strip()
    username = os.environ.get("SMTP_USERNAME", "").strip()
    password = os.environ.get("SMTP_PASSWORD", "")
    raw_from = os.environ.get("SMTP_FROM_EMAIL", "").strip()
    if not any((raw_host, raw_port, username, password, raw_from)):
        return None, False
    if (
        not raw_host
        or not username
        or not password
        or len(raw_host) > 253
        or raw_host.startswith(".")
        or raw_host.endswith(".")
        or ".." in raw_host
        or not SMTP_HOST_RE.fullmatch(raw_host)
        or _has_ctrl(username)
        or _has_ctrl(password)
    ):
        return None, True
    port_text = raw_port or "465"
    try:
        port = int(port_text)
    except ValueError:
        return None, True
    if port not in SMTP_ALLOWED_PORTS:
        return None, True
    parsed_from = _parse_ses_sender(raw_from or username)
    if parsed_from is None:
        return None, True
    return (
        {
            "host": raw_host,
            "port": port,
            "username": username,
            "password": password,
            "from_addr": parsed_from[0],
            "header_from": parsed_from[1],
        },
        True,
    )


def _safe_http_url(url, env):
    if not url:
        return None
    parsed = urlsplit(url)
    if (
        not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or (parsed.scheme != "https" and not (env == "dev" and parsed.scheme == "http"))
    ):
        return None
    return parsed


def _is_global_host(hostname):
    try:
        infos = socket.getaddrinfo(hostname, None)
        return bool(infos) and all(
            ipaddress.ip_address(info[4][0]).is_global for info in infos
        )
    except (OSError, ValueError):
        return False


def _parse_incident_message(message, subject, env):
    lines = [line.strip() for line in message.splitlines() if line.strip()]
    prefix = f"[ArgusAI][{env.upper()}]"
    fallback_title = (
        subject[len(prefix) :].strip()
        if isinstance(subject, str) and subject.startswith(prefix)
        else ""
    )
    title = fallback_title or "Cảnh báo an toàn"
    fields = {}
    evidence_url = None
    app_url = None
    for idx, line in enumerate(lines):
        if idx == 0 and "CẢNH BÁO:" in line:
            title = line.split("CẢNH BÁO:", 1)[1].strip() or title
            continue
        cleaned = line.lstrip("- ").strip()
        for key in (
            "Mức độ",
            "Thời gian phát hiện",
            "Camera",
            "Khu vực",
            "Độ tin cậy nhận diện",
            "Mã sự kiện",
            "Liên kết ảnh hết hạn",
        ):
            if cleaned.startswith(f"{key}:"):
                fields[key] = cleaned.split(":", 1)[1].strip()
                break
        if _safe_http_url(line, env) is not None:
            prev = lines[idx - 1] if idx > 0 else ""
            if "Ảnh bằng chứng" in prev or "signed=" in line or "X-Amz-" in line:
                evidence_url = evidence_url or line
            else:
                app_url = app_url or line
    return title, fields, evidence_url, app_url


def _allowed_evidence_host(hostname):
    host = hostname.lower().rstrip(".")
    configured = [
        item.strip().lower().rstrip(".")
        for item in os.environ.get("EVIDENCE_IMAGE_ALLOWED_HOSTS", "").split(",")
        if item.strip()
    ]
    if configured:
        return host in configured
    region = os.environ.get("AWS_REGION", "").lower()
    if not region:
        return False
    s3_exact = {f"s3.{region}.amazonaws.com", "s3.amazonaws.com"}
    s3_suffixes = (
        f".s3.{region}.amazonaws.com",
        f".s3.dualstack.{region}.amazonaws.com",
        ".s3.amazonaws.com",
    )
    return host in s3_exact or host.endswith(s3_suffixes)


def _ses_suppression_reason(ses_client, destination):
    try:
        response = ses_client.get_suppressed_destination(EmailAddress=destination)
    except ClientError as error:
        if error.response.get("Error", {}).get("Code") == "NotFoundException":
            return None
        raise
    if isinstance(response, dict):
        suppressed = response.get("SuppressedDestination")
        if isinstance(suppressed, dict):
            reason = suppressed.get("Reason")
            if isinstance(reason, str) and reason.strip():
                return reason.strip().upper()
    return "SUPPRESSED"


def _fetch_evidence_image(url, env):
    parsed = _safe_http_url(url, env)
    if parsed is None or not _allowed_evidence_host(parsed.hostname):
        return None
    deadline = time.monotonic() + IMAGE_FETCH_TIMEOUT
    cancel_event = threading.Event()
    result = [None]

    def _download():
        try:
            if not _is_global_host(parsed.hostname):
                return
            req = Request(url, headers={"User-Agent": "ArgusAI-Sender/1.0"})
            socket_timeout = max(0.1, min(IMAGE_FETCH_TIMEOUT, deadline - time.monotonic()))
            with BACKEND_OPENER.open(req, timeout=socket_timeout) as resp:
                content_type = (
                    resp.headers.get("Content-Type", "")
                    .split(";")[0]
                    .strip()
                    .lower()
                )
                if not content_type.startswith("image/"):
                    return
                subtype = IMAGE_SUBTYPES.get(content_type.split("/", 1)[1])
                if subtype is None:
                    return
                encoding = (resp.headers.get("Content-Encoding") or "").strip().lower()
                if encoding not in ("", "identity"):
                    return
                raw_len = resp.headers.get("Content-Length")
                if raw_len is not None:
                    try:
                        expected_len = int(raw_len.strip())
                    except ValueError:
                        return
                    if expected_len <= 0 or expected_len > MAX_IMAGE_BYTES:
                        return
                else:
                    expected_len = None
                chunks = bytearray()
                while not cancel_event.is_set() and time.monotonic() < deadline:
                    chunk = resp.read(IMAGE_CHUNK_BYTES)
                    if not chunk:
                        if chunks and (expected_len is None or len(chunks) == expected_len):
                            result[0] = (bytes(chunks), subtype)
                        return
                    chunks.extend(chunk)
                    if len(chunks) > MAX_IMAGE_BYTES:
                        return
        except Exception:  # noqa: BLE001 -- Evidence fetch failure must never drop the incident alert
            return

    worker = threading.Thread(target=_download, daemon=True)
    worker.start()
    worker.join(timeout=max(0.01, deadline - time.monotonic()))
    cancel_event.set()
    return None if worker.is_alive() else result[0]


def _priority_badge(priority_text):
    upper = (priority_text or "").upper()
    if "P0" in upper:
        return "#b83350", "#fff0f3", "#f5d0d9", "P0 · KHẨN CẤP"
    if "P1" in upper:
        return "#c2410c", "#fff7ed", "#fed7aa", "P1 · NGUY CƠ CAO"
    if "P2" in upper:
        return "#b45309", "#fffbeb", "#fde68a", "P2 · CẦN CHÚ Ý"
    if "P3" in upper:
        return "#087ea4", "#ecfeff", "#a5f3fc", "P3 · GHI NHẬN"
    return "#087ea4", "#ecfeff", "#a5f3fc", "THÔNG BÁO"


def _build_ses_raw_email(
    header_from, destination, subject, message, env, *, allow_image=True, message_id=None
):
    title, fields, evidence_url, app_url = _parse_incident_message(message, subject, env)
    badge_bg, banner_bg, banner_border, badge_label = _priority_badge(fields.get("Mức độ", ""))
    image_data = _fetch_evidence_image(evidence_url, env) if allow_image else None

    alt = MIMEMultipart("alternative", policy=email_policy.SMTP)
    alt.attach(MIMEText(message, "plain", "utf-8"))

    if image_data is not None:
        image_block = """
          <tr>
            <td style="padding:20px 24px 8px 24px;">
              <div style="border-radius:14px;overflow:hidden;border:1px solid #e6e1ee;background-color:#f3f0f8;">
                <img src="cid:incident-snapshot" alt="Ảnh bằng chứng sự cố" width="532" style="display:block;width:100%;max-width:532px;max-height:320px;object-fit:cover;border:0;" />
              </div>
              <div style="font-size:12px;color:#797086;margin-top:8px;">
                Ảnh chụp tại thời điểm phát hiện · Đính kèm trực tiếp trong email
              </div>
            </td>
          </tr>"""
    elif evidence_url:
        expiry_text = fields.get("Liên kết ảnh hết hạn")
        expiry_html = (
            f'<div style="font-size:12px;color:#797086;margin-top:6px;">'
            f"Liên kết ảnh hết hạn: {html.escape(expiry_text)} · "
            "Sau khi hết hạn, mở sự kiện trên Argus AI để xem lại ảnh.</div>"
            if expiry_text
            else ""
        )
        image_block = f"""
          <tr>
            <td style="padding:16px 24px 4px 24px;">
              <div style="padding:12px 16px;border-radius:12px;background-color:#f3f0f8;border:1px solid #e6e1ee;font-size:13px;color:#5d556e;">
                <a href="{html.escape(evidence_url, quote=True)}" target="_blank" rel="noopener noreferrer" style="color:#8754e8;font-weight:600;">Xem ảnh bằng chứng</a>
                {expiry_html}
              </div>
            </td>
          </tr>"""
    else:
        image_block = """
          <tr>
            <td style="padding:16px 24px 4px 24px;">
              <div style="padding:12px 16px;border-radius:12px;background-color:#f3f0f8;border:1px solid #e6e1ee;font-size:13px;color:#5d556e;">
                Ảnh bằng chứng chưa sẵn sàng tại thời điểm gửi. Vui lòng mở Argus AI để xem chi tiết.
              </div>
            </td>
          </tr>"""

    rows = [
        ("Thời gian phát hiện", fields.get("Thời gian phát hiện", "Chưa xác định")),
        ("Camera", fields.get("Camera", "Chưa xác định")),
        ("Khu vực", fields.get("Khu vực", "Không gán khu vực")),
        ("Độ tin cậy AI", fields.get("Độ tin cậy nhận diện", "Chưa xác định")),
        ("Mã sự kiện", fields.get("Mã sự kiện", "N/A")),
    ]
    rows_html = ""
    for idx, (label, val) in enumerate(rows):
        border_css = "border-bottom:1px solid #e6e1ee;" if idx < len(rows) - 1 else ""
        rows_html += (
            f'<tr><td style="padding:10px 16px;font-size:13px;color:#5d556e;width:40%;{border_css}">'
            f"{html.escape(label)}</td>"
            f'<td style="padding:10px 16px;font-size:13px;font-weight:600;color:#241d36;overflow-wrap:anywhere;word-break:break-word;{border_css}">'
            f"{html.escape(val)}</td></tr>"
        )

    cta_html = ""
    if app_url:
        cta_html = f"""
          <tr>
            <td align="center" style="padding:20px 24px 24px 24px;">
              <a href="{html.escape(app_url, quote=True)}" target="_blank" rel="noopener noreferrer"
                 style="display:inline-block;background-color:#8754e8;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:13px 28px;border-radius:11px;">
                Xem chi tiết &amp; Xác nhận trên Argus AI →
              </a>
              <div style="font-size:12px;color:#797086;margin-top:12px;line-height:1.5;">
                Vui lòng mở Argus AI để kiểm tra tình huống và xử lý cảnh báo.
              </div>
            </td>
          </tr>"""

    settings_footer = (
        f' · <a href="{html.escape(app_url, quote=True)}" target="_blank" '
        'rel="noopener noreferrer" style="color:#8754e8;text-decoration:underline;">'
        "Quản lý hoặc tắt thông báo email trong Cài đặt Argus AI</a>"
        if app_url
        else ""
    )

    html_body = f"""<!DOCTYPE html>
<html lang="vi">
<head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width,initial-scale=1.0" /></head>
<body style="margin:0;padding:0;background-color:#f6f5fb;font-family:Inter,'Helvetica Neue','Segoe UI',Arial,sans-serif;color:#241d36;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f6f5fb;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:580px;background-color:#ffffff;border:1px solid #e6e1ee;border-radius:20px;overflow:hidden;">
          <tr>
            <td style="background-color:#221832;padding:20px 24px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td style="vertical-align:middle;">
                    <span style="display:inline-block;font-size:16px;font-weight:700;color:#ffffff;">Argus AI</span>
                    <span style="display:inline-block;margin-left:8px;padding:3px 9px;border-radius:999px;background-color:#34264c;color:#ded0fa;font-size:11px;font-weight:600;">{html.escape(env.upper())}</span>
                  </td>
                  <td align="right" style="vertical-align:middle;">
                    <span style="display:inline-block;padding:4px 10px;border-radius:999px;background-color:{badge_bg};color:#ffffff;font-size:12px;font-weight:700;">{badge_label}</span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="background-color:{banner_bg};border-bottom:1px solid {banner_border};padding:16px 24px;">
              <div style="font-size:12px;font-weight:700;color:{badge_bg};text-transform:uppercase;letter-spacing:0.6px;margin-bottom:4px;">Cảnh báo an toàn tức thời</div>
              <div style="font-size:20px;font-weight:700;color:#241d36;line-height:1.3;">{html.escape(title)}</div>
            </td>
          </tr>
          {image_block}
          <tr>
            <td style="padding:14px 24px 8px 24px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f3f0f8;border:1px solid #e6e1ee;border-radius:14px;">
                {rows_html}
              </table>
            </td>
          </tr>
          {cta_html}
          <tr>
            <td style="background-color:#f3f0f8;border-top:1px solid #e6e1ee;padding:14px 24px;text-align:center;font-size:11px;color:#797086;">
              Argus AI · Hệ thống giám sát an toàn tại nhà thông minh · Đây là email cảnh báo tự động{settings_footer}.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>"""

    alt.attach(MIMEText(html_body, "html", "utf-8"))

    resolved_subject = subject or f"[ArgusAI][{env.upper()}] {title}"
    if image_data is None:
        root = alt
    else:
        root = MIMEMultipart("related", policy=email_policy.SMTP)
        root.attach(alt)
        raw_img, subtype = image_data
        img = MIMEImage(raw_img, _subtype=subtype)
        img.add_header("Content-ID", "<incident-snapshot>")
        img.add_header("Content-Disposition", "inline", filename=f"incident-snapshot.{subtype}")
        root.attach(img)

    root["Subject"] = resolved_subject
    root["From"] = header_from
    root["To"] = destination
    if message_id is not None:
        root["Message-ID"] = message_id
        root["Date"] = formatdate(localtime=False)

    return root.as_bytes()


def _smtp_set_timeout(conn, deadline):
    rem = deadline - time.monotonic()
    if rem <= 0.05:
        raise TimeoutError("SMTP deadline exceeded")
    if conn is not None and conn.sock is not None:
        conn.sock.settimeout(rem)
    return rem


def _send_smtp_email(smtp_config, to_addr, raw_bytes, message_id, env):
    host = smtp_config["host"]
    port = smtp_config["port"]
    deadline = time.monotonic() + SDK_BUDGET
    if env != "dev" and not _is_global_host(host):
        return "FAILED", False, None, "BLOCKED_PROVIDER", "SMTP_BLOCKED_HOST"

    ssl_context = ssl.create_default_context()
    conn = None
    try:
        # Phase 1: pre-DATA (any error here guarantees the email was not sent).
        connect_timeout = min(SDK_CONNECT_TIMEOUT, _smtp_set_timeout(None, deadline))
        if port == 465:
            conn = smtplib.SMTP_SSL(host, port, timeout=connect_timeout, context=ssl_context)
        else:
            conn = smtplib.SMTP(host, port, timeout=connect_timeout)
            _smtp_set_timeout(conn, deadline)
            conn.ehlo()
            _smtp_set_timeout(conn, deadline)
            conn.starttls(context=ssl_context)
        _smtp_set_timeout(conn, deadline)
        conn.ehlo()
        _smtp_set_timeout(conn, deadline)
        conn.login(smtp_config["username"], smtp_config["password"])
        _smtp_set_timeout(conn, deadline)
        code, _ = conn.mail(smtp_config["from_addr"])
        if code != 250:
            conn.close()
            return "FAILED", False, None, "BLOCKED_PROVIDER", f"SMTP_MAIL_{code}"
        _smtp_set_timeout(conn, deadline)
        code, _ = conn.rcpt(to_addr)
        if code not in (250, 251):
            conn.close()
            return "FAILED", False, None, "BLOCKED_PROVIDER", f"SMTP_RCPT_{code}"
        _smtp_set_timeout(conn, deadline)
    except (OSError, smtplib.SMTPException, ValueError) as error:
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: BLE001, S110
                pass
        return "FAILED", False, None, "BLOCKED_PROVIDER", type(error).__name__

    # Phase 2: DATA (explicit SMTP rejection -> FAILED; drop/timeout -> UNCERTAIN).
    try:
        code, _ = conn.data(raw_bytes)
        if code == 250:
            try:
                conn.quit()
            except Exception:  # noqa: BLE001, S110 -- Message already accepted by server.
                pass
            return "PROVIDER_ACCEPTED", True, message_id, None, None
        return "FAILED", True, None, "BLOCKED_PROVIDER", f"SMTP_DATA_{code}"
    except smtplib.SMTPDataError as error:
        return "FAILED", True, None, "BLOCKED_PROVIDER", f"SMTP_DATA_{error.smtp_code}"
    except Exception:  # noqa: BLE001, S110 -- Fence ambiguous sends after DATA started.
        return "UNCERTAIN", True, None, "PROVIDER_CALL_UNCERTAIN", "UNCERTAIN"
    finally:
        try:
            conn.close()
        except Exception:  # noqa: BLE001, S110
            pass


def provider_request(delivery, notice_id):
    env = os.environ.get("APP_ENV")
    if env not in {"dev", "staging", "production"}:
        raise BlockedProviderError
    prefix = f"[ArgusAI][{env.upper()}]"
    channel = delivery["channel"]
    message = delivery.get("message")
    if not isinstance(message, str) or not message.startswith(prefix):
        raise BlockedProviderError

    if channel == "SNS_EMAIL":
        topic = delivery.get("topicArn")
        subject = delivery.get("subject")
        if not topic or (
            topic != os.environ.get("SNS_TOPIC_ARN") and not personal_email_topic(topic)
        ):
            raise BlockedProviderError
        if subject is not None and (
            not isinstance(subject, str)
            or not subject.startswith(prefix)
            or len(subject) >= 100
            or any(ord(char) < 32 or ord(char) == 127 for char in subject)
        ):
            raise BlockedProviderError
        raw_ses_from = os.environ.get("SES_FROM_EMAIL", "").strip()
        parsed_sender = _parse_ses_sender(raw_ses_from)
        destination = delivery.get("destination")
        if raw_ses_from and parsed_sender is None:
            LOGGER.warning("SES_FROM_EMAIL invalid; using SNS notificationId=%s", notice_id)
        if (
            parsed_sender is not None
            and personal_email_topic(topic)
            and _valid_email_addr(destination)
        ):
            return (
                "sesv2",
                "send_email",
                {
                    "FromEmailAddress": parsed_sender[0],
                    "Destination": {"ToAddresses": [destination]},
                },
                "MessageId",
            )
        smtp_config, smtp_configured = _parse_smtp_config()
        if smtp_configured and smtp_config is None:
            LOGGER.warning("SMTP config invalid; using SNS notificationId=%s", notice_id)
        if (
            smtp_config is not None
            and personal_email_topic(topic)
            and _valid_email_addr(destination)
        ):
            return ("smtp", "send_email", {"to_addr": destination}, "MessageId")
        fields = {"TopicArn": topic, "Message": message}
        if subject is not None:
            fields["Subject"] = subject
        return "sns", "publish", fields, "MessageId"

    destination = delivery.get("destination")
    if not isinstance(destination, str) or not PHONE.fullmatch(destination):
        raise BlockedProviderError
    if channel == "SNS_SMS":
        return (
            "sns",
            "publish",
            {"PhoneNumber": destination, "Message": message},
            "MessageId",
        )

    instance = os.environ.get("CONNECT_INSTANCE_ID")
    flow = os.environ.get("CONNECT_CONTACT_FLOW_ID")
    source = os.environ.get("CONNECT_SOURCE_PHONE_NUMBER")
    if (
        not instance
        or instance != delivery.get("instanceId")
        or not flow
        or flow != delivery.get("contactFlowId")
        or not source
        or source != delivery.get("sourcePhoneNumber")
        or not PHONE.fullmatch(source)
    ):
        raise BlockedProviderError
    fields = {
        "DestinationPhoneNumber": destination,
        "InstanceId": instance,
        "ContactFlowId": flow,
        "SourcePhoneNumber": source,
        "ClientToken": notice_id,
        "Attributes": {"message": message},
    }
    return "connect", "start_outbound_voice_contact", fields, "ContactId"


def has_budget(context, seconds):
    # Leave one extra second for response handling, validation, and serialization.
    return (
        context is None
        or context.get_remaining_time_in_millis() >= (seconds + 1) * 1000
    )


def require_budget(context, seconds):
    if not has_budget(context, seconds):
        raise TimeoutError("Insufficient Lambda time remaining")


def deliver(claim, job, context):
    if claim["mode"] == "DRY_RUN":
        reason = (
            "BLOCKED_PROVIDER"
            if claim.get("reason") == "BLOCKED_PROVIDER"
            else "LAB_DRY_RUN"
        )
        return "DRY_RUN", False, None, reason
    if claim["mode"] != "REAL":
        raise ValueError("Unknown claim mode")
    if os.environ.get("SENDER_DRY_RUN", "true").strip().lower() != "false":
        return "DRY_RUN", False, None, "SENDER_DRY_RUN"

    delivery = claim["delivery"]
    if delivery["channel"] != job["channel"] or not delivery.get("recipientRef"):
        raise ValueError("Claim delivery scope mismatch")
    lease = datetime.fromisoformat(claim["leaseUntil"])
    if lease.tzinfo is None:
        raise ValueError("Claim lease requires a timezone")
    if lease <= datetime.now(UTC):
        return "FAILED", False, None, "LEASE_EXPIRED"

    sns_client = None
    sns_fallback_fields = None
    try:
        service, operation, fields, id_key = provider_request(
            delivery, job["notificationId"]
        )
        topic = delivery.get("topicArn") if delivery["channel"] == "SNS_EMAIL" else None
        if personal_email_topic(topic):
            sns_client = client("sns")
            if not has_budget(context, DELIVERY_BUDGET + SDK_BUDGET):
                return "FAILED", False, None, "LAMBDA_TIME_BUDGET"
            if not sole_confirmed_email(sns_client, topic, delivery.get("destination")):
                raise BlockedProviderError
            sns_fallback_fields = {"TopicArn": topic, "Message": delivery["message"]}
            if delivery.get("subject") is not None:
                sns_fallback_fields["Subject"] = delivery["subject"]
        if service == "sesv2":
            parsed_sender = _parse_ses_sender(os.environ.get("SES_FROM_EMAIL", ""))
            inline_image_enabled = (
                os.environ.get("SES_INLINE_IMAGE_ENABLED", "false").strip().lower() == "true"
            )
            try:
                if not has_budget(context, DELIVERY_BUDGET + 2 * SDK_BUDGET + 1):
                    LOGGER.warning(
                        "SES skipped; falling back to SNS notificationId=%s reason=INSUFFICIENT_BUDGET",
                        job["notificationId"],
                    )
                    raise BlockedProviderError
                provider = client("sesv2")
                suppression_reason = _ses_suppression_reason(provider, delivery["destination"])
                if suppression_reason == "COMPLAINT":
                    LOGGER.warning(
                        "SES suppressed due to COMPLAINT; blocking delivery notificationId=%s reason=COMPLAINT",
                        job["notificationId"],
                    )
                    return "FAILED", False, None, "BLOCKED_PROVIDER"
                if suppression_reason is not None:
                    LOGGER.warning(
                        "SES skipped; falling back to SNS notificationId=%s reason=%s",
                        job["notificationId"],
                        suppression_reason,
                    )
                    raise BlockedProviderError
                allow_image = inline_image_enabled and has_budget(
                    context, DELIVERY_BUDGET + 2 * SDK_BUDGET + IMAGE_FETCH_TIMEOUT + 2
                )
                raw_bytes = _build_ses_raw_email(
                    parsed_sender[1],
                    delivery["destination"],
                    delivery.get("subject"),
                    delivery["message"],
                    os.environ["APP_ENV"],
                    allow_image=allow_image,
                )
                fields["Content"] = {"Raw": {"Data": raw_bytes}}
            except Exception as exc:  # noqa: BLE001 -- Fall back cleanly to confirmed SNS topic
                if not isinstance(exc, BlockedProviderError):
                    LOGGER.warning(
                        "SES preparation failed; falling back to SNS notificationId=%s errorCode=%s",
                        job["notificationId"],
                        _error_code(exc),
                    )
                service = "sns"
                operation = "publish"
                fields = sns_fallback_fields
                provider = sns_client
        elif service == "smtp":
            smtp_config, _ = _parse_smtp_config()
            inline_image_enabled = (
                os.environ.get("SES_INLINE_IMAGE_ENABLED", "false").strip().lower() == "true"
            )
            try:
                if not has_budget(context, DELIVERY_BUDGET + 2 * SDK_BUDGET + 1):
                    LOGGER.warning(
                        "SMTP skipped; falling back to SNS notificationId=%s reason=INSUFFICIENT_BUDGET",
                        job["notificationId"],
                    )
                    raise BlockedProviderError
                allow_image = inline_image_enabled and has_budget(
                    context, DELIVERY_BUDGET + 2 * SDK_BUDGET + IMAGE_FETCH_TIMEOUT + 2
                )
                message_id = make_msgid(domain=smtp_config["from_addr"].split("@", 1)[1])
                raw_bytes = _build_ses_raw_email(
                    smtp_config["header_from"],
                    delivery["destination"],
                    delivery.get("subject"),
                    delivery["message"],
                    os.environ["APP_ENV"],
                    allow_image=allow_image,
                    message_id=message_id,
                )
                fields = {
                    "smtp_config": smtp_config,
                    "to_addr": delivery["destination"],
                    "raw_bytes": raw_bytes,
                    "message_id": message_id,
                    "env": os.environ["APP_ENV"],
                }
            except Exception as exc:  # noqa: BLE001 -- Fall back cleanly to confirmed SNS topic
                if not isinstance(exc, BlockedProviderError):
                    LOGGER.warning(
                        "SMTP preparation failed; falling back to SNS notificationId=%s errorCode=%s",
                        job["notificationId"],
                        _error_code(exc),
                    )
                service = "sns"
                operation = "publish"
                fields = sns_fallback_fields
                provider = sns_client
        else:
            provider = sns_client if service == "sns" and sns_client is not None else client(service)
        send = None if service == "smtp" else getattr(provider, operation)
    except (BlockedProviderError, BotoCoreError, ClientError, KeyError):
        return "FAILED", False, None, "BLOCKED_PROVIDER"
    # Client creation can take time, so check the lease again immediately before sending.
    if lease <= datetime.now(UTC):
        return "FAILED", False, None, "LEASE_EXPIRED"

    if not has_budget(context, DELIVERY_BUDGET):
        return "FAILED", False, None, "LAMBDA_TIME_BUDGET"

    if service == "smtp":
        outcome_status, outcome_called, outcome_id, outcome_reason, error_code = (
            _send_smtp_email(
                fields["smtp_config"],
                fields["to_addr"],
                fields["raw_bytes"],
                fields["message_id"],
                fields["env"],
            )
        )
    else:
        outcome_status, outcome_called, outcome_id, outcome_reason, error_code = (
            _invoke_with_connect_retry(
                send, fields, id_key, service, job["notificationId"], context, lease
            )
        )
    if (
        service in ("sesv2", "smtp")
        and outcome_status == "FAILED"
        and outcome_reason == "BLOCKED_PROVIDER"
    ):
        provider_label = "SES" if service == "sesv2" else "SMTP"
        if (
            sns_client is not None
            and sns_fallback_fields is not None
            and lease > datetime.now(UTC)
            and has_budget(context, DELIVERY_BUDGET)
        ):
            LOGGER.warning(
                "%s send failed; falling back to SNS notificationId=%s errorCode=%s",
                provider_label,
                job["notificationId"],
                error_code,
            )
            fb_status, fb_called, fb_id, fb_reason, _ = _invoke_with_connect_retry(
                sns_client.publish,
                sns_fallback_fields,
                "MessageId",
                "sns",
                job["notificationId"],
                context,
                lease,
            )
            return fb_status, (outcome_called or fb_called), fb_id, fb_reason
        LOGGER.warning(
            "%s send failed without SNS fallback notificationId=%s errorCode=%s",
            provider_label,
            job["notificationId"],
            error_code,
        )
    return outcome_status, outcome_called, outcome_id, outcome_reason


def _error_code(exc):
    if isinstance(exc, ClientError):
        return exc.response.get("Error", {}).get("Code", "ClientError")
    return type(exc).__name__


def _invoke_provider_detail(send, fields, id_key):
    try:
        provider_id = send(**fields)[id_key]
        if isinstance(provider_id, str) and provider_id:
            return "PROVIDER_ACCEPTED", True, provider_id, None, None
    except (
        NoCredentialsError,
        PartialCredentialsError,
        ParamValidationError,
        ConnectTimeoutError,
        EndpointConnectionError,
    ) as error:
        return "FAILED", False, None, "BLOCKED_PROVIDER", type(error).__name__
    except ClientError as error:
        code = error.response.get("Error", {}).get("Code", "ClientError")
        if code in DEFINITE_REJECTIONS:
            return "FAILED", True, None, "BLOCKED_PROVIDER", code
    except Exception:  # noqa: BLE001, S110 -- Fence all ambiguous sends without logging provider PII.
        # After invocation an unexpected error can conceal provider acceptance.
        pass
    return "UNCERTAIN", True, None, "PROVIDER_CALL_UNCERTAIN", "UNCERTAIN"


def _invoke_with_connect_retry(send, fields, id_key, service, notification_id, context, lease):
    status, called, provider_id, reason, error_code = _invoke_provider_detail(
        send, fields, id_key
    )
    if (
        service != "sesv2"
        and status == "FAILED"
        and not called
        and error_code in ("ConnectTimeoutError", "EndpointConnectionError")
        and lease > datetime.now(UTC)
        and has_budget(context, DELIVERY_BUDGET)
    ):
        status, called, provider_id, reason, error_code = _invoke_provider_detail(
            send, fields, id_key
        )
    if service != "sesv2" and status == "FAILED":
        LOGGER.warning(
            "Provider send failed service=%s notificationId=%s errorCode=%s",
            service,
            notification_id,
            error_code,
        )
    return status, called, provider_id, reason, error_code


def invoke_provider(send, fields, id_key):
    return _invoke_provider_detail(send, fields, id_key)[:4]


def make_outcome(claim, job, context):
    status, provider_called, provider_id, reason = deliver(claim, job, context)
    outcome_id = str(uuid4())
    return {
        "schemaVersion": 1,
        "type": "notification.outcome",
        "messageId": outcome_id,
        "correlationId": job["eventId"],
        "occurredAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "payload": {
            "outcomeId": outcome_id,
            "notificationId": job["notificationId"],
            "eventId": job["eventId"],
            "ownerScopeId": job["ownerScopeId"],
            "attemptId": claim["attemptId"],
            "status": status,
            "providerCalled": provider_called,
            "providerId": provider_id,
            "reason": reason,
        },
    }


def process(message, context):
    VALIDATOR.validate(message)
    if message["type"] != "notification.job":
        raise ValueError("Expected notification.job")
    job = message["payload"]
    notice_id = job["notificationId"]
    path = f"/internal/notifications/{notice_id}"
    require_budget(context, HTTP_TIMEOUT)
    persisted = backend(path)
    if (
        message != persisted["envelope"]
        or message["messageId"] != notice_id
        or message["correlationId"] != job["eventId"]
    ):
        raise ValueError("Job differs from authorized DB envelope")

    result = persisted["cached_result"]
    if result is None:
        require_budget(context, HTTP_TIMEOUT + DELIVERY_BUDGET)
        claim = backend(
            path + "/claim",
            method="POST",
            data={
                "schemaVersion": 1,
                "claimId": notice_id,
                "eventId": job["eventId"],
                "expectedEventVersion": job["expectedEventVersion"],
            },
        )
        if claim["notificationId"] != notice_id:
            raise ValueError("Claim scope mismatch")
        if claim["disposition"] == "NO_OP":
            return
        if claim["disposition"] != "CLAIMED":
            raise ValueError("Expected an authorized claim")
        attempt_id = claim["attemptId"]
        if not isinstance(attempt_id, str) or not VALIDATOR.format_checker.conforms(
            attempt_id, "uuid"
        ):
            raise ValueError("Invalid attempt ID")
        result = make_outcome(claim, job, context)
        VALIDATOR.validate(result)
        require_budget(context, HTTP_TIMEOUT)
        result = backend(path + "/result", method="PUT", data=result)

    VALIDATOR.validate(result)
    outcome = result["payload"]
    if (
        result["type"] != "notification.outcome"
        or result["messageId"] != outcome["outcomeId"]
        or result["correlationId"] != job["eventId"]
        or any(
            outcome[key] != job[key]
            for key in ("notificationId", "eventId", "ownerScopeId")
        )
    ):
        raise ValueError("Outcome scope mismatch")
    require_budget(context, SDK_BUDGET)
    client("sqs").send_message(
        QueueUrl=os.environ["APPLICATION_RESULTS_QUEUE_URL"],
        MessageBody=json.dumps(result),
    )


def lambda_handler(event, context):
    failures = []
    for record in event["Records"]:
        try:
            process(json.loads(record["body"]), context)
        except Exception:  # noqa: BLE001 -- The SQS boundary must retain every failed input for retry.
            LOGGER.warning("Sender input failed messageId=%s", record["messageId"])
            failures.append({"itemIdentifier": record["messageId"]})
    return {"batchItemFailures": failures}
