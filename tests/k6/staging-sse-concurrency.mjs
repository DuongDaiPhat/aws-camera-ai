import fs from 'node:fs';
import path from 'node:path';

/**
 * PERF-SSE-001 — Kiem thu chiu tai ket noi dong thoi Server-Sent Events (GET /api/v1/events/stream?token=...).
 * Dung Node.js native fetch + AbortController (khong can cai package ngoai) vi k6 http.get mac dinh timeout tren stream vo han.
 *
 * Khong bao gio ghi token ra log hay file JSON.
 */

const BASE_URL = (process.env.BASE_URL || 'https://argusai-staging.duckdns.org/api/v1').replace(
  /\/$/,
  '',
);
const MODE = (process.env.PERF_MODE || 'staging').toLowerCase();
const CONCURRENCY = Number(process.env.SSE_CONCURRENCY || (MODE === 'smoke' ? 5 : 30));
const HOLD_SECONDS = Number(process.env.SSE_HOLD_SECONDS || (MODE === 'smoke' ? 8 : 20));
const P95_THRESHOLD_MS = Number(process.env.P95_THRESHOLD_MS || (MODE === 'smoke' ? 1500 : 1000));
const SUMMARY_PATH = process.env.SSE_SUMMARY_PATH || '';
const PERF_EMAIL = process.env.PERF_EMAIL || 'admin@camerai.local';
const PERF_PASSWORD = process.env.PERF_PASSWORD || 'Admin@12345';

function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1),
  );
  return sortedValues[idx];
}

async function resolveToken() {
  if (process.env.PERF_ACCESS_TOKEN) {
    return process.env.PERF_ACCESS_TOKEN.trim();
  }
  const loginRes = await fetch(`${BASE_URL}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: PERF_EMAIL, password: PERF_PASSWORD }),
  });
  if (!loginRes.ok) {
    throw new Error(
      `Dang nhap local that bai (${loginRes.status}). Can PERF_ACCESS_TOKEN cho Staging.`,
    );
  }
  const body = await loginRes.json();
  if (!body.accessToken) throw new Error('Khong nhan duoc accessToken tu /auth/login');
  return body.accessToken;
}

async function main() {
  const healthRes = await fetch(`${BASE_URL}/health`);
  if (!healthRes.ok) {
    throw new Error(`Health check that bai (${healthRes.status})`);
  }
  const health = await healthRes.json();
  const releaseVersion = health.version || 'unknown';
  const token = await resolveToken();

  console.log(
    `==> PERF-SSE-001 (mode=${MODE}, target=${BASE_URL}/events/stream, connections=${CONCURRENCY}, hold=${HOLD_SECONDS}s)`,
  );

  const startedAt = new Date().toISOString();
  const controllers = [];
  const handshakeMs = [];
  let connected = 0;
  let failed = 0;
  let droppedEarly = 0;
  let chunksReceived = 0;
  const statusCounts = {};

  const streamUrl = `${BASE_URL}/events/stream?token=${encodeURIComponent(token)}`;

  const tasks = Array.from({ length: CONCURRENCY }, async () => {
    const controller = new AbortController();
    controllers.push(controller);
    const t0 = performance.now();
    try {
      const res = await fetch(streamUrl, {
        headers: { Accept: 'text/event-stream' },
        signal: controller.signal,
      });
      const dt = performance.now() - t0;
      const statusKey = String(res.status);
      statusCounts[statusKey] = (statusCounts[statusKey] || 0) + 1;
      const ct = String(res.headers.get('content-type') || '');

      if (res.status === 200 && ct.includes('text/event-stream')) {
        connected += 1;
        handshakeMs.push(dt);
        if (res.body) {
          const reader = res.body.getReader();
          try {
            while (true) {
              const { done } = await reader.read();
              if (done) {
                if (!controller.signal.aborted) droppedEarly += 1;
                break;
              }
              chunksReceived += 1;
            }
          } catch (readErr) {
            if (!controller.signal.aborted) {
              droppedEarly += 1;
            }
          }
        }
      } else {
        failed += 1;
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        failed += 1;
      }
    }
  });

  // Cho mo ket noi va giu dong thoi trong HOLD_SECONDS giay
  await new Promise((resolve) => setTimeout(resolve, HOLD_SECONDS * 1000));
  for (const c of controllers) c.abort();
  await Promise.allSettled(tasks);

  handshakeMs.sort((a, b) => a - b);
  const avgMs =
    handshakeMs.length > 0 ? handshakeMs.reduce((sum, x) => sum + x, 0) / handshakeMs.length : 0;
  const p50Ms = percentile(handshakeMs, 50);
  const p90Ms = percentile(handshakeMs, 90);
  const p95Ms = percentile(handshakeMs, 95);
  const maxMs = handshakeMs.length > 0 ? handshakeMs[handshakeMs.length - 1] : 0;
  const minMs = handshakeMs.length > 0 ? handshakeMs[0] : 0;
  const errorRate = CONCURRENCY > 0 ? (failed + droppedEarly) / CONCURRENCY : 1;

  const passed =
    connected === CONCURRENCY &&
    droppedEarly === 0 &&
    errorRate <= 0.01 &&
    p95Ms <= P95_THRESHOLD_MS;

  const summary = {
    caseId: 'PERF-SSE-001',
    mode: MODE,
    startedAt,
    finishedAt: new Date().toISOString(),
    baseUrl: BASE_URL,
    releaseVersion,
    config: {
      concurrency: CONCURRENCY,
      holdSeconds: HOLD_SECONDS,
      p95ThresholdMs: P95_THRESHOLD_MS,
    },
    metrics: {
      attempted: CONCURRENCY,
      connected,
      failed,
      droppedEarly,
      chunksReceived,
      errorRate: Number(errorRate.toFixed(4)),
      handshakeMs: {
        min: Number(minMs.toFixed(2)),
        avg: Number(avgMs.toFixed(2)),
        p50: Number(p50Ms.toFixed(2)),
        p90: Number(p90Ms.toFixed(2)),
        p95: Number(p95Ms.toFixed(2)),
        max: Number(maxMs.toFixed(2)),
      },
      statusCounts,
    },
    passed,
  };

  if (SUMMARY_PATH) {
    fs.mkdirSync(path.dirname(SUMMARY_PATH), { recursive: true });
    fs.writeFileSync(SUMMARY_PATH, JSON.stringify(summary, null, 2), 'utf8');
  }

  console.log(
    `  Connected: ${connected}/${CONCURRENCY} | Dropped early: ${droppedEarly} | Error rate: ${(errorRate * 100).toFixed(2)}%`,
  );
  console.log(
    `  Handshake: min=${minMs.toFixed(1)}ms avg=${avgMs.toFixed(1)}ms p95=${p95Ms.toFixed(1)}ms max=${maxMs.toFixed(1)}ms (nguong <= ${P95_THRESHOLD_MS}ms)`,
  );
  console.log(`  Result   : ${passed ? 'PASS' : 'FAIL'}`);

  process.exit(passed ? 0 : 99);
}

main().catch((err) => {
  console.error('PERF-SSE-001 loi:', err?.message || err);
  process.exit(1);
});
