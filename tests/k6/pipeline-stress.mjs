import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * PERF-PIPE-001 — Harness kiem thu hieu nang Pipeline dau-cuoi (Camera/MQTT -> Orchestrator -> DB/Queue -> SSE Alert).
 * Khong can cai them npm package (dung Node.js >= 18 native net/tls/fetch).
 *
 * Do du 4 chi so cua sheet 09_Hieu_nang:
 *   1. p95 dau-cuoi (s)        : nguong <= 3.0 s
 *   2. Throughput (events/s)   : nguong >= 20 events/s
 *   3. Error rate (%)          : nguong <= 1% (0.01)
 *   4. Backlog lon nhat (msgs) : nguong <= 50 messages (AWS SQS hoac Redis BullMQ)
 *
 * Bien moi truong:
 *   BASE_URL             Mac dinh http://127.0.0.1:3001/api/v1 (Staging: https://argusai-staging.duckdns.org/api/v1)
 *   MQTT_URL             Mac dinh mqtt://127.0.0.1:1883 (Staging EC2/VPC: mqtt://<broker-ip>:1883)
 *   MQTT_USERNAME        Tuy chon
 *   MQTT_PASSWORD        Tuy chon
 *   MQTT_TOPIC           Mac dinh frigate/events
 *   PERF_ACCESS_TOKEN    Cognito JWT (Staging) — neu bo trong se tu dang nhap local bang PERF_EMAIL/PERF_PASSWORD
 *   PERF_MODE            smoke | staging (mac dinh staging)
 *   TARGET_EPS           Toc do publish muc tieu events/s (mac dinh smoke=5, staging=25)
 *   WARMUP_SECONDS       Mac dinh smoke=3, staging=15
 *   RAMP_UP_SECONDS      Mac dinh smoke=3, staging=30
 *   HOLD_SECONDS         Mac dinh smoke=10, staging=60 (co the dat 600 cho 10 phut)
 *   DRAIN_SECONDS        Thoi gian cho nhan het SSE sau khi dung publish (mac dinh 5)
 *   SQS_QUEUE_URLS       Danh sach URL hang doi SQS cach nhau boi dau phay (tren AWS Staging)
 *   AWS_REGION           Mac dinh ap-southeast-1
 *   REDIS_HOST           Mac dinh 127.0.0.1 (neu khong truyen SQS_QUEUE_URLS, do backlog Redis BullMQ)
 *   REDIS_PORT           Mac dinh 6379
 *   SUMMARY_PATH         Duong dan xuat JSON tom tat (khong chua token/mat khau)
 */

const BASE_URL = (process.env.BASE_URL || 'http://127.0.0.1:3001/api/v1').replace(/\/$/, '');
const MQTT_URL = process.env.MQTT_URL || 'mqtt://127.0.0.1:1883';
const MQTT_USERNAME = process.env.MQTT_USERNAME || '';
const MQTT_PASSWORD = process.env.MQTT_PASSWORD || '';
const MQTT_TOPIC = process.env.MQTT_TOPIC || 'frigate/events';
const MODE = (process.env.PERF_MODE || 'staging').toLowerCase();

const TARGET_EPS = Number(process.env.TARGET_EPS || (MODE === 'smoke' ? 5 : 25));
const WARMUP_SECONDS = Number(process.env.WARMUP_SECONDS || (MODE === 'smoke' ? 3 : 15));
const RAMP_UP_SECONDS = Number(process.env.RAMP_UP_SECONDS || (MODE === 'smoke' ? 3 : 30));
const HOLD_SECONDS = Number(process.env.HOLD_SECONDS || (MODE === 'smoke' ? 10 : 60));
const DRAIN_SECONDS = Number(process.env.DRAIN_SECONDS || 5);

const P95_THRESHOLD_S = Number(process.env.P95_THRESHOLD_S || 3.0);
const THROUGHPUT_THRESHOLD_EPS = Number(
  process.env.THROUGHPUT_THRESHOLD_EPS || (MODE === 'smoke' ? 3 : 20),
);
const ERROR_THRESHOLD = Number(process.env.ERROR_THRESHOLD || 0.01);
const BACKLOG_THRESHOLD = Number(process.env.BACKLOG_THRESHOLD || 50);

