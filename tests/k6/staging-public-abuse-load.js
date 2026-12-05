import http from 'k6/http';
import { check } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * PERF-ABUSE-001 — Kiem thu chiu tai cac cong @Public & dau vao sai dinh dang o muc an toan (<= 40 req/s).
 *
 * Muc tieu (khong brute-force tai khoan Cognito that):
 * - POST /api/v1/webhooks/telegram (sai X-Telegram-Bot-Api-Secret-Token -> phai 401/403)
 * - POST /api/v1/auth/telegram/link (sai ma lien ket -> phai 400/401)
 * - POST /api/v1/auth/login (thieu truong bat buoc -> ValidationPipe chan 400 truoc Cognito)
 * - GET  /api/v1/events (Bearer JWT sai dinh dang -> JwtAuthGuard chan 401)
 * Xac minh 0 loi 5xx, do tre p95 <= 500ms, dong thoi kiem chung thieu rate-limit (HTTP 429 = 0).
 */

const BASE_URL = (__ENV.BASE_URL || 'https://argusai-staging.duckdns.org/api/v1').replace(
  /\/$/,
  '',
);
const RATE = Number(__ENV.ABUSE_RPS || 40);
const DURATION = __ENV.ABUSE_DURATION || '20s';

const durAll = new Trend('abuse_all_duration_ms', true);
const durTgWebhook = new Trend('abuse_tg_webhook_ms', true);
const durTgLink = new Trend('abuse_tg_link_ms', true);
const durLoginInvalid = new Trend('abuse_login_validation_ms', true);
const durBadJwt = new Trend('abuse_bad_jwt_ms', true);

const totalReqs = new Counter('abuse_reqs_total');
const count429 = new Counter('abuse_429_total');
const count5xx = new Counter('abuse_5xx_total');
const expected4xxRate = new Rate('abuse_expected_4xx_rate');

export const options = {
  scenarios: {
    public_abuse_safe: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: 10,
      maxVUs: 25,
      tags: { suite: 'PERF-ABUSE-001' },
    },
  },
  thresholds: {
    abuse_all_duration_ms: ['p(95)<=500'],
    abuse_5xx_total: ['count==0'],
    abuse_expected_4xx_rate: ['rate>=0.99'],
    abuse_429_total: ['count>=1'],
  },
};

export default function () {
  const pick = __ITER % 4;
  let res;
  let metric;
  let label;

  if (pick === 0) {
    label = 'webhooks_telegram';
    metric = durTgWebhook;
    res = http.post(
      `${BASE_URL}/webhooks/telegram`,
      JSON.stringify({ update_id: 999999000 + __ITER, message: { text: '/start' } }),
      {
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': 'perf-invalid-webhook-secret',
        },
        timeout: '8s',
        tags: { endpoint: label },
      },
    );
  } else if (pick === 1) {
    label = 'auth_telegram_link';
    metric = durTgLink;
    res = http.post(
      `${BASE_URL}/auth/telegram/link`,
      JSON.stringify({ token: 'perf-invalid-tg-link-token' }),
      {
        headers: { 'Content-Type': 'application/json' },
        timeout: '8s',
        tags: { endpoint: label },
      },
    );
  } else if (pick === 2) {
    label = 'auth_login_invalid_shape';
    metric = durLoginInvalid;
    res = http.post(`${BASE_URL}/auth/login`, JSON.stringify({ email: 'not-an-email' }), {
      headers: { 'Content-Type': 'application/json' },
      timeout: '8s',
      tags: { endpoint: label },
    });
  } else {
    label = 'events_bad_jwt';
    metric = durBadJwt;
    res = http.get(`${BASE_URL}/events?page=1&pageSize=5`, {
      headers: { Authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.invalidsig' },
      timeout: '8s',
      tags: { endpoint: label },
    });
  }

  totalReqs.add(1);
  durAll.add(res.timings.duration);
  metric.add(res.timings.duration);
  if (res.status === 429) count429.add(1);
  if (res.status >= 500 || res.status === 0) count5xx.add(1);
  const is4xx = res.status >= 400 && res.status < 500;
  expected4xxRate.add(is4xx ? 1 : 0);

  check(res, {
    [`${label} rejected cleanly with 4xx`]: (r) => r.status >= 400 && r.status < 500,
    [`${label} no 5xx`]: (r) => r.status > 0 && r.status < 500,
  });
}
