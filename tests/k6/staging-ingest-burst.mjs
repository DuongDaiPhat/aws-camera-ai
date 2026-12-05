import fs from 'node:fs';
import net from 'node:net';
import { createRequire } from 'node:module';

/**
 * PERF-INGEST-001 — Kiem thu tac nghen hang doi MQTT noi tiep (V1) tren AWS Staging VPC.
 *
 * So sanh 2 pha burst 40 su kien MQTT frigate/events tren cung 1 processingQueue cua MqttConsumerService:
 * - Phase A (no_media): has_snapshot=false, has_clip=false -> do toc do ghi DB thuan.
 * - Phase B (with_media_fetch): has_snapshot=true -> buoc synchronizeMedia() goi HTTP fetch() dong bo
 *   sang Frigate Edge ngay trong chuoi Promise duy nhat (V1 head-of-line blocking).
 *
 * Chi dung track_id tien to `perf-ingest-` (loai PERSON_DETECTED P3, khong gui canh bao ngoai)
 * va tu dong don sach 100% ban ghi synthetic trong PostgreSQL sau khi do.
 */

const MQTT_HOST = process.env.MQTT_HOST || '172.31.42.169';
const MQTT_PORT = Number(process.env.MQTT_PORT || 1883);
const MQTT_TOPIC = process.env.MQTT_TOPIC || 'frigate/events';
const CAMERA_SLUG = process.env.CAMERA_SLUG || 'cam_1_nhan';
const BURST_COUNT_A = Number(process.env.BURST_COUNT_A || process.env.BURST_COUNT || 40);
const BURST_COUNT_B = Number(process.env.BURST_COUNT_B || 100);
const BURST_GAP_MS = Number(process.env.BURST_GAP_MS || 10);
const DRAIN_TIMEOUT_MS = Number(process.env.DRAIN_TIMEOUT_MS || 25000);
const SUMMARY_FILE = process.env.SUMMARY_FILE || '';
const DATABASE_URL = process.env.DATABASE_URL || '';

function encodeRemainingLength(length) {
  const bytes = [];
  let x = length;
  do {
    let encodedByte = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) encodedByte |= 128;
    bytes.push(encodedByte);
  } while (x > 0);
  return Buffer.from(bytes);
}

function mqttString(str) {
  const buf = Buffer.from(str, 'utf8');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(buf.length, 0);
  return Buffer.concat([len, buf]);
}

function buildMqttConnect(clientId) {
  const variableHeader = Buffer.concat([mqttString('MQTT'), Buffer.from([0x04, 0x02, 0x00, 0x3c])]);
  const payload = mqttString(clientId);
  const rem = encodeRemainingLength(variableHeader.length + payload.length);
  return Buffer.concat([Buffer.from([0x10]), rem, variableHeader, payload]);
}

function buildMqttPublish(topic, messageStr) {
  const topicBuf = mqttString(topic);
  const payloadBuf = Buffer.from(messageStr, 'utf8');
  const rem = encodeRemainingLength(topicBuf.length + payloadBuf.length);
  return Buffer.concat([Buffer.from([0x30]), rem, topicBuf, payloadBuf]);
}

async function connectMqtt(host, port, clientId) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`MQTT connect timeout ${host}:${port}`));
    }, 8000);

    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    socket.once('connect', () => {
      socket.write(buildMqttConnect(clientId));
    });

    socket.once('data', (chunk) => {
      clearTimeout(timer);
      if (chunk.length >= 4 && chunk[0] === 0x20 && chunk[3] === 0x00) {
        resolve({
          publish(topic, payloadObj) {
            socket.write(buildMqttPublish(topic, JSON.stringify(payloadObj)));
          },
          close() {
            try {
              socket.write(Buffer.from([0xe0, 0x00]));
            } catch {
              // ignore
            }
            socket.end();
          },
        });
      } else {
        socket.destroy();
        reject(new Error(`MQTT CONNACK loi: ${chunk.toString('hex')}`));
      }
    });
  });
}

