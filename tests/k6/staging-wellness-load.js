import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * PERF-WELLNESS-001 — Kiem thu chiu tai WellnessView (polling 5s: GET /wellness-schedules & /wellness-checks).
 *
 * Mo phong 15 Caregiver/Viewer cung mo man hinh Cham soc suc khoe (WellnessView.tsx poll 5s)
 * ket hop kiem toan chi so p95, throughput va error rate tren AWS Staging.
 */

const BASE_URL = (__ENV.BASE_URL || 'https://argusai-staging.duckdns.org/api/v1').replace(
  /\/$/,
  '',
);
const TOKEN = (__ENV.PERF_ACCESS_TOKEN || '').trim();
const VUS = Number(__ENV.WELLNESS_VUS || 15);
const DURATION = __ENV.WELLNESS_DURATION || '30s';

const durAll = new Trend('wellness_all_duration_ms', true);
const durSchedules = new Trend('wellness_schedules_duration_ms', true);
const durChecks = new Trend('wellness_checks_duration_ms', true);
const reqsTotal = new Counter('wellness_reqs_total');
const errorRate = new Rate('wellness_error_rate');

export const options = {
  scenarios: {
    wellness_polling_load: {
      executor: 'constant-vus',
      vus: VUS,
      duration: DURATION,
      tags: { suite: 'PERF-WELLNESS-001' },
    },
  },
  thresholds: {
    wellness_all_duration_ms: ['p(95)<=500'],
    wellness_schedules_duration_ms: ['p(95)<=500'],
    wellness_checks_duration_ms: ['p(95)<=500'],
    wellness_error_rate: ['rate<=0.01'],
    http_req_failed: ['rate<=0.01'],
  },
};

export function setup() {
  if (!TOKEN) throw new Error('Thieu PERF_ACCESS_TOKEN cho PERF-WELLNESS-001.');
  return { ready: true };
}

export default function () {
  const headers = { Authorization: `Bearer ${TOKEN}` };

  const resSched = http.get(`${BASE_URL}/wellness-schedules`, {
    headers,
    timeout: '10s',
    tags: { endpoint: 'wellness_schedules' },
  });
  reqsTotal.add(1);
  durAll.add(resSched.timings.duration);
  durSchedules.add(resSched.timings.duration);
  errorRate.add(resSched.status === 200 ? 0 : 1);
  check(resSched, { 'GET /wellness-schedules 200': (r) => r.status === 200 });

  const resChecks = http.get(`${BASE_URL}/wellness-checks?page=1&pageSize=20`, {
    headers,
    timeout: '10s',
    tags: { endpoint: 'wellness_checks' },
  });
  reqsTotal.add(1);
  durAll.add(resChecks.timings.duration);
  durChecks.add(resChecks.timings.duration);
  errorRate.add(resChecks.status === 200 ? 0 : 1);
  check(resChecks, { 'GET /wellness-checks 200': (r) => r.status === 200 });

  // Nhịp nhanh hon 5s thuc te (0.5s) de tao ap luc tuong duong ~150 nguoi mo WellnessView dong thoi
  sleep(0.5);
}
