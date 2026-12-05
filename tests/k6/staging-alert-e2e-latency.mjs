#!/usr/bin/env node
/**
 * PERF-ALERT-E2E-001 — Multi-Event-Type End-to-End Alert Delivery Latency Benchmark (AWS Staging).
 *
 * Do thuc te do tre theo tung loai canh bao qua pipeline that tren Staging:
 *   1. PERSON_DETECTED (P3)      — MQTT frigate/events -> Orchestrator DB -> SSE event.created
 *   2. UNKNOWN_PERSON (P2, M1)   — AI Result -> Outbox -> Escalation -> NOTIFIED -> SSE event.updated
 *   3. RESTRICTED_ZONE (P1, M4)  — AI Result -> Outbox -> Escalation -> NOTIFIED -> SSE event.updated
 *   4. FALL_DETECTED (P1, M2a)   — AI Result -> Outbox -> Escalation -> NOTIFIED -> SSE event.updated
 *   5. FIRE_SMOKE_DETECTED (P0)  — AI Result -> Outbox -> Escalation -> NOTIFIED -> SSE event.updated
 *
 * Zero external dependencies (dung Node >= 20 native net + fetch + crypto).
 * KHONG luu hoac in bat ky token/secret nao ra stdout hay file summary.
 */

import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';

const ORCHESTRATOR_URL = (process.env.ORCHESTRATOR_URL || 'http://127.0.0.1:3001/api/v1').replace(
  /\/$/,
  '',
);
const MQTT_HOST = process.env.MQTT_HOST || '172.31.42.169';
const MQTT_PORT = Number(process.env.MQTT_PORT || 1883);
const MQTT_USERNAME = process.env.MQTT_USERNAME || '';
const MQTT_PASSWORD = process.env.MQTT_PASSWORD || '';
const MQTT_TOPIC = process.env.MQTT_TOPIC || 'frigate/events';
const INTERNAL_SERVICE_TOKEN = process.env.INTERNAL_SERVICE_TOKEN || '';
const PERF_ACCESS_TOKEN = process.env.PERF_ACCESS_TOKEN || '';
const CAMERA_SLUG = process.env.CAMERA_SLUG || 'cam_1_nhan';
const CAMERA_ID = process.env.CAMERA_ID || '';
const RESTRICTED_ZONE_ID = process.env.RESTRICTED_ZONE_ID || '';
const SAMPLES_PER_TYPE = Number(process.env.SAMPLES_PER_TYPE || 5);
const SSE_TIMEOUT_MS = Number(process.env.SSE_TIMEOUT_MS || 8000);
const SUMMARY_FILE = process.env.SUMMARY_FILE || '';
const RUN_ID = `perf-alert-e2e-${Date.now().toString(36)}`;

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarize(values) {
  if (!values.length) {
    return { count: 0, min: 0, p50: 0, avg: 0, p95: 0, max: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    min: Number(sorted[0].toFixed(2)),
    p50: percentile(sorted, 50),
    avg: Number((sum / sorted.length).toFixed(2)),
    p95: percentile(sorted, 95),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

function encodeRemainingLength(len) {
  const bytes = [];
  let x = len;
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

function buildMqttConnect(clientId, username, password) {
  const protoName = encodeMqttString('MQTT');
  const protoLevel = Buffer.from([0x04]);
  let flags = 0x02; // Clean Session
  if (username) flags |= 0x80;
  if (password) flags |= 0x40;
  const keepAlive = Buffer.alloc(2);
  keepAlive.writeUInt16BE(60, 0);
  const varHeader = Buffer.concat([protoName, protoLevel, Buffer.from([flags]), keepAlive]);
  const parts = [encodeMqttString(clientId)];
  if (username) parts.push(encodeMqttString(username));
  if (password) parts.push(encodeMqttString(password));
  const payload = Buffer.concat(parts);
  const rem = encodeRemainingLength(varHeader.length + payload.length);
  return Buffer.concat([Buffer.from([0x10]), rem, varHeader, payload]);
}

function buildMqttPublish(topic, messageStr) {
  const topicBuf = encodeMqttString(topic);
  const payload = Buffer.from(messageStr, 'utf8');
  const rem = encodeRemainingLength(topicBuf.length + payload.length);
  return Buffer.concat([Buffer.from([0x30]), rem, topicBuf, payload]);
}

function connectMqtt(host, port, username, password) {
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
      const clientId = `perf-alert-${crypto.randomBytes(4).toString('hex')}`;
      socket.write(buildMqttConnect(clientId, username, password));
    });
    socket.once('data', (chunk) => {
      clearTimeout(timer);
      if (chunk.length >= 4 && chunk[0] === 0x20 && chunk[3] === 0x00) {
        resolve(socket);
      } else {
        socket.destroy();
        reject(new Error(`MQTT CONNACK rejected: code=${chunk[3] ?? 'unknown'}`));
      }
    });
  });
}