function stats(values) {
  if (!values.length) return { count: 0, min: 0, p50: 0, avg: 0, p95: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (p) =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const r2 = (v) => Math.round(v * 100) / 100;
  return {
    count: sorted.length,
    min: r2(sorted[0]),
    p50: r2(pick(50)),
    avg: r2(sum / sorted.length),
    p95: r2(pick(95)),
    max: r2(sorted[sorted.length - 1]),
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadPgPool() {
  const require = createRequire(import.meta.url);
  for (const candidate of ['pg', '/workspace/node_modules/pg', '/app/node_modules/pg']) {
    try {
      const mod = require(candidate);
      return mod.Pool;
    } catch {
      // try next
    }
  }
  throw new Error('Khong tim thay module pg trong container orchestrator.');
}

async function runBurstPhase(mqtt, pool, runPrefix, phaseName, hasSnapshot, burstCount) {
  const published = new Map();
  const phaseStart = Date.now();

  for (let i = 1; i <= burstCount; i += 1) {
    const trackId = `${runPrefix}-${phaseName}-${String(i).padStart(3, '0')}`;
    const nowMs = Date.now();
    const nowSec = nowMs / 1000;
    published.set(trackId, { seq: i, publishedAtMs: nowMs });

    mqtt.publish(MQTT_TOPIC, {
      type: 'new',
      after: {
        id: trackId,
        camera: CAMERA_SLUG,
        label: 'person',
        score: 0.91,
        start_time: nowSec,
        frame_time: nowSec,
        has_snapshot: hasSnapshot,
        has_clip: false,
        current_zones: [],
        entered_zones: [],
        box: [120, 120, 320, 520],
      },
    });
    if (BURST_GAP_MS > 0) await sleep(BURST_GAP_MS);
  }

  const publishWindowMs = Date.now() - phaseStart;
  const trackIds = [...published.keys()];

  // Poll Postgres cho toi khi du BURST_COUNT ban ghi hoac het DRAIN_TIMEOUT_MS
  const deadline = Date.now() + DRAIN_TIMEOUT_MS;
  let rows = [];
  while (Date.now() < deadline) {
    const res = await pool.query(
      `SELECT id, track_id, EXTRACT(EPOCH FROM created_at) * 1000 AS created_ms
       FROM events
       WHERE track_id = ANY($1::text[])`,
      [trackIds],
    );
    rows = res.rows;
    if (rows.length >= burstCount) break;
    await sleep(150);
  }

  const totalDrainMs = Date.now() - phaseStart;
  const latencies = [];
  const firstHalf = [];
  const secondHalf = [];
  const createdIds = [];

  for (const row of rows) {
    createdIds.push(row.id);
    const meta = published.get(row.track_id);
    if (!meta) continue;
    const lat = Math.max(0, Number(row.created_ms) - meta.publishedAtMs);
    latencies.push(lat);
    if (meta.seq <= Math.floor(burstCount / 2)) firstHalf.push(lat);
    else secondHalf.push(lat);
  }

  return {
    phase: phaseName,
    hasSnapshot,
    sentCount: burstCount,
    persistedCount: rows.length,
    publishWindowMs,
    totalDrainMs,
    effectiveIngestRps:
      Math.round((rows.length / Math.max(0.001, totalDrainMs / 1000)) * 100) / 100,
    publishToDbMs: stats(latencies),
    firstHalfMs: stats(firstHalf),
    secondHalfMs: stats(secondHalf),
    createdIds,
  };
}

async function main() {
  if (!DATABASE_URL) {
    throw new Error('Thieu DATABASE_URL de do moc events.created_at trong Staging VPC.');
  }
  const Pool = loadPgPool();
  const pool = new Pool({ connectionString: DATABASE_URL, max: 4 });
  const runPrefix = `perf-ingest-${Date.now().toString(36)}`;
  const mqtt = await connectMqtt(MQTT_HOST, MQTT_PORT, `${runPrefix}-pub`);

  let phaseA = null;
  let phaseB = null;
  let cleanedEvents = 0;

  try {
    // Warm-up 1 message de loai bo cold-cache findCameraBySlug
    const warmTrack = `${runPrefix}-warmup`;
    const nowSec = Date.now() / 1000;
    mqtt.publish(MQTT_TOPIC, {
      type: 'new',
      after: {
        id: warmTrack,
        camera: CAMERA_SLUG,
        label: 'person',
        score: 0.9,
        start_time: nowSec,
        frame_time: nowSec,
        has_snapshot: false,
        has_clip: false,
        current_zones: [],
        entered_zones: [],
      },
    });
    await sleep(800);

    phaseA = await runBurstPhase(
      mqtt,
      pool,
      runPrefix,
      'baseline_40_no_media',
      false,
      BURST_COUNT_A,
    );
    await sleep(1500);
    phaseB = await runBurstPhase(
      mqtt,
      pool,
      runPrefix,
      'burst_100_with_media_fetch',
      true,
      BURST_COUNT_B,
    );
  } finally {
    mqtt.close();
    // Don sach 100% ban ghi synthetic theo prefix track_id (ke ca du thua neu run truoc ngat)
    const delRes = await pool.query(
      `WITH target AS (SELECT id FROM events WHERE track_id LIKE 'perf-ingest-%'),
            d1 AS (DELETE FROM event_media WHERE event_id IN (SELECT id FROM target)),
            d2 AS (DELETE FROM cloud_jobs WHERE event_id IN (SELECT id FROM target)),
            d3 AS (DELETE FROM outbox_messages WHERE event_id IN (SELECT id FROM target)),
            d4 AS (DELETE FROM events WHERE id IN (SELECT id FROM target) RETURNING id)
       SELECT count(*)::int AS deleted_count FROM d4`,
    );
    cleanedEvents = delRes.rows[0]?.deleted_count ?? 0;
    await pool.end();
  }

  const slowdownRatio =
    phaseA && phaseB && phaseA.publishToDbMs.p95 > 0
      ? Math.round((phaseB.publishToDbMs.p95 / phaseA.publishToDbMs.p95) * 100) / 100
      : null;

  const summary = {
    suite: 'PERF-INGEST-001',
    runId: runPrefix,
    executedAt: new Date().toISOString(),
    cameraSlug: CAMERA_SLUG,
    burstCountPhaseA: BURST_COUNT_A,
    burstCountPhaseB: BURST_COUNT_B,
    burstGapMs: BURST_GAP_MS,
    phaseA_baseline40: { ...phaseA, createdIds: undefined },
    phaseB_burst100WithMediaFetch: { ...phaseB, createdIds: undefined },
    headOfLineAmplificationP95: slowdownRatio,
    cleanedSyntheticEvents: cleanedEvents,
  };

  if (SUMMARY_FILE) {
    fs.writeFileSync(SUMMARY_FILE, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  }
  console.log(
    `===PERF_INGEST_START===\n${JSON.stringify(summary, null, 2)}\n===PERF_INGEST_END===`,
  );

  const passed =
    phaseA.persistedCount === BURST_COUNT_A &&
    phaseB.persistedCount === BURST_COUNT_B &&
    phaseB.publishToDbMs.p95 <= 2000;
  process.exit(passed ? 0 : 99);
}

main().catch((err) => {
  console.error('PERF-INGEST-001 error:', err);
  process.exit(1);
});
