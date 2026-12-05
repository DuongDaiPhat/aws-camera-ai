import fs from 'node:fs';
import path from 'node:path';

/**
 * PERF-REAL-E2E-002: Real Video Fire (M3) & Fall (M2a) End-to-End Pipeline Benchmark on AWS Staging.
 *
 * Luong do that 100%:
 *   Upload real MP4 -> Orchestrator FFmpeg -> MediaMTX -> Edge Frigate -> Edge AI (M3 Fire / M2a Fall)
 *   -> MQTT -> Orchestrator DB + Outbox + S3 Snapshot -> Live Caregiver SSE + Telegram / SQS Cloud Jobs.
 */

const API_BASE_URL = (
  process.env.API_BASE_URL || 'https://argusai-staging.duckdns.org/api/v1'
).replace(/\/$/, '');
const CAMERA_ID = process.env.CAMERA_ID || '3bc72a37-6cd2-4be3-b68c-abbd466cab32';
const TOKEN = (process.env.PERF_ACCESS_TOKEN || '').trim();
const PHASE = (process.env.PHASE || 'both').toLowerCase();
const FIRE_VIDEO_PATH =
  process.env.FIRE_VIDEO_PATH || 'D:/studies/Hk1-Nam4/model/video/bucket11.mp4';
const FALL_VIDEO_PATH =
  process.env.FALL_VIDEO_PATH || 'D:/studies/Hk1-Nam4/model/video/te_ngang.mp4';
const FIRE_OBSERVE_SECONDS = Number(process.env.FIRE_OBSERVE_SECONDS || 95);
const FALL_OBSERVE_SECONDS = Number(process.env.FALL_OBSERVE_SECONDS || 135);
const SUMMARY_FILE =
  process.env.SUMMARY_FILE ||
  'docs/test/PERF_STAGING_2026-12-05/k6-summary-real-video-e2e-staging.json';

if (!TOKEN) {
  console.error('Missing PERF_ACCESS_TOKEN');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarize(values) {
  if (!values.length) return { count: 0, min: null, p50: null, avg: null, p95: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    count: sorted.length,
    min: Number(sorted[0].toFixed(2)),
    p50: percentile(sorted, 50),
    avg: Number((sum / sorted.length).toFixed(2)),
    p95: percentile(sorted, 95),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

async function apiJson(method, pathname, body) {
  const res = await fetch(`${API_BASE_URL}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text.slice(0, 300) };
  }
  return { status: res.status, ok: res.ok, json };
}

async function uploadVideo(filePath) {
  const stat = fs.statSync(filePath);
  const fileName = path.basename(filePath);
  const buf = fs.readFileSync(filePath);
  const form = new FormData();
  form.set('loop', 'true');
  form.set('file', new Blob([buf], { type: 'video/mp4' }), fileName);

  const t0 = Date.now();
  const res = await fetch(`${API_BASE_URL}/cameras/${CAMERA_ID}/source/video`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}` },
    body: form,
    signal: AbortSignal.timeout(180000),
  });
  const uploadMs = Date.now() - t0;
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text.slice(0, 300) };
  }
  return { status: res.status, ok: res.ok, uploadMs, fileName, fileSizeBytes: stat.size, json };
}

function startSseListener(onEvent) {
  const controller = new AbortController();
  let closed = false;
  let reconnects = 0;

  async function loop() {
    while (!closed) {
      try {
        const res = await fetch(
          `${API_BASE_URL}/events/stream?token=${encodeURIComponent(TOKEN)}`,
          {
            headers: { Accept: 'text/event-stream' },
            signal: controller.signal,
          },
        );
        if (!res.ok || !res.body) {
          reconnects += 1;
          await sleep(1500);
          continue;
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let eventName = 'message';
        let dataLines = [];

        while (!closed) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            if (line === '') {
              if (dataLines.length > 0) {
                const rawData = dataLines.join('\n');
                let parsed = null;
                try {
                  parsed = JSON.parse(rawData);
                } catch {
                  parsed = null;
                }
                onEvent({
                  eventName,
                  parsed,
                  receivedAtMs: Date.now(),
                  receivedAtIso: new Date().toISOString(),
                });
                eventName = 'message';
                dataLines = [];
              }
            } else if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trim());
            }
          }
        }
      } catch {
        if (!closed) {
          reconnects += 1;
          await sleep(1000);
        }
      }
    }
  }

  const promise = loop();
  return {
    getReconnects: () => reconnects,
    stop: async () => {
      closed = true;
      controller.abort();
      await promise.catch(() => undefined);
    },
  };
}