class SseWatcher {
  constructor(url) {
    this.url = url;
    this.controller = new AbortController();
    this.waiters = [];
    this.received = [];
    this.connected = false;
  }

  async start() {
    const res = await fetch(this.url, {
      headers: { Accept: 'text/event-stream' },
      signal: this.controller.signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`SSE connect failed: HTTP ${res.status}`);
    }
    this.connected = true;
    this.pump(res.body);
  }

  async pump(stream) {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          this.handleFrame(frame);
        }
      }
    } catch {
      // Aborted on shutdown
    }
  }

  handleFrame(frame) {
    let eventName = 'message';
    const dataLines = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return;
    let payload;
    try {
      payload = JSON.parse(dataLines.join('\n'));
    } catch {
      return;
    }
    const item = { eventName, payload, receivedAt: performance.now() };
    this.received.push(item);
    const remaining = [];
    for (const w of this.waiters) {
      if (w.predicate(item)) {
        clearTimeout(w.timer);
        w.resolve(item);
      } else {
        remaining.push(w);
      }
    }
    this.waiters = remaining;
  }

  waitFor(predicate, timeoutMs, label) {
    const existing = this.received.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w.resolve !== resolve);
        reject(new Error(`Timeout waiting SSE (${label}) after ${timeoutMs}ms`));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  close() {
    this.controller.abort();
  }
}

function buildFrigateEventPacket(cameraSlug, trackId, nowSec) {
  return JSON.stringify({
    type: 'new',
    before: null,
    after: {
      id: trackId,
      camera: cameraSlug,
      frame_time: nowSec,
      start_time: nowSec,
      end_time: null,
      label: 'person',
      score: 0.91,
      top_score: 0.91,
      false_positive: false,
      has_clip: false,
      has_snapshot: false,
      current_zones: [],
      entered_zones: [],
      box: [180, 120, 420, 620],
    },
  });
}

function buildAiResultPayload(scenario, eventId, sampleIdx, trackId, cameraId) {
  const nowIso = new Date().toISOString();
  const resultId = crypto.randomUUID();
  const base = {
    schemaVersion: 1,
    resultId,
    eventId,
    observationId: `${RUN_ID}:${scenario}:${sampleIdx}`,
    revision: 1,
    processedAt: nowIso,
    error: null,
  };

  if (scenario === 'UNKNOWN_PERSON') {
    return {
      ...base,
      module: 'M1_FACE',
      modelVersion: 'insightface-buffalo_l-v1',
      personStatus: 'UNKNOWN',
      matchedKnownFaceId: null,
      results: [
        {
          module: 'M1_FACE',
          label: 'UNKNOWN',
          confidence: 0.85,
          boundingBox: { x: 0.2, y: 0.15, width: 0.22, height: 0.3 },
          metadata: {
            similarity: 0.15,
            confidencePolicyVersion: 'arcface-cosine-v1',
            perfRunId: RUN_ID,
          },
        },
      ],
    };
  }

  if (scenario === 'RESTRICTED_ZONE') {
    return {
      ...base,
      module: 'M4_ZONE',
      modelVersion: 'frigate-zone-v1',
      results: [
        {
          module: 'M4_ZONE',
          label: 'RESTRICTED_ZONE',
          confidence: 0.88,
          boundingBox: { x: 0.25, y: 0.2, width: 0.25, height: 0.45 },
          metadata: {
            zoneId: RESTRICTED_ZONE_ID,
            cameraId: cameraId || CAMERA_ID,
            trackId,
            scheduleActive: true,
            scoreSource: 'FRIGATE_PERSON_DETECTION',
            minDwellSeconds: 0,
            dwellSeconds: 1,
            perfRunId: RUN_ID,
          },
        },
      ],
    };
  }

  if (scenario === 'FALL_DETECTED') {
    return {
      ...base,
      module: 'M2A_FALL',
      modelVersion: 'mediapipe-pose-fall-v1',
      results: [
        {
          module: 'M2A_FALL',
          label: 'FALL_DETECTED',
          confidence: 0.91,
          boundingBox: { x: 0.18, y: 0.52, width: 0.46, height: 0.24 },
          metadata: {
            immobileSeconds: 3.2,
            thresholdSeconds: 3,
            torsoAngleDeg: 78,
            inRestArea: false,
            perfRunId: RUN_ID,
          },
        },
      ],
    };
  }

  if (scenario === 'FIRE_SMOKE_DETECTED') {
    return {
      ...base,
      module: 'M3_FIRE',
      modelVersion: 'yolov8-fire-smoke-v1',
      results: [
        {
          module: 'M3_FIRE',
          label: 'FIRE_SMOKE_DETECTED',
          confidence: 0.92,
          boundingBox: { x: 0.35, y: 0.28, width: 0.22, height: 0.25 },
          metadata: {
            episodeId: `${RUN_ID}-fire-${sampleIdx}`,
            fireClass: 'fire',
            perfRunId: RUN_ID,
          },
        },
      ],
    };
  }

  throw new Error(`Unsupported scenario: ${scenario}`);
}