const SQS_QUEUE_URLS = (process.env.SQS_QUEUE_URLS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const AWS_REGION = process.env.AWS_REGION || 'ap-southeast-1';
const REDIS_HOST = process.env.REDIS_HOST || '127.0.0.1';
const REDIS_PORT = Number(process.env.REDIS_PORT || 6379);

const PERF_EMAIL = process.env.PERF_EMAIL || 'admin@camerai.local';
const PERF_PASSWORD = process.env.PERF_PASSWORD || 'Admin@12345';

const RUN_TAG = `perf-pipe-${Date.now().toString(36)}`;
const STAMP = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const SUMMARY_PATH =
  process.env.SUMMARY_PATH ||
  path.join('artifacts', 'perf', `k6-summary-pipe-${MODE}-${STAMP}.json`);

// -------------------- Minimal Zero-Dep MQTT 3.1.1 Client --------------------
function encodeVarInt(value) {
  const bytes = [];
  let x = value;
  do {
    let encoded = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) encoded |= 0x80;
    bytes.push(encoded);
  } while (x > 0);
  return Buffer.from(bytes);
}

function encodeMqttString(str) {
  const buf = Buffer.from(str, 'utf8');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(buf.length, 0);
  return Buffer.concat([len, buf]);
}

function buildConnectPacket({ clientId, username, password, keepAlive = 60 }) {
  let flags = 0x02; // Clean session
  const parts = [encodeMqttString(clientId)];
  if (username) {
    flags |= 0x80;
    parts.push(encodeMqttString(username));
    if (password) {
      flags |= 0x40;
      parts.push(encodeMqttString(password));
    }
  }
  const variableHeader = Buffer.concat([
    encodeMqttString('MQTT'),
    Buffer.from([0x04, flags, (keepAlive >> 8) & 0xff, keepAlive & 0xff]),
  ]);
  const payload = Buffer.concat(parts);
  const rem = encodeVarInt(variableHeader.length + payload.length);
  return Buffer.concat([Buffer.from([0x10]), rem, variableHeader, payload]);
}

function buildPublishPacket(topic, message) {
  const topicBuf = encodeMqttString(topic);
  const msgBuf = Buffer.from(message, 'utf8');
  const rem = encodeVarInt(topicBuf.length + msgBuf.length);
  return Buffer.concat([Buffer.from([0x30]), rem, topicBuf, msgBuf]); // QoS 0
}

function connectMqtt(urlStr, username, password) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const isTls = parsed.protocol === 'mqtts:';
    const port = Number(parsed.port || (isTls ? 8883 : 1883));
    const host = parsed.hostname;
    const sock = isTls ? tls.connect({ host, port }) : net.createConnection({ host, port });

    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        sock.destroy();
        reject(new Error(`MQTT connect timeout tai ${host}:${port}`));
      }
    }, 10_000);

    sock.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });

    sock.once(isTls ? 'secureConnect' : 'connect', () => {
      const pkt = buildConnectPacket({
        clientId: `perf-pipe-${Math.random().toString(16).slice(2, 10)}`,
        username,
        password,
      });
      sock.write(pkt);
    });

    sock.on('data', (chunk) => {
      if (!settled && chunk.length >= 4 && chunk[0] === 0x20) {
        settled = true;
        clearTimeout(timer);
        if (chunk[3] !== 0x00) {
          sock.destroy();
          reject(new Error(`MQTT CONNACK tu choi voi ma ${chunk[3]}`));
          return;
        }
        const pingTimer = setInterval(() => {
          if (!sock.destroyed) sock.write(Buffer.from([0xc0, 0x00]));
        }, 25_000);
        resolve({
          publish(topic, payloadStr) {
            if (sock.destroyed) throw new Error('MQTT socket da dong');
            sock.write(buildPublishPacket(topic, payloadStr));
          },
          close() {
            clearInterval(pingTimer);
            if (!sock.destroyed) {
              sock.write(Buffer.from([0xe0, 0x00]));
              sock.end();
            }
          },
        });
      }
    });
  });
}

// -------------------- Queue Backlog Poller (AWS SQS or Redis BullMQ) --------------------
function redisCommand(host, port, args) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let data = '';
    const timer = setTimeout(() => {
      sock.destroy();
      resolve(null);
    }, 1500);
    sock.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    sock.on('connect', () => {
      const cmd =
        `*${args.length}\r\n` + args.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join('');
      sock.write(cmd);
    });
    sock.on('data', (chunk) => {
      data += chunk.toString('utf8');
      if (data.includes('\r\n')) {
        clearTimeout(timer);
        sock.end();
        const line = data.split('\r\n')[0];
        if (line.startsWith(':')) resolve(Number(line.slice(1)));
        else resolve(0);
      }
    });
  });
}

