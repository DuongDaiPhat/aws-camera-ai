import fs from 'node:fs';
import net from 'node:net';
import { createRequire } from 'node:module';

/**
 * PERF-SSE-002 — Kiem thu SSE Fan-out khi co su kien that (N clients x M events/s) tren Staging VPC (V3).
 *
 * Muc tieu:
 * Mo N ket noi SSE dong thoi (mac dinh 30) vao GET /api/v1/events/stream?token=...
 * va ban M su kien MQTT (mac dinh 40 su kien o toc do 8 ev/s -> 1,200 truy van DB canViewEvent()
 * chay tuan tu qua concatMap tranh chap tren pg.Pool max=20).
 *
 * Do:
 * - Do tre phat toi client dau tien (firstClientMs) vs client cuoi cung (lastClientMs) va do gian fan-out;
 * - Do day du nhan tin (received / expected);
 * - So ket noi PostgreSQL hoat dong / cho (pg_stat_activity) trong luc burst;
 * - Tu dong don sach 100% su kien synthetic sau khi do; khong ghi token ra log hay JSON.
 */

const ORCHESTRATOR_URL = (process.env.ORCHESTRATOR_URL || 'http://127.0.0.1:3001/api/v1').replace(
  /\/$/,
  '',
);
const MQTT_HOST = process.env.MQTT_HOST || '172.31.42.169';
const MQTT_PORT = Number(process.env.MQTT_PORT || 1883);
const MQTT_TOPIC = process.env.MQTT_TOPIC || 'frigate/events';
const CAMERA_SLUG = process.env.CAMERA_SLUG || 'cam_1_nhan';
const ACCESS_TOKEN = (process.env.PERF_ACCESS_TOKEN || '').trim();
const DATABASE_URL = process.env.DATABASE_URL || '';
const SSE_CLIENTS = Number(process.env.SSE_CLIENTS || 30);
const BURST_EVENTS = Number(process.env.BURST_EVENTS || 40);
const BURST_RPS = Number(process.env.BURST_RPS || 8);
const SUMMARY_FILE = process.env.SUMMARY_FILE || '';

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
    socket.once('connect', () => socket.write(buildMqttConnect(clientId)));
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
  return null;
}

async function openSseClients(url, count, onEvent) {
  const controllers = [];
  const handshakeMs = [];
  let connected = 0;
  let failed = 0;
  let droppedEarly = 0;

  const openPromises = Array.from({ length: count }, async (_unused, clientIdx) => {
    const controller = new AbortController();
    controllers.push(controller);
    const t0 = performance.now();
    try {
      const res = await fetch(url, {
        headers: { Accept: 'text/event-stream' },
        signal: controller.signal,
      });
      const dt = performance.now() - t0;
      const ct = String(res.headers.get('content-type') || '');
      if (res.status !== 200 || !ct.includes('text/event-stream') || !res.body) {
        failed += 1;
        return;
      }
      connected += 1;
      handshakeMs.push(dt);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      // Doc stream o nen cho toi khi AbortController dong
      (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              if (!controller.signal.aborted) droppedEarly += 1;
              break;
            }
            buf += decoder.decode(value, { stream: true });
            let idx = buf.indexOf('\n\n');
            while (idx !== -1) {
              const block = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              let evType = 'message';
              let dataLine = '';
              for (const line of block.split(/\r?\n/)) {
                if (line.startsWith('event:')) evType = line.slice(6).trim();
                else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
              }
              if (dataLine && (evType === 'event.created' || evType === 'event.updated')) {
                try {
                  onEvent(clientIdx, evType, JSON.parse(dataLine), Date.now());
                } catch {
                  // ignore malformed
                }
              }
              idx = buf.indexOf('\n\n');
            }
          }
        } catch {
          if (!controller.signal.aborted) droppedEarly += 1;
        }
      })();
    } catch {
      failed += 1;
    }
  });

  await Promise.all(openPromises);
  return {
    connected,
    failed,
    getDroppedEarly: () => droppedEarly,
    handshakeMs,
    closeAll() {
      for (const c of controllers) {
        try {
          c.abort();
        } catch {
          // ignore
        }
      }
    },
  };
}