const SCENARIOS = [
  { name: 'PERSON_DETECTED', expectedPriority: 'P3', needsAiSubmit: false },
  { name: 'UNKNOWN_PERSON', expectedPriority: 'P2', needsAiSubmit: true },
  { name: 'RESTRICTED_ZONE', expectedPriority: 'P1', needsAiSubmit: true },
  { name: 'FALL_DETECTED', expectedPriority: 'P1', needsAiSubmit: true },
  { name: 'FIRE_SMOKE_DETECTED', expectedPriority: 'P0', needsAiSubmit: true },
];

async function run() {
  if (!PERF_ACCESS_TOKEN) {
    throw new Error('Thieu PERF_ACCESS_TOKEN de mo SSE stream /events/stream.');
  }
  if (!INTERNAL_SERVICE_TOKEN) {
    throw new Error('Thieu INTERNAL_SERVICE_TOKEN de goi /internal/events/:id/ai-result.');
  }

  const sseUrl = `${ORCHESTRATOR_URL}/events/stream?token=${encodeURIComponent(PERF_ACCESS_TOKEN)}`;
  const sse = new SseWatcher(sseUrl);
  await sse.start();

  const mqttSocket = await connectMqtt(MQTT_HOST, MQTT_PORT, MQTT_USERNAME, MQTT_PASSWORD);

  const createdEventIds = [];
  const resultsByType = {};

  try {
    for (const sc of SCENARIOS) {
      const mqttToSseCreated = [];
      const aiApiLatency = [];
      const aiToSseUpdated = [];
      const totalE2eMs = [];
      const statusesObserved = [];
      const prioritiesObserved = [];
      const errors = [];

      for (let i = 1; i <= SAMPLES_PER_TYPE; i++) {
        const trackId = `${RUN_ID}-${sc.name.toLowerCase()}-${i}`;
        const nowSec = Date.now() / 1000;
        const packet = buildFrigateEventPacket(CAMERA_SLUG, trackId, nowSec);
        const expectedDetectedIsoPrefix = new Date(Math.floor(nowSec * 1000))
          .toISOString()
          .slice(0, 19);

        const knownBefore = new Set(sse.received.map((r) => r.payload?.id).filter(Boolean));
        const tMqttSent = performance.now();
        mqttSocket.write(buildMqttPublish(MQTT_TOPIC, packet));

        let createdMsg;
        try {
          createdMsg = await sse.waitFor(
            (m) =>
              m.eventName === 'event.created' &&
              m.payload?.id &&
              !knownBefore.has(m.payload.id) &&
              m.receivedAt >= tMqttSent - 5,
            SSE_TIMEOUT_MS,
            `${sc.name}#${i} event.created`,
          );
        } catch (err) {
          errors.push(`sample#${i} mqtt->sse failed: ${err.message}`);
          continue;
        }

        const eventId = createdMsg.payload.id;
        createdEventIds.push(eventId);
        const dCreated = createdMsg.receivedAt - tMqttSent;
        mqttToSseCreated.push(dCreated);

        if (!sc.needsAiSubmit) {
          totalE2eMs.push(dCreated);
          statusesObserved.push(createdMsg.payload.status);
          prioritiesObserved.push(createdMsg.payload.priority);
          await new Promise((r) => setTimeout(r, 150));
          continue;
        }

        // Submit AI result -> measure HTTP 202 + Outbox -> Escalation -> SSE event.updated
        const payload = buildAiResultPayload(
          sc.name,
          eventId,
          i,
          trackId,
          createdMsg.payload?.camera?.id || CAMERA_ID,
        );
        const tAiStart = performance.now();
        const aiRes = await fetch(`${ORCHESTRATOR_URL}/internal/events/${eventId}/ai-result`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Token': INTERNAL_SERVICE_TOKEN,
          },
          body: JSON.stringify(payload),
        });
        const tAiDone = performance.now();
        if (aiRes.status !== 202) {
          const errBody = await aiRes.text().catch(() => '');
          errors.push(`sample#${i} ai-result HTTP ${aiRes.status}: ${errBody.slice(0, 160)}`);
          continue;
        }
        aiApiLatency.push(tAiDone - tAiStart);

        try {
          const updatedMsg = await sse.waitFor(
            (m) =>
              m.eventName === 'event.updated' &&
              m.payload?.id === eventId &&
              m.receivedAt >= tAiStart &&
              (m.payload?.eventType === sc.name || m.payload?.status === 'NOTIFIED'),
            SSE_TIMEOUT_MS,
            `${sc.name}#${i} event.updated`,
          );
          const dAiToSse = updatedMsg.receivedAt - tAiStart;
          const dTotal = updatedMsg.receivedAt - tMqttSent;
          aiToSseUpdated.push(dAiToSse);
          totalE2eMs.push(dTotal);
          statusesObserved.push(updatedMsg.payload.status);
          prioritiesObserved.push(updatedMsg.payload.priority);
        } catch (err) {
          errors.push(
            `sample#${i} ai->sse failed: ${err.message} (detected~${expectedDetectedIsoPrefix})`,
          );
        }

        await new Promise((r) => setTimeout(r, 200));
      }

      resultsByType[sc.name] = {
        expectedPriority: sc.expectedPriority,
        samplesRequested: SAMPLES_PER_TYPE,
        samplesSucceeded: totalE2eMs.length,
        successRate: Number((totalE2eMs.length / SAMPLES_PER_TYPE).toFixed(4)),
        mqttToSseCreatedMs: summarize(mqttToSseCreated),
        aiSubmitApiMs: sc.needsAiSubmit ? summarize(aiApiLatency) : null,
        aiToSseAlertMs: sc.needsAiSubmit ? summarize(aiToSseUpdated) : null,
        totalDetectToSseAlertMs: summarize(totalE2eMs),
        observedPriorities: [...new Set(prioritiesObserved)],
        observedStatuses: [...new Set(statusesObserved)],
        errors,
      };
    }
  } finally {
    sse.close();
    mqttSocket.end();
  }

  const report = {
    suite: 'PERF-ALERT-E2E-001',
    runId: RUN_ID,
    executedAt: new Date().toISOString(),
    cameraSlug: CAMERA_SLUG,
    samplesPerType: SAMPLES_PER_TYPE,
    createdEventIds,
    byEventType: resultsByType,
  };

  const json = JSON.stringify(report, null, 2);
  if (SUMMARY_FILE) {
    fs.writeFileSync(SUMMARY_FILE, json, 'utf8');
  }
  process.stdout.write(`\n===PERF_ALERT_E2E_START===\n${json}\n===PERF_ALERT_E2E_END===\n`);
}

run().catch((err) => {
  console.error('PERF-ALERT-E2E-001 failed:', err);
  process.exit(1);
});