async function sampleBacklog() {
  if (SQS_QUEUE_URLS.length > 0) {
    let total = 0;
    for (const qUrl of SQS_QUEUE_URLS) {
      try {
        const { stdout } = await execFileAsync('aws', [
          'sqs',
          'get-queue-attributes',
          '--region',
          AWS_REGION,
          '--queue-url',
          qUrl,
          '--attribute-names',
          'ApproximateNumberOfMessages',
          'ApproximateNumberOfMessagesNotVisible',
          '--output',
          'json',
        ]);
        const attrs = JSON.parse(stdout).Attributes || {};
        total += Number(attrs.ApproximateNumberOfMessages || 0);
        total += Number(attrs.ApproximateNumberOfMessagesNotVisible || 0);
      } catch {
        // Bo qua loi tam thoi khi lay mau SQS
      }
    }
    return { source: 'aws-sqs', backlog: total };
  }

  // Fallback Local Docker Redis BullMQ
  const wait =
    (await redisCommand(REDIS_HOST, REDIS_PORT, ['LLEN', 'bull:face-recognition:wait'])) ?? 0;
  const active =
    (await redisCommand(REDIS_HOST, REDIS_PORT, ['LLEN', 'bull:face-recognition:active'])) ?? 0;
  const delayed =
    (await redisCommand(REDIS_HOST, REDIS_PORT, ['ZCARD', 'bull:face-recognition:delayed'])) ?? 0;
  return { source: 'redis-bullmq', backlog: wait + active + delayed };
}

// -------------------- Helpers --------------------
function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

async function resolveToken() {
  if (process.env.PERF_ACCESS_TOKEN) return process.env.PERF_ACCESS_TOKEN.trim();
  const res = await fetch(`${BASE_URL}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: PERF_EMAIL, password: PERF_PASSWORD }),
  });
  if (!res.ok) {
    throw new Error(
      `Dang nhap that bai (${res.status}). Hay truyen PERF_ACCESS_TOKEN cho Staging.`,
    );
  }
  const body = await res.json();
  return body.accessToken;
}

async function fetchCameraSlugs(token) {
  const res = await fetch(`${BASE_URL}/cameras`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Lay /cameras that bai (${res.status})`);
  const body = await res.json();
  const list = Array.isArray(body.data) ? body.data : [];
  const slugs = list.filter((c) => c && c.isEnabled !== false && c.slug).map((c) => c.slug);
  if (slugs.length === 0) {
    throw new Error('Khong tim thay camera nao dang bat (isEnabled=true) de publish su kien MQTT.');
  }
  return slugs;
}

