import http from 'k6/http';
import { check } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * PERF-AUTH-002 — Bao het han token dong loat (POST /auth/refresh + SSE reconnect storm).
 *
 * Mo phong tinh huong nhieu tab/thiet bi cung het han access token (60 phut Cognito TTL):
 * - 15 VUs goi dong loat POST /api/v1/auth/refresh voi refresh token het han / sai;
 * - 15 VUs goi dong loat GET  /api/v1/events/stream?token=<expired_jwt> (reconnect storm).
 * Do do tre xu ly 401, xac minh 0 loi 5xx va kiem tra tac dong tren t3.small.
 */

const BASE_URL = (__ENV.BASE_URL || 'https://argusai-staging.duckdns.org/api/v1').replace(
  /\/$/,
  '',
);
const DURATION = __ENV.AUTH2_DURATION || '20s';

const durRefresh = new Trend('auth2_refresh_storm_ms', true);
const durSseExpired = new Trend('auth2_sse_expired_storm_ms', true);
const durAll = new Trend('auth2_all_duration_ms', true);
const totalReqs = new Counter('auth2_reqs_total');
const count5xx = new Counter('auth2_5xx_total');
const clean401Rate = new Rate('auth2_clean_401_rate');

export const options = {
  scenarios: {
    refresh_token_storm: {
      executor: 'constant-vus',
      exec: 'runRefreshStorm',
      vus: 15,
      duration: DURATION,
      tags: { scenario: 'refresh_storm' },
    },
    sse_expired_reconnect_storm: {
      executor: 'constant-vus',
      exec: 'runSseExpiredStorm',
      vus: 15,
      duration: DURATION,
      tags: { scenario: 'sse_expired_storm' },
    },
  },
  thresholds: {
    auth2_all_duration_ms: ['p(95)<=500'],
    auth2_refresh_storm_ms: ['p(95)<=500'],
    auth2_sse_expired_storm_ms: ['p(95)<=500'],
    auth2_5xx_total: ['count==0'],
    auth2_clean_401_rate: ['rate>=0.99'],
  },
};

export function runRefreshStorm() {
  const res = http.post(
    `${BASE_URL}/auth/refresh`,
    JSON.stringify({ refreshToken: `perf-expired-refresh-token-${__VU}-${__ITER}` }),
    {
      headers: { 'Content-Type': 'application/json' },
      timeout: '8s',
      tags: { endpoint: 'auth_refresh' },
    },
  );
  totalReqs.add(1);
  durAll.add(res.timings.duration);
  durRefresh.add(res.timings.duration);
  if (res.status >= 500 || res.status === 0) count5xx.add(1);
  const ok4xx =
    res.status === 401 || res.status === 400 || res.status === 403 || res.status === 409;
  clean401Rate.add(ok4xx ? 1 : 0);

  check(res, {
    'POST /auth/refresh rejects invalid/expired with 4xx (400/401/403/409)': (r) =>
      r.status === 401 || r.status === 400 || r.status === 403 || r.status === 409,
    'POST /auth/refresh no 5xx': (r) => r.status > 0 && r.status < 500,
  });
}

export function runSseExpiredStorm() {
  const fakeExpiredJwt =
    'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJwZXJmLXRlc3QiLCJleHAiOjE3MDAwMDAwMDB9.invalid_sig';
  const res = http.get(`${BASE_URL}/events/stream?token=${encodeURIComponent(fakeExpiredJwt)}`, {
    headers: { Accept: 'text/event-stream' },
    timeout: '8s',
    tags: { endpoint: 'sse_expired_reconnect' },
  });
  totalReqs.add(1);
  durAll.add(res.timings.duration);
  durSseExpired.add(res.timings.duration);
  if (res.status >= 500 || res.status === 0) count5xx.add(1);
  clean401Rate.add(res.status === 401 ? 1 : 0);

  check(res, {
    'SSE expired token rejected cleanly with 401': (r) => r.status === 401,
    'SSE expired token no 5xx': (r) => r.status > 0 && r.status < 500,
  });
}
