#!/usr/bin/env node
/**
 * Cluster 4 SSE Concurrent Connections Performance Helper (PERF-C4-004).
 *
 * Holds 10 -> 25 concurrent long-lived SSE streams (`GET /api/v1/events/stream?token=...`)
 * for 30-60s (after a short warm-up), measuring:
 * - HTTP 200 text/event-stream connection success rate
 * - TTFB (response header latency: min, avg, p50, p90, p95, p99, max)
 * - Unexpected stream drops vs clean intentional close
 * - Peak simultaneous open streams and total hold duration
 *
 * Zero tokens/credentials are ever logged or exported in the JSON summary.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { dirname } from 'node:path';
import { performance } from 'node:perf_hooks';

function normalizeApiBaseUrl(rawUrl) {
  const trimmed = (rawUrl || 'https://argusai-staging.duckdns.org/api/v1').replace(/\/$/, '');
  return trimmed.endsWith('/api/v1') ? trimmed : `${trimmed}/api/v1`;
}

function resolveCaregiverCredentials() {
  return {
    email:
      process.env.K6_CAREGIVER_EMAIL ||
      process.env.K6_CAREGIVER_A_EMAIL ||
      process.env.E2E_CAREGIVER_A_EMAIL ||
      process.env.PERF_EMAIL ||
      '',
    password:
      process.env.K6_CAREGIVER_PASSWORD ||
      process.env.K6_CAREGIVER_A_PASSWORD ||
      process.env.E2E_CAREGIVER_A_PASSWORD ||
      process.env.PERF_PASSWORD ||
      '',
    token: process.env.K6_ACCESS_TOKEN || process.env.PERF_ACCESS_TOKEN || '',
  };
}

function getPresetConfig(mode) {
  const presets = {
    smoke: {
      warmupConcurrency: 1,
      warmupSeconds: 3,
      initialConcurrency: 3,
      peakConcurrency: 5,
      stage1Seconds: 5,
      stage2Seconds: 10,
    },
    demo: {
      warmupConcurrency: 2,
      warmupSeconds: 5,
      initialConcurrency: 10,
      peakConcurrency: 15,
      stage1Seconds: 10,
      stage2Seconds: 20,
    },
    staging: {
      warmupConcurrency: 2,
      warmupSeconds: 5,
      initialConcurrency: 10,
      peakConcurrency: 25,
      stage1Seconds: 15,
      stage2Seconds: 30,
    },
    soak: {
      warmupConcurrency: 2,
      warmupSeconds: 5,
      initialConcurrency: 15,
      peakConcurrency: 20,
      stage1Seconds: 30,
      stage2Seconds: 120,
    },
  };
  const base = presets[mode] || presets.staging;
  return {
    warmupConcurrency: Number(process.env.SSE_WARMUP_CONCURRENCY || base.warmupConcurrency),
    warmupSeconds: Number(process.env.SSE_WARMUP_SECONDS || base.warmupSeconds),
    initialConcurrency: Number(process.env.SSE_INITIAL_CONCURRENCY || base.initialConcurrency),
    peakConcurrency: Number(process.env.SSE_PEAK_CONCURRENCY || base.peakConcurrency),
    stage1Seconds: Number(process.env.SSE_STAGE1_SECONDS || base.stage1Seconds),
    stage2Seconds: Number(process.env.SSE_STAGE2_SECONDS || base.stage2Seconds),
    connectTimeoutMs: Number(process.env.SSE_CONNECT_TIMEOUT_MS || 10000),
    ttfbP95ThresholdMs: Number(process.env.SSE_TTFB_P95_MS || 500),
    minSuccessRate: Number(process.env.SSE_MIN_SUCCESS_RATE || 0.99),
  };
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

async function authenticateOnce(baseUrl) {
  const health = await fetchJson(`${baseUrl}/health`);
  if (health.status !== 200) {
    throw new Error(`GET /health failed (HTTP ${health.status})`);
  }

  const creds = resolveCaregiverCredentials();
  let token = creds.token;
  let provider = 'token';

  if (!token) {
    if (!creds.email || !creds.password) {
      throw new Error(
        'Missing caregiver credentials. Set K6_CAREGIVER_EMAIL/K6_CAREGIVER_PASSWORD (or K6_ACCESS_TOKEN).',
      );
    }

    const cfgRes = await fetchJson(`${baseUrl}/auth/config`);
    if (cfgRes.status !== 200 || !cfgRes.json) {
      throw new Error(`GET /auth/config failed (HTTP ${cfgRes.status})`);
    }
    provider = cfgRes.json.provider || 'unknown';

    if (provider === 'cognito') {
      const clientId = cfgRes.json.cognito && cfgRes.json.cognito.clientId;
      if (!clientId) {
        throw new Error('GET /auth/config returned provider=cognito without clientId');
      }
      const authRes = await fetchJson(`${baseUrl}/auth/cognito-token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: creds.email,
          password: creds.password,
          clientId,
        }),
      });
      if (authRes.status !== 200 || !authRes.json?.access_token) {
        throw new Error(`POST /auth/cognito-token failed (HTTP ${authRes.status})`);
      }
      token = authRes.json.access_token;
    } else {
      const loginRes = await fetchJson(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: creds.email,
          password: creds.password,
        }),
      });
      if (loginRes.status !== 200 || !loginRes.json?.accessToken) {
        throw new Error(`POST /auth/login failed (HTTP ${loginRes.status})`);
      }
      token = loginRes.json.accessToken;
    }
  }

  const probe = await fetchJson(`${baseUrl}/auth/me`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  if (probe.status !== 200) {
    throw new Error(`Setup probe GET /auth/me failed (HTTP ${probe.status})`);
  }

  return {
    token,
    provider,
    releaseVersion: health.json?.version || 'unknown',
  };
}

function openSseStream({ streamUrl, agent, connectTimeoutMs, stopAtMs, onActiveChange }) {
  return new Promise((resolve) => {
    const parsedUrl = new URL(streamUrl);
    const client = parsedUrl.protocol === 'https:' ? https : http;
    const t0 = performance.now();

    let settled = false;
    let connected = false;
    let intentionalClose = false;
    let activeCounted = false;
    let ttfbMs = null;
    let connectedAtMs = null;
    let statusCode = null;
    let contentType = '';
    let bytesReceived = 0;
    let chunksReceived = 0;
    let eventsReceived = 0;
    let dropReason = null;
    let closeTimer = null;
    let connectTimer = null;
    let resRef = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (connectTimer) clearTimeout(connectTimer);
      if (closeTimer) clearTimeout(closeTimer);
      if (activeCounted) {
        activeCounted = false;
        onActiveChange(-1);
      }
      const holdDurationMs = connectedAtMs ? performance.now() - connectedAtMs : 0;
      resolve({
        connected,
        statusCode,
        contentTypeOk: contentType.toLowerCase().includes('text/event-stream'),
        ttfbMs,
        holdDurationMs,
        bytesReceived,
        chunksReceived,
        eventsReceived,
        unexpectedDrop: connected && !intentionalClose,
        dropReason,
      });
    };

    const req = client.request(
      parsedUrl,
      {
        method: 'GET',
        agent,
        headers: {
          Accept: 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        },
      },
      (res) => {
        resRef = res;
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        ttfbMs = performance.now() - t0;
        statusCode = res.statusCode || 0;
        contentType = String(res.headers['content-type'] || '');

        if (statusCode !== 200 || !contentType.toLowerCase().includes('text/event-stream')) {
          dropReason = `HTTP_${statusCode}`;
          res.resume();
          res.on('end', finish);
          res.on('close', finish);
          return;
        }

        connected = true;
        connectedAtMs = performance.now();
        activeCounted = true;
        onActiveChange(1);

        const remainingMs = Math.max(250, stopAtMs - Date.now());
        closeTimer = setTimeout(() => {
          intentionalClose = true;
          try {
            req.destroy();
            res.destroy();
          } catch {
            // ignore
          }
          finish();
        }, remainingMs);

        res.on('data', (chunk) => {
          bytesReceived += chunk.length;
          chunksReceived += 1;
          const text = chunk.toString('utf8');
          const matches = text.match(/^data:/gm);
          if (matches) eventsReceived += matches.length;
        });

        res.on('end', () => {
          if (!intentionalClose) dropReason = dropReason || 'SERVER_END';
          finish();
        });

        res.on('close', () => {
          if (!intentionalClose) dropReason = dropReason || 'STREAM_CLOSED';
          finish();
        });

        res.on('error', (err) => {
          if (!intentionalClose) dropReason = err?.code || err?.message || 'RES_ERROR';
          finish();
        });
      },
    );

    connectTimer = setTimeout(() => {
      if (!connected) {
        dropReason = 'CONNECT_TIMEOUT';
        try {
          req.destroy();
          if (resRef) resRef.destroy();
        } catch {
          // ignore
        }
        finish();
      }
    }, connectTimeoutMs);

    req.on('error', (err) => {
      if (!intentionalClose) {
        dropReason = dropReason || err?.code || err?.message || 'REQ_ERROR';
      }
      finish();
    });

    req.end();
  });
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))];
}

function summarizeValues(values) {
  if (values.length === 0) {
    return { avg: null, min: null, p50: null, p90: null, p95: null, p99: null, max: null };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    avg: sum / sorted.length,
    min: sorted[0],
    p50: percentile(sorted, 50),
    p90: percentile(sorted, 90),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted[sorted.length - 1],
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fmt(val, suffix = '') {
  if (typeof val !== 'number' || Number.isNaN(val)) return 'n/a';
  return `${val.toFixed(2)}${suffix}`;
}

async function runPhase({ streamUrl, agent, cfg, initialCount, peakCount, stage1Sec, stage2Sec }) {
  const startAtMs = Date.now();
  const stopAtMs = startAtMs + (stage1Sec + stage2Sec) * 1000;

  let active = 0;
  let peakActive = 0;
  const onActiveChange = (delta) => {
    active += delta;
    if (active > peakActive) peakActive = active;
  };

  const promises = [];
  for (let i = 0; i < initialCount; i += 1) {
    promises.push(
      openSseStream({
        streamUrl,
        agent,
        connectTimeoutMs: cfg.connectTimeoutMs,
        stopAtMs,
        onActiveChange,
      }),
    );
  }

  if (peakCount > initialCount && stage1Sec > 0) {
    await sleep(stage1Sec * 1000);
    const extraCount = peakCount - initialCount;
    for (let i = 0; i < extraCount; i += 1) {
      promises.push(
        openSseStream({
          streamUrl,
          agent,
          connectTimeoutMs: cfg.connectTimeoutMs,
          stopAtMs,
          onActiveChange,
        }),
      );
    }
  }

  const results = await Promise.all(promises);
  const totalElapsedSec = (Date.now() - startAtMs) / 1000;

  const connected = results.filter((r) => r.connected);
  const unexpectedDrops = results.filter((r) => r.unexpectedDrop);
  const ttfbList = connected.map((r) => r.ttfbMs).filter((v) => typeof v === 'number');
  const holdList = connected.map((r) => r.holdDurationMs);
  const dropReasons = {};
  for (const r of results) {
    if (r.dropReason) {
      dropReasons[r.dropReason] = (dropReasons[r.dropReason] || 0) + 1;
    }
  }

  return {
    attemptedStreams: results.length,
    connectedStreams: connected.length,
    connectionSuccessRate: results.length > 0 ? connected.length / results.length : 0,
    peakActiveStreams: peakActive,
    unexpectedDropCount: unexpectedDrops.length,
    unexpectedDropRate: connected.length > 0 ? unexpectedDrops.length / connected.length : 0,
    totalElapsedSec,
    eventsReceived: results.reduce((acc, r) => acc + r.eventsReceived, 0),
    bytesReceived: results.reduce((acc, r) => acc + r.bytesReceived, 0),
    ttfbMs: summarizeValues(ttfbList),
    holdDurationMs: summarizeValues(holdList),
    dropReasons,
  };
}

async function main() {
  const mode = (process.env.K6_MODE || process.env.PERF_MODE || 'staging').toLowerCase();
  const baseUrl = normalizeApiBaseUrl(process.env.BASE_URL);
  const cfg = getPresetConfig(mode);

  const auth = await authenticateOnce(baseUrl);
  const streamUrl = `${baseUrl}/events/stream?token=${encodeURIComponent(auth.token)}`;
  const isHttps = baseUrl.startsWith('https://');
  const AgentCtor = isHttps ? https.Agent : http.Agent;
  const agent = new AgentCtor({
    keepAlive: false,
    maxSockets: Math.max(cfg.peakConcurrency, cfg.warmupConcurrency) + 16,
  });

  try {
    const warmup = await runPhase({
      streamUrl,
      agent,
      cfg,
      initialCount: cfg.warmupConcurrency,
      peakCount: cfg.warmupConcurrency,
      stage1Sec: cfg.warmupSeconds,
      stage2Sec: 0,
    });

    await sleep(500);

    const measured = await runPhase({
      streamUrl,
      agent,
      cfg,
      initialCount: cfg.initialConcurrency,
      peakCount: cfg.peakConcurrency,
      stage1Sec: cfg.stage1Seconds,
      stage2Sec: cfg.stage2Seconds,
    });

    const p95TtfbOk = measured.ttfbMs.p95 !== null && measured.ttfbMs.p95 <= cfg.ttfbP95ThresholdMs;
    const successRateOk = measured.connectionSuccessRate >= cfg.minSuccessRate;
    const zeroDropsOk = measured.unexpectedDropCount === 0;
    const sloPassed = p95TtfbOk && successRateOk && zeroDropsOk;

    const payload = {
      suiteId: 'PERF-C4',
      caseId: 'PERF-C4-004',
      scriptName: '04-sse-concurrency.mjs',
      mode,
      baseUrl,
      endpoint: 'GET /api/v1/events/stream?token=[REDACTED]',
      provider: auth.provider,
      releaseVersion: auth.releaseVersion,
      generatedAt: new Date().toISOString(),
      config: {
        warmupConcurrency: cfg.warmupConcurrency,
        warmupSeconds: cfg.warmupSeconds,
        initialConcurrency: cfg.initialConcurrency,
        peakConcurrency: cfg.peakConcurrency,
        stage1Seconds: cfg.stage1Seconds,
        stage2Seconds: cfg.stage2Seconds,
        ttfbP95ThresholdMs: cfg.ttfbP95ThresholdMs,
        minSuccessRate: cfg.minSuccessRate,
      },
      warmup,
      measured,
      slo: {
        passed: sloPassed,
        successRateOk,
        zeroDropsOk,
        p95TtfbOk,
      },
    };

    const lines = [
      '',
      '=== SSE Concurrency Summary: PERF-C4-004 (04-sse-concurrency.mjs) ===',
      `Mode            : ${mode}`,
      `Target          : ${baseUrl}/events/stream?token=[REDACTED]`,
      `Warmup          : ${warmup.connectedStreams}/${warmup.attemptedStreams} connected (peak=${warmup.peakActiveStreams}, drops=${warmup.unexpectedDropCount})`,
      `Measured Streams: ${measured.connectedStreams}/${measured.attemptedStreams} connected (${fmt(measured.connectionSuccessRate * 100, '%')}) | Peak Active: ${measured.peakActiveStreams}`,
      `Unexpected Drops: ${measured.unexpectedDropCount} (${fmt(measured.unexpectedDropRate * 100, '%')})`,
      `TTFB (ms)       : avg=${fmt(measured.ttfbMs.avg)} p50=${fmt(measured.ttfbMs.p50)} p90=${fmt(measured.ttfbMs.p90)} p95=${fmt(measured.ttfbMs.p95)} p99=${fmt(measured.ttfbMs.p99)} max=${fmt(measured.ttfbMs.max)}`,
      `Hold Duration   : avg=${fmt(measured.holdDurationMs.avg / 1000, 's')} max=${fmt(measured.holdDurationMs.max / 1000, 's')} | Total Window: ${fmt(measured.totalElapsedSec, 's')}`,
      `SLO Status      : ${sloPassed ? 'PASS' : 'FAIL'}`,
      '======================================================================',
      '',
    ];
    console.log(lines.join('\n'));

    const outPath = process.env.K6_SSE_SUMMARY_OUT || process.env.K6_SUMMARY_OUT || '';
    if (outPath) {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    }

    if (!sloPassed) {
      process.exitCode = 1;
    }
  } finally {
    agent.destroy();
  }
}

main().catch((err) => {
  console.error(`[PERF-C4-004] Fatal error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