async function main() {
  const healthRes = await fetch(`${BASE_URL}/health`);
  if (!healthRes.ok) throw new Error(`Health check that bai (${healthRes.status})`);
  const health = await healthRes.json();
  const releaseVersion = health.version || 'unknown';

  const token = await resolveToken();
  const cameraSlugs = await fetchCameraSlugs(token);
  const mqttClient = await connectMqtt(MQTT_URL, MQTT_USERNAME, MQTT_PASSWORD);

  console.log(
    `==> PERF-PIPE-001 (mode=${MODE}, api=${BASE_URL}, mqtt=${MQTT_URL}, cameras=${cameraSlugs.length}, target=${TARGET_EPS} events/s)`,
  );
  console.log(
    `    Warm-up=${WARMUP_SECONDS}s | Ramp-up=${RAMP_UP_SECONDS}s | Hold=${HOLD_SECONDS}s | Drain=${DRAIN_SECONDS}s | RunTag=${RUN_TAG}`,
  );

  // Mo kenh SSE nghe canh bao thoi gian thuc truoc khi publish MQTT
  const sseAbort = new AbortController();
  const pendingByDetectedAt = new Map(); // detectedAt ISO -> { sentPerfMs, measured }
  const measuredLatenciesMs = [];
  let measuredReceived = 0;
  let warmupReceived = 0;

  const sseRes = await fetch(`${BASE_URL}/events/stream?token=${encodeURIComponent(token)}`, {
    headers: { Accept: 'text/event-stream' },
    signal: sseAbort.signal,
  });
  if (!sseRes.ok || !sseRes.body) {
    mqttClient.close();
    throw new Error(`Mo luong SSE that bai (${sseRes.status})`);
  }

  const sseReaderPromise = (async () => {
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLines = block
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trim());
          if (dataLines.length === 0) continue;
          try {
            const payload = JSON.parse(dataLines.join('\n'));
            const ev = payload.event || payload;
            const det = ev?.detectedAt;
            if (det && pendingByDetectedAt.has(det)) {
              const meta = pendingByDetectedAt.get(det);
              pendingByDetectedAt.delete(det);
              const dtMs = performance.now() - meta.sentPerfMs;
              if (meta.measured) {
                measuredLatenciesMs.push(dtMs);
                measuredReceived += 1;
              } else {
                warmupReceived += 1;
              }
            }
          } catch {
            // Bo qua heartbeat/non-JSON SSE
          }
        }
      }
    } catch {
      // Abort binh thuong khi ket thuc test
    }
  })();

  // Poll backlog hang doi moi 1 giay
  let maxBacklog = 0;
  let backlogSource = SQS_QUEUE_URLS.length > 0 ? 'aws-sqs' : 'redis-bullmq';
  const backlogSamples = [];
  const backlogTimer = setInterval(async () => {
    const sample = await sampleBacklog();
    backlogSource = sample.source;
    backlogSamples.push(sample.backlog);
    if (sample.backlog > maxBacklog) maxBacklog = sample.backlog;
  }, 1000);

  const startedAt = new Date().toISOString();
  const baseEpochMs = Date.now();
  let seq = 0;
  let warmupSent = 0;
  let measuredSent = 0;
  let publishErrors = 0;

  function sendOne(measured) {
    seq += 1;
    const slug = cameraSlugs[(seq - 1) % cameraSlugs.length];
    // Unique millisecond timestamp -> detectedAt ISO doc nhat de khop chinh xac voi SSE
    const uniqueMs = baseEpochMs + seq;
    const detectedIso = new Date(uniqueMs).toISOString();
    const frameTimeSec = uniqueMs / 1000;

    const msg = {
      type: 'new',
      after: {
        id: `${RUN_TAG}-${seq}`,
        camera: slug,
        frame_time: frameTimeSec,
        start_time: frameTimeSec,
        label: 'person',
        score: 0.91,
        top_score: 0.91,
        current_zones: [],
        entered_zones: [],
        has_snapshot: false,
        has_clip: false,
      },
    };

    try {
      pendingByDetectedAt.set(detectedIso, { sentPerfMs: performance.now(), measured });
      mqttClient.publish(MQTT_TOPIC, JSON.stringify(msg));
      if (measured) measuredSent += 1;
      else warmupSent += 1;
    } catch {
      pendingByDetectedAt.delete(detectedIso);
      publishErrors += 1;
    }
  }

  async function runStage(seconds, startEps, endEps, measured) {
    if (seconds <= 0) return;
    const ticksPerSec = 10;
    const totalTicks = seconds * ticksPerSec;
    let carry = 0;
    for (let tick = 0; tick < totalTicks; tick++) {
      const progress = totalTicks > 1 ? tick / (totalTicks - 1) : 1;
      const currentEps = startEps + (endEps - startEps) * progress;
      carry += currentEps / ticksPerSec;
      while (carry >= 1) {
        sendOne(measured);
        carry -= 1;
      }
      await new Promise((r) => setTimeout(r, 1000 / ticksPerSec));
    }
  }

  // Pha 1: Warm-up
  const warmupEps = Math.max(1, Math.round(TARGET_EPS * 0.25));
  await runStage(WARMUP_SECONDS, warmupEps, warmupEps, false);

  // Pha 2 + 3: Ramp-up + Hold (tinh vao ket qua do)
  const measureStartPerf = performance.now();
  await runStage(RAMP_UP_SECONDS, warmupEps, TARGET_EPS, true);
  await runStage(HOLD_SECONDS, TARGET_EPS, TARGET_EPS, true);
  const measureEndPerf = performance.now();

  // Cho nhan not su kien SSE dang xu ly trong ong dan
  await new Promise((r) => setTimeout(r, DRAIN_SECONDS * 1000));

  clearInterval(backlogTimer);
  sseAbort.abort();
  await sseReaderPromise;
  mqttClient.close();

  measuredLatenciesMs.sort((a, b) => a - b);
  const p50Ms = percentile(measuredLatenciesMs, 50);
  const p90Ms = percentile(measuredLatenciesMs, 90);
  const p95Ms = percentile(measuredLatenciesMs, 95);
  const maxMs =
    measuredLatenciesMs.length > 0 ? measuredLatenciesMs[measuredLatenciesMs.length - 1] : 0;
  const avgMs =
    measuredLatenciesMs.length > 0
      ? measuredLatenciesMs.reduce((s, x) => s + x, 0) / measuredLatenciesMs.length
      : 0;

  const measureDurationSec = (measureEndPerf - measureStartPerf) / 1000;
  const throughputEps = measureDurationSec > 0 ? measuredReceived / measureDurationSec : 0;
  const missingMeasured = Math.max(0, measuredSent - measuredReceived);
  const errorRate = measuredSent > 0 ? (missingMeasured + publishErrors) / measuredSent : 1;
  const p95Seconds = p95Ms / 1000;

  const passed =
    p95Seconds <= P95_THRESHOLD_S &&
    throughputEps >= THROUGHPUT_THRESHOLD_EPS &&
    errorRate <= ERROR_THRESHOLD &&
    maxBacklog <= BACKLOG_THRESHOLD;

  const summary = {
    caseId: 'PERF-PIPE-001',
    mode: MODE,
    runTag: RUN_TAG,
    startedAt,
    finishedAt: new Date().toISOString(),
    baseUrl: BASE_URL,
    mqttUrl: MQTT_URL,
    mqttTopic: MQTT_TOPIC,
    releaseVersion,
    cameraCount: cameraSlugs.length,
    cameraSlugs,
    config: {
      targetEps: TARGET_EPS,
      warmupSeconds: WARMUP_SECONDS,
      rampUpSeconds: RAMP_UP_SECONDS,
      holdSeconds: HOLD_SECONDS,
      drainSeconds: DRAIN_SECONDS,
      thresholds: {
        p95Seconds: P95_THRESHOLD_S,
        throughputEps: THROUGHPUT_THRESHOLD_EPS,
        errorRate: ERROR_THRESHOLD,
        maxBacklog: BACKLOG_THRESHOLD,
      },
    },
    metrics: {
      warmupSent,
      warmupReceived,
      measuredSent,
      measuredReceived,
      missingMeasured,
      publishErrors,
      e2eLatencySeconds: {
        avg: Number((avgMs / 1000).toFixed(4)),
        p50: Number((p50Ms / 1000).toFixed(4)),
        p90: Number((p90Ms / 1000).toFixed(4)),
        p95: Number(p95Seconds.toFixed(4)),
        max: Number((maxMs / 1000).toFixed(4)),
      },
      throughputEventsPerSec: Number(throughputEps.toFixed(2)),
      errorRate: Number(errorRate.toFixed(4)),
      backlogSource,
      maxBacklogMessages: maxBacklog,
      backlogSamplesCount: backlogSamples.length,
    },
    cleanupSql: `DELETE FROM events WHERE dedup_key LIKE 'frigate:%:${RUN_TAG}-%';`,
    passed,
  };

  fs.mkdirSync(path.dirname(SUMMARY_PATH), { recursive: true });
  fs.writeFileSync(SUMMARY_PATH, JSON.stringify(summary, null, 2), 'utf8');

  console.log('');
  console.log('==================== KET QUA PERF-PIPE-001 ====================');
  console.log(
    `  p95 dau-cuoi      : ${p95Seconds.toFixed(3)} s  (avg ${(avgMs / 1000).toFixed(3)}s, max ${(maxMs / 1000).toFixed(3)}s | nguong <= ${P95_THRESHOLD_S}s)`,
  );
  console.log(
    `  Throughput        : ${throughputEps.toFixed(2)} events/s  (${measuredReceived}/${measuredSent} nhan qua SSE | nguong >= ${THROUGHPUT_THRESHOLD_EPS} events/s)`,
  );
  console.log(
    `  Error rate        : ${(errorRate * 100).toFixed(2)}%  (missing=${missingMeasured}, pubErr=${publishErrors} | nguong <= ${ERROR_THRESHOLD * 100}%)`,
  );
  console.log(
    `  Backlog lon nhat  : ${maxBacklog} messages  (nguon: ${backlogSource} | nguong <= ${BACKLOG_THRESHOLD})`,
  );
  console.log(`  Summary JSON      : ${SUMMARY_PATH}`);
  console.log(`  Don dep DB test   : ${summary.cleanupSql}`);
  console.log(`  Ket luan          : ${passed ? 'PASS' : 'FAIL'}`);

  process.exit(passed ? 0 : 99);
}

main().catch((err) => {
  console.error('PERF-PIPE-001 loi:', err?.message || err);
  process.exit(1);
});
