import http from 'k6/http';
import { check } from 'k6';
import { Counter, Gauge, Rate, Trend } from 'k6/metrics';

/**
 * PERF-NET-001 — Kiem chung thieu nen HTTP (gzip/br) o API Staging (V4) & tai cong @Public /mediamtx/authorize (V8).
 *
 * Muc tieu:
 * 1. Kiem tra header Content-Encoding tren /api/v1/auth/config, /api/docs-json va /api/v1/events (neu co token)
 *    khi client gui Accept-Encoding: gzip, br.
 * 2. Chay tai an toan 25 VUs x 20s vao POST /api/v1/mediamtx/authorize (endpoint @Public di qua Caddy /api/*)
 *    de do do tre 401, xac minh khong co rate-limit (HTTP 429) va khong gay 5xx.
 *
 * Khong luu token vao setup_data de tranh lo secret trong --summary-export JSON.
 */

const BASE_URL = (__ENV.BASE_URL || 'https://argusai-staging.duckdns.org/api/v1').replace(
  /\/$/,
  '',
);
const ORIGIN_URL = BASE_URL.replace(/\/api\/v1$/, '');
const TOKEN = (__ENV.PERF_ACCESS_TOKEN || '').trim();
const VUS = Number(__ENV.NET_VUS || 25);
const DURATION = __ENV.NET_DURATION || '20s';

const mediamtxDur = new Trend('net_mediamtx_auth_duration_ms', true);
const mediamtxReqs = new Counter('net_mediamtx_auth_reqs');
const mediamtxRateLimited = new Counter('net_mediamtx_429_total');
const mediamtx5xx = new Counter('net_mediamtx_5xx_total');
const mediamtx401Rate = new Rate('net_mediamtx_401_rate');

const apiCompressedRate = new Rate('net_api_compressed_rate');
const uncompressedBytesGauge = new Gauge('net_api_largest_uncompressed_bytes');

export const options = {
  scenarios: {
    compression_audit: {
      executor: 'shared-iterations',
      exec: 'runCompressionAudit',
      vus: 1,
      iterations: 1,
      startTime: '0s',
      tags: { scenario: 'compression_audit' },
    },
    mediamtx_public_load: {
      executor: 'constant-vus',
      exec: 'runMediaMtxPublicLoad',
      vus: VUS,
      duration: DURATION,
      startTime: '2s',
      tags: { scenario: 'mediamtx_public_load' },
    },
  },
  thresholds: {
    net_mediamtx_auth_duration_ms: ['p(95)<=500'],
    net_mediamtx_5xx_total: ['count==0'],
    net_api_compressed_rate: ['rate>=1'],
  },
};

function getHeaderCaseInsensitive(headers, name) {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === lower) return String(v);
  }
  return '';
}

export function runCompressionAudit() {
  const probes = [
    { name: 'auth_config', url: `${BASE_URL}/auth/config`, headers: {} },
    { name: 'swagger_docs_json', url: `${ORIGIN_URL}/api/docs-json`, headers: {} },
  ];
  if (TOKEN) {
    probes.push({
      name: 'events_list_20',
      url: `${BASE_URL}/events?page=1&pageSize=20`,
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
  }

  let largestBytes = 0;
  const auditResults = [];

  for (const p of probes) {
    const res = http.get(p.url, {
      headers: {
        ...p.headers,
        'Accept-Encoding': 'gzip, br',
      },
      timeout: '10s',
      tags: { endpoint: p.name },
    });

    const contentEncoding = getHeaderCaseInsensitive(res.headers, 'content-encoding');
    const xPoweredBy = getHeaderCaseInsensitive(res.headers, 'x-powered-by');
    const bodyBytes = res.body ? String(res.body).length : 0;
    const isCompressed = /gzip|br|deflate|zstd/i.test(contentEncoding);

    if (res.status === 200 && bodyBytes > largestBytes) {
      largestBytes = bodyBytes;
    }

    // Chi tinh tieu chi nen cho payload JSON >= 1 KB (auth/config chi 276B)
    if (res.status === 200 && bodyBytes >= 1024) {
      apiCompressedRate.add(isCompressed ? 1 : 0);
      check(res, {
        [`${p.name} HTTP 200`]: (r) => r.status === 200,
        [`${p.name} has Content-Encoding gzip/br`]: () => isCompressed,
      });
    }

    auditResults.push({
      name: p.name,
      status: res.status,
      bodyBytes,
      contentEncoding: contentEncoding || 'NONE',
      xPoweredBy: xPoweredBy || 'NONE',
      durationMs: Math.round(res.timings.duration * 100) / 100,
    });
  }

  uncompressedBytesGauge.add(largestBytes);
  console.log(
    `===PERF_NET_AUDIT_START===\n${JSON.stringify(auditResults)}\n===PERF_NET_AUDIT_END===`,
  );
}

export function runMediaMtxPublicLoad() {
  const res = http.post(
    `${BASE_URL}/mediamtx/authorize`,
    JSON.stringify({
      action: 'read',
      protocol: 'webrtc',
      path: 'cam_1_nhan',
      query: 'token=perf-invalid-token-audit',
    }),
    {
      headers: { 'Content-Type': 'application/json' },
      timeout: '10s',
      tags: { endpoint: 'mediamtx_authorize' },
    },
  );

  mediamtxReqs.add(1);
  mediamtxDur.add(res.timings.duration);
  mediamtx401Rate.add(res.status === 401 ? 1 : 0);
  if (res.status === 429) mediamtxRateLimited.add(1);
  if (res.status >= 500 || res.status === 0) mediamtx5xx.add(1);

  check(res, {
    'mediamtx/authorize rejects invalid token with 401': (r) => r.status === 401,
    'mediamtx/authorize no 5xx': (r) => r.status > 0 && r.status < 500,
  });
}