async function runPhase({ phaseKey, targetEventType, filePath, observeSeconds, sseBuffer }) {
  console.log(
    `\n=== [${phaseKey.toUpperCase()}] Stopping existing source on camera ${CAMERA_ID} ===`,
  );
  await apiJson('POST', `/cameras/${CAMERA_ID}/source/stop`).catch(() => null);
  await sleep(2500);

  const phaseStartMs = Date.now();
  const phaseStartIso = new Date(phaseStartMs).toISOString();
  console.log(
    `[${phaseKey}] Uploading ${path.basename(filePath)} (${(fs.statSync(filePath).size / 1048576).toFixed(2)} MB)...`,
  );

  const upload = await uploadVideo(filePath);
  console.log(
    `[${phaseKey}] Upload HTTP=${upload.status} in ${upload.uploadMs}ms | sourceStatus=${upload.json?.status || 'unknown'}`,
  );
  if (!upload.ok) {
    throw new Error(
      `Upload failed for ${filePath}: HTTP ${upload.status} ${JSON.stringify(upload.json)}`,
    );
  }

  if (upload.json?.status === 'STOPPED' || upload.json?.status === 'OFFLINE') {
    const startRes = await apiJson('POST', `/cameras/${CAMERA_ID}/source/start`);
    console.log(
      `[${phaseKey}] Explicit start HTTP=${startRes.status} status=${startRes.json?.status}`,
    );
  }

  const streamReadyStartMs = Date.now();
  let firstNonZeroFpsMs = null;
  let firstTargetDebugMs = null;
  const debugSamples = [];
  const sseStartIndex = sseBuffer.length;

  const deadline = Date.now() + observeSeconds * 1000;
  let pollIdx = 0;
  while (Date.now() < deadline) {
    await sleep(3000);
    pollIdx += 1;
    const elapsedSec = ((Date.now() - streamReadyStartMs) / 1000).toFixed(1);
    const dbg = await apiJson('GET', `/cameras/${CAMERA_ID}/debug-stream`).catch(() => null);
    const d = dbg?.json || {};
    const fps = Number(d.fps ?? d.cameraFps ?? d.frameRate ?? 0);
    const detections = Array.isArray(d.detections) ? d.detections : [];
    const fireCount = detections.filter((x) =>
      /fire|smoke/i.test(String(x.label || x.type || '')),
    ).length;
    const personCount = detections.filter((x) =>
      /person|fall/i.test(String(x.label || x.type || '')),
    ).length;

    if (firstNonZeroFpsMs === null && (fps > 0 || detections.length > 0 || d.isStreaming)) {
      firstNonZeroFpsMs = Date.now() - streamReadyStartMs;
    }
    if (
      firstTargetDebugMs === null &&
      ((targetEventType === 'FIRE_SMOKE_DETECTED' && fireCount > 0) ||
        (targetEventType === 'FALL_DETECTED' && personCount > 0))
    ) {
      firstTargetDebugMs = Date.now() - streamReadyStartMs;
    }

    debugSamples.push({
      tSec: Number(elapsedSec),
      status: dbg?.status ?? 0,
      fps,
      detCount: detections.length,
      fireCount,
      personCount,
    });

    const newTargetSse = sseBuffer
      .slice(sseStartIndex)
      .filter((e) => e.cameraId === CAMERA_ID && e.eventType === targetEventType);

    if (pollIdx % 4 === 0 || newTargetSse.length > 0) {
      console.log(
        `[${phaseKey}] +${elapsedSec}s/${observeSeconds}s | debugDet=${detections.length} (fire=${fireCount}, person=${personCount}) | sseTotal=${sseBuffer.length - sseStartIndex} | targetSSE=${newTargetSse.length}`,
      );
    }
  }

  const phaseEndMs = Date.now();
  const phaseEndIso = new Date(phaseEndMs).toISOString();

  // Pull API events list for this window
  const evRes = await apiJson('GET', `/events?cameraId=${CAMERA_ID}&page=1&pageSize=50`);
  const allApiEvents = Array.isArray(evRes.json?.data)
    ? evRes.json.data
    : Array.isArray(evRes.json)
      ? evRes.json
      : [];
  const phaseApiEvents = allApiEvents.filter((ev) => {
    const t = Date.parse(ev.createdAt || ev.detectedAt || '');
    return Number.isFinite(t) && t >= phaseStartMs - 2000 && t <= phaseEndMs + 5000;
  });

  const phaseSseEvents = sseBuffer
    .slice(sseStartIndex)
    .filter((e) => !e.cameraId || e.cameraId === CAMERA_ID);
  const targetSse = phaseSseEvents.filter((e) => e.eventType === targetEventType);
  const sseDetectToReceiveMs = targetSse
    .map((e) => (e.detectedAtMs ? e.receivedAtMs - e.detectedAtMs : null))
    .filter((v) => v !== null && v >= 0 && v < 120000);

  console.log(`[${phaseKey}] Stopping source after ${observeSeconds}s observation...`);
  const stopRes = await apiJson('POST', `/cameras/${CAMERA_ID}/source/stop`).catch(() => ({
    status: 0,
  }));
  console.log(
    `[${phaseKey}] DONE: apiEvents=${phaseApiEvents.length}, targetApiEvents=${phaseApiEvents.filter((e) => e.eventType === targetEventType).length}, targetSse=${targetSse.length}, stopHTTP=${stopRes.status}`,
  );

  return {
    phaseKey,
    targetEventType,
    phaseStartIso,
    phaseEndIso,
    observeSeconds,
    upload: {
      fileName: upload.fileName,
      fileSizeBytes: upload.fileSizeBytes,
      fileSizeMb: Number((upload.fileSizeBytes / 1048576).toFixed(2)),
      httpStatus: upload.status,
      uploadMs: upload.uploadMs,
      throughputMbps: Number(((upload.fileSizeBytes * 8) / (upload.uploadMs * 1000)).toFixed(2)),
      sourceStatusAfterUpload: upload.json?.status || null,
    },
    streamMilestones: {
      firstNonZeroFpsMs,
      firstTargetDebugMs,
      firstTargetSseFromUploadEndMs: targetSse.length
        ? targetSse[0].receivedAtMs - streamReadyStartMs
        : null,
    },
    sse: {
      totalCameraEvents: phaseSseEvents.length,
      targetDeliveries: targetSse.length,
      detectToSseMs: summarize(sseDetectToReceiveMs),
      byEventType: phaseSseEvents.reduce((acc, e) => {
        const k = `${e.eventType || 'UNKNOWN'}:${e.status || 'UNKNOWN'}`;
        acc[k] = (acc[k] || 0) + 1;
        return acc;
      }, {}),
      sampleTargetEvents: targetSse.slice(0, 10),
    },
    apiEventsInWindow: phaseApiEvents.map((e) => ({
      id: e.id,
      eventType: e.eventType,
      priority: e.priority,
      status: e.status,
      confidence: e.confidence,
      detectedAt: e.detectedAt,
      createdAt: e.createdAt,
      notifiedAt: e.notifiedAt,
      escalatedAt: e.escalatedAt,
      hasSnapshot: Boolean(e.snapshotUrl || e.thumbnailUrl),
    })),
    debugSamplesCount: debugSamples.length,
    nonEmptyDebugSamples: debugSamples.filter((s) => s.detCount > 0 || s.fps > 0).length,
  };
}