async function main() {
  if (!ACCESS_TOKEN) {
    throw new Error('Thieu PERF_ACCESS_TOKEN cho PERF-SSE-002.');
  }

  const Pool = DATABASE_URL ? loadPgPool() : null;
  const pool = Pool ? new Pool({ connectionString: DATABASE_URL, max: 3 }) : null;
  const runPrefix = `perf-sse2-${Date.now().toString(36)}`;
  const streamUrl = `${ORCHESTRATOR_URL}/events/stream?token=${encodeURIComponent(ACCESS_TOKEN)}`;

  // Map eventId -> { trackId, publishedAtMs, arrivals: Map<clientIdx, receivedAtMs> }
  const arrivalsByEventId = new Map();
  const mqtt = await connectMqtt(MQTT_HOST, MQTT_PORT, `${runPrefix}-pub`);
  const clients = await openSseClients(
    streamUrl,
    SSE_CLIENTS,
    (clientIdx, evType, payload, recvMs) => {
      if (evType !== 'event.created' || !payload?.id) return;
      let entry = arrivalsByEventId.get(payload.id);
      if (!entry) {
        entry = { arrivals: new Map() };
        arrivalsByEventId.set(payload.id, entry);
      }
      if (!entry.arrivals.has(clientIdx)) {
        entry.arrivals.set(clientIdx, recvMs);
      }
    },
  );

  if (clients.connected === 0) {
    mqtt.close();
    if (pool) await pool.end();
    throw new Error(`Khong mo duoc ket noi SSE nao (failed=${clients.failed}). Kiem tra token.`);
  }

  const publishedByTrack = new Map();
  const pgSnapshots = [];
  const pgPoller = pool
    ? setInterval(async () => {
        try {
          const r = await pool.query(
            `SELECT count(*) FILTER (WHERE state = 'active')::int AS active,
                    count(*) FILTER (WHERE state = 'idle')::int AS idle,
                    count(*) FILTER (WHERE wait_event_type IS NOT NULL AND state = 'active')::int AS waiting,
                    count(*)::int AS total
             FROM pg_stat_activity WHERE datname = current_database()`,
          );
          if (r.rows[0]) pgSnapshots.push(r.rows[0]);
        } catch {
          // ignore
        }
      }, 250)
    : null;

  const gapMs = Math.max(10, Math.round(1000 / BURST_RPS));
  const burstStart = Date.now();
  try {
    for (let i = 1; i <= BURST_EVENTS; i += 1) {
      const trackId = `${runPrefix}-${String(i).padStart(3, '0')}`;
      const nowMs = Date.now();
      const nowSec = nowMs / 1000;
      publishedByTrack.set(trackId, nowMs);

      mqtt.publish(MQTT_TOPIC, {
        type: 'new',
        after: {
          id: trackId,
          camera: CAMERA_SLUG,
          label: 'person',
          score: 0.92,
          start_time: nowSec,
          frame_time: nowSec,
          has_snapshot: false,
          has_clip: false,
          current_zones: [],
          entered_zones: [],
        },
      });
      await sleep(gapMs);
    }

    // Doi toi da 12s cho tat ca fan-out hoan tat
    const waitDeadline = Date.now() + 12000;
    while (Date.now() < waitDeadline) {
      let totalRecv = 0;
      for (const e of arrivalsByEventId.values()) totalRecv += e.arrivals.size;
      if (totalRecv >= clients.connected * BURST_EVENTS) break;
      await sleep(200);
    }
  } finally {
    if (pgPoller) clearInterval(pgPoller);
    clients.closeAll();
    mqtt.close();
  }

  // Doi chieu track_id -> event_id trong DB truoc khi don sach
  let dbEvents = [];
  let cleanedCount = 0;
  if (pool) {
    const res = await pool.query(
      `SELECT id, track_id, EXTRACT(EPOCH FROM created_at) * 1000 AS created_ms
       FROM events
       WHERE track_id LIKE $1`,
      [`${runPrefix}-%`],
    );
    dbEvents = res.rows;

    const del = await pool.query(
      `WITH target AS (SELECT id FROM events WHERE track_id LIKE $1),
            d1 AS (DELETE FROM cloud_jobs WHERE event_id IN (SELECT id FROM target)),
            d2 AS (DELETE FROM outbox_messages WHERE event_id IN (SELECT id FROM target)),
            d3 AS (DELETE FROM events WHERE id IN (SELECT id FROM target) RETURNING id)
       SELECT count(*)::int AS deleted_count FROM d3`,
      [`${runPrefix}-%`],
    );
    cleanedCount = del.rows[0]?.deleted_count ?? 0;
    await pool.end();
  }

  const allDeliveryLatencies = [];
  const firstClientLatencies = [];
  const lastClientLatencies = [];
  const fanoutSpreadMs = [];
  const dbWriteLatencies = [];
  let totalDelivered = 0;

  for (const row of dbEvents) {
    const pubMs = publishedByTrack.get(row.track_id);
    if (!pubMs) continue;
    dbWriteLatencies.push(Math.max(0, Number(row.created_ms) - pubMs));
    const entry = arrivalsByEventId.get(row.id);
    if (!entry || entry.arrivals.size === 0) continue;
    const times = [...entry.arrivals.values()].map((t) => Math.max(0, t - pubMs));
    totalDelivered += times.length;
    for (const l of times) allDeliveryLatencies.push(l);
    const minL = Math.min(...times);
    const maxL = Math.max(...times);
    firstClientLatencies.push(minL);
    lastClientLatencies.push(maxL);
    fanoutSpreadMs.push(maxL - minL);
  }

  const expectedDeliveries = clients.connected * BURST_EVENTS;
  const completeness =
    expectedDeliveries > 0 ? Math.round((totalDelivered / expectedDeliveries) * 10000) / 10000 : 0;

  const peakPgActive = pgSnapshots.reduce((m, s) => Math.max(m, s.active || 0), 0);
  const peakPgTotal = pgSnapshots.reduce((m, s) => Math.max(m, s.total || 0), 0);
  const peakPgWaiting = pgSnapshots.reduce((m, s) => Math.max(m, s.waiting || 0), 0);

  const summary = {
    suite: 'PERF-SSE-002',
    runId: runPrefix,
    executedAt: new Date().toISOString(),
    config: {
      sseClientsRequested: SSE_CLIENTS,
      sseClientsConnected: clients.connected,
      sseClientsFailed: clients.failed,
      sseDroppedEarly: clients.getDroppedEarly(),
      burstEvents: BURST_EVENTS,
      burstRps: BURST_RPS,
      expectedDeliveries,
      theoreticalCanViewEventQueries: clients.connected * BURST_EVENTS,
    },
    handshakeMs: stats(clients.handshakeMs),
    dbWriteMs: stats(dbWriteLatencies),
    allDeliveriesMs: stats(allDeliveryLatencies),
    firstClientMs: stats(firstClientLatencies),
    lastClientMs: stats(lastClientLatencies),
    fanoutSpreadMs: stats(fanoutSpreadMs),
    totalDelivered,
    deliveryCompleteness: completeness,
    pgPoolObserved: {
      samples: pgSnapshots.length,
      peakActiveConnections: peakPgActive,
      peakWaitingConnections: peakPgWaiting,
      peakTotalConnections: peakPgTotal,
    },
    totalElapsedMs: Date.now() - burstStart,
    cleanedSyntheticEvents: cleanedCount,
  };

  if (SUMMARY_FILE) {
    fs.writeFileSync(SUMMARY_FILE, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  }
  console.log(
    `===PERF_SSE_FANOUT_START===\n${JSON.stringify(summary, null, 2)}\n===PERF_SSE_FANOUT_END===`,
  );

  const ok =
    clients.connected === SSE_CLIENTS && completeness >= 0.99 && summary.lastClientMs.p95 <= 1000;
  process.exit(ok ? 0 : 99);
}

main().catch((err) => {
  console.error('PERF-SSE-002 error:', err);
  process.exit(1);
});
