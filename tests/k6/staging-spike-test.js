import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * PERF-SPIKE-001 — Spike Test mo phong tinh huong bao chay/te nga khan cap:
 * nhieu nguoi than cung mo app dot ngot (5 VUs -> nhay thoc len 60 VUs trong 5s -> giu 25s -> ha ve 5 VUs kiem tra hoi phuc).
 */

const BASE_URL = (__ENV.BASE_URL || 'https://argusai-staging.duckdns.org/api/v1').replace(
  /\/$/,
  '',
);
const PERF_MODE = (__ENV.PERF_MODE || 'staging').toLowerCase();
const PERF_ACCESS_TOKEN = __ENV.PERF_ACCESS_TOKEN || '';
const PERF_EMAIL = __ENV.PERF_EMAIL || 'admin@camerai.local';
const PERF_PASSWORD = __ENV.PERF_PASSWORD || 'Admin@12345';
const THINK_TIME = Number(__ENV.THINK_TIME || 0.2);
const SPIKE_VUS = Number(__ENV.SPIKE_VUS || 60);

const spikeDuration = new Trend('spike_duration', true);
const spikeReqs = new Counter('spike_reqs');
const spikeErrorRate = new Rate('spike_error_rate');
const spike5xx = new Counter('spike_http_5xx');

const stages =
  PERF_MODE === 'smoke'
    ? [
        { duration: '5s', target: 2 },
        { duration: '3s', target: 8 },
        { duration: '8s', target: 8 },
        { duration: '4s', target: 2 },
        { duration: '5s', target: 2 },
      ]
    : [
        { duration: '15s', target: 5 }, // baseline truoc spike
        { duration: '5s', target: SPIKE_VUS }, // nhay vot dot ngot
        { duration: '25s', target: SPIKE_VUS }, // dinh spike
        { duration: '5s', target: 5 }, // giam dot ngot
        { duration: '25s', target: 5 }, // kiem tra kha nang tu hoi phuc (recovery)
        { duration: '5s', target: 0 },
      ];

export const options = {
  scenarios: {
    spike_scenario: {
      executor: 'ramping-vus',
      exec: 'runSpike',
      startVUs: 2,
      stages,
      gracefulRampDown: '10s',
    },
  },
  thresholds: {
    spike_duration: ['p(95)<=1200'],
    spike_error_rate: ['rate<=0.02'],
    http_req_failed: ['rate<=0.02'],
  },
};

export function setup() {
  const healthRes = http.get(`${BASE_URL}/health`, { timeout: '10s' });
  if (healthRes.status !== 200) {
    throw new Error(`Health check that bai (${healthRes.status})`);
  }
  const releaseVersion = healthRes.json('version') || 'unknown';

  let localToken = '';
  if (!PERF_ACCESS_TOKEN) {
    const loginRes = http.post(
      `${BASE_URL}/auth/login`,
      JSON.stringify({ email: PERF_EMAIL, password: PERF_PASSWORD }),
      { headers: { 'Content-Type': 'application/json' }, timeout: '10s' },
    );
    if (loginRes.status !== 200) {
      throw new Error(
        `Dang nhap that bai (${loginRes.status}). Can PERF_ACCESS_TOKEN cho Staging.`,
      );
    }
    localToken = loginRes.json('accessToken') || '';
  }

  const activeToken = PERF_ACCESS_TOKEN || localToken;
  const headers = { Authorization: `Bearer ${activeToken}` };
  const probeRes = http.get(`${BASE_URL}/events?pageSize=20`, { headers, timeout: '10s' });
  if (probeRes.status !== 200) {
    throw new Error(`Probe /events that bai (HTTP ${probeRes.status})`);
  }

  return {
    baseUrl: BASE_URL,
    mode: PERF_MODE,
    spikeVUs: PERF_MODE === 'smoke' ? 8 : SPIKE_VUS,
    releaseVersion,
    localToken: PERF_ACCESS_TOKEN ? '' : localToken,
  };
}

export function runSpike(data) {
  const token = PERF_ACCESS_TOKEN || data.localToken;
  const headers = { Authorization: `Bearer ${token}` };
  const roll = Math.random();

  let url = `${BASE_URL}/events?pageSize=20`;
  let tag = 'spike_events';
  if (roll < 0.25) {
    url = `${BASE_URL}/events/stats?windowHours=24`;
    tag = 'spike_stats';
  } else if (roll < 0.5) {
    url = `${BASE_URL}/cameras`;
    tag = 'spike_cameras';
  }

  const res = http.get(url, { headers, tags: { group: tag }, timeout: '12s' });
  if (res.status >= 500) spike5xx.add(1);
  const ok = check(res, { 'HTTP 200': (r) => r.status === 200 });
  spikeDuration.add(res.timings.duration);
  spikeReqs.add(1);
  spikeErrorRate.add(!ok);
  sleep(THINK_TIME);
}

export default function (data) {
  runSpike(data);
}