async function main() {
  const sseBuffer = [];
  const sse = startSseListener(({ eventName, parsed, receivedAtMs, receivedAtIso }) => {
    const payload = parsed?.event || parsed?.data || parsed || {};
    const eventType = payload.eventType || payload.event_type || null;
    if (!eventType && eventName === 'message') return;
    const detectedAt = payload.detectedAt || payload.detected_at || null;
    const entry = {
      sseEventName: eventName,
      eventId: payload.id || payload.eventId || null,
      cameraId: payload.cameraId || payload.camera_id || null,
      eventType,
      priority: payload.priority || null,
      status: payload.status || null,
      confidence: payload.confidence ?? null,
      detectedAt,
      detectedAtMs: detectedAt ? Date.parse(detectedAt) : null,
      receivedAtMs,
      receivedAtIso,
    };
    sseBuffer.push(entry);
    if (
      entry.cameraId === CAMERA_ID &&
      (eventType === 'FIRE_SMOKE_DETECTED' || eventType === 'FALL_DETECTED')
    ) {
      const lag = entry.detectedAtMs ? `${receivedAtMs - entry.detectedAtMs}ms` : 'n/a';
      console.log(
        `  [SSE] ${receivedAtIso} ${eventName} ${eventType} (${entry.priority}) status=${entry.status} conf=${entry.confidence} lag=${lag}`,
      );
    }
  });

  await sleep(1500);
  const startedAt = new Date().toISOString();
  const phases = {};

  try {
    if (PHASE === 'both' || PHASE === 'fire') {
      phases.fire = await runPhase({
        phaseKey: 'fire',
        targetEventType: 'FIRE_SMOKE_DETECTED',
        filePath: FIRE_VIDEO_PATH,
        observeSeconds: FIRE_OBSERVE_SECONDS,
        sseBuffer,
      });
    }
    if (PHASE === 'both' || PHASE === 'fall') {
      phases.fall = await runPhase({
        phaseKey: 'fall',
        targetEventType: 'FALL_DETECTED',
        filePath: FALL_VIDEO_PATH,
        observeSeconds: FALL_OBSERVE_SECONDS,
        sseBuffer,
      });
    }
  } finally {
    await sse.stop();
  }

  const summary = {
    caseId: 'PERF-REAL-E2E-002',
    environment: 'AWS Staging (https://argusai-staging.duckdns.org)',
    cameraId: CAMERA_ID,
    cameraSlug: 'cam_1_nhan',
    startedAt,
    finishedAt: new Date().toISOString(),
    sseReconnects: sse.getReconnects(),
    phases,
  };

  fs.mkdirSync(path.dirname(SUMMARY_FILE), { recursive: true });
  fs.writeFileSync(SUMMARY_FILE, JSON.stringify(summary, null, 2), 'utf8');
  console.log(`\nSaved summary -> ${SUMMARY_FILE}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
