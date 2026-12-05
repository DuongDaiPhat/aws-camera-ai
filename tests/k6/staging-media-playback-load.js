import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * PERF-MEDIA-001 — Stress test 2 diem nghien Media & Polling thuc te tu frontend tren AWS Staging:
 *
 * 1. Scenario `debug_stream_35ms_storm`:
 *    Mo phong 10 VUs (= 5 nguoi dung dang mo Dashboard xem 2 camera) poll
 *    GET /api/v1/cameras/:id/debug-stream dung chu ky 35ms cua use-camera-debug-stream.ts.
 *    Muc tieu: do thuc te RPS, p95/p99 latency va suc ep CPU tren EC2 t3.small!
 *
 * 2. Scenario `playback_clip_mp4_download`:
 *    Tu dong tim ngay co ban ghi (2026-12-05 / 2026-12-02 / 2026-12-01 / 2026-11-30),
 *    tai clip MP4 thuc te GET /api/v1/playback/cameras/:id/clip?startAt=...&endAt=...
 *    voi 3 VUs dong thoi de do TTFB, full-download p95, dung luong MP4 (MB) va suc ep Buffer.concat RAM!
 */

const BASE_URL = (__ENV.BASE_URL || 'https://argusai-staging.duckdns.org/api/v1').replace(
  /\/$/,
  '',
);
const PERF_ACCESS_TOKEN = __ENV.PERF_ACCESS_TOKEN || '';
const STORM_VUS = Number(__ENV.STORM_VUS || 10);
const STORM_DURATION = __ENV.STORM_DURATION || '30s';
const CLIP_VUS = Number(__ENV.CLIP_VUS || 3);
const CLIP_DURATION = __ENV.CLIP_DURATION || '30s';

const debugStreamDuration = new Trend('media_debug_stream_duration', true);
const debugStreamReqs = new Counter('media_debug_stream_reqs');
const debugStreamErrRate = new Rate('media_debug_stream_error_rate');

const clipDuration = new Trend('media_clip_download_duration', true);
const clipTtfb = new Trend('media_clip_ttfb_duration', true);
const clipBytes = new Trend('media_clip_size_bytes', false);
const clipReqs = new Counter('media_clip_reqs');
const clipErrRate = new Rate('media_clip_error_rate');

export const options = {
  scenarios: {
    debug_stream_35ms_storm: {
      executor: 'constant-vus',
      exec: 'runDebugStreamStorm',
      vus: STORM_VUS,
      duration: STORM_DURATION,
      startTime: '0s',
      tags: { scenario_group: 'debug_stream_35ms' },
    },
    playback_clip_mp4_download: {
      executor: 'constant-vus',
      exec: 'runPlaybackClipDownload',
      vus: CLIP_VUS,
      duration: CLIP_DURATION,
      startTime: STORM_DURATION,
      tags: { scenario_group: 'playback_clip_mp4' },
    },
  },
  thresholds: {
    media_debug_stream_duration: ['p(95)<=300'],
    media_debug_stream_error_rate: ['rate<=0.01'],
    media_clip_download_duration: ['p(95)<=3000'],
    media_clip_error_rate: ['rate<=0.01'],
  },
};

export function setup() {
  if (!PERF_ACCESS_TOKEN) {
    throw new Error('Thieu PERF_ACCESS_TOKEN cho PERF-MEDIA-001.');
  }
  const headers = { Authorization: `Bearer ${PERF_ACCESS_TOKEN}` };
  const probeExpected = http.expectedStatuses({ min: 200, max: 499 });

  const camsRes = http.get(`${BASE_URL}/cameras`, { headers, timeout: '10s' });
  if (camsRes.status !== 200) {
    throw new Error(`GET /cameras that bai (HTTP ${camsRes.status})`);
  }
  const cams = camsRes.json('data') || [];
  const enabledCams = cams.filter((c) => c.isEnabled).map((c) => c.id);
  const allCamIds = cams.map((c) => c.id);
  const targetCameraIds = enabledCams.length > 0 ? enabledCams : allCamIds;

  // Tim camera + segment MP4 co that trong kho Frigate Staging
  const pbCamsRes = http.get(`${BASE_URL}/playback/cameras`, {
    headers,
    responseCallback: probeExpected,
    timeout: '10s',
  });
  const pbCams = pbCamsRes.status === 200 ? pbCamsRes.json('data') || [] : [];
  const candidateDates = ['2026-12-05', '2026-12-02', '2026-12-01', '2026-11-30'];

  let clipTarget = null;
  for (const cam of pbCams) {
    for (const dateStr of candidateDates) {
      const recRes = http.get(`${BASE_URL}/playback/cameras/${cam.id}/recordings?date=${dateStr}`, {
        headers,
        responseCallback: probeExpected,
        timeout: '12s',
      });
      if (recRes.status !== 200) continue;
      const segs = recRes.json('segments') || [];
      if (Array.isArray(segs) && segs.length > 0) {
        clipTarget = {
          cameraId: cam.id,
          cameraName: cam.name,
          date: dateStr,
          segmentCount: segs.length,
          segment: segs[0],
        };
        break;
      }
    }
    if (clipTarget) break;
  }

  return {
    targetCameraIds,
    clipTarget,
  };
}

export function runDebugStreamStorm(data) {
  if (!data.targetCameraIds || data.targetCameraIds.length === 0) {
    sleep(1);
    return;
  }
  const camId = data.targetCameraIds[(__VU + __ITER) % data.targetCameraIds.length];
  const res = http.get(`${BASE_URL}/cameras/${camId}/debug-stream`, {
    headers: { Authorization: `Bearer ${PERF_ACCESS_TOKEN}` },
    timeout: '8s',
    tags: { group: 'debug_stream_35ms' },
  });
  const ok = check(res, { 'debug-stream HTTP 200': (r) => r.status === 200 });
  debugStreamDuration.add(res.timings.duration);
  debugStreamReqs.add(1);
  debugStreamErrRate.add(!ok);
  // Dung chu ky 35ms cua apps/web/src/components/cameras/live/use-camera-debug-stream.ts
  sleep(0.035);
}

export function runPlaybackClipDownload(data) {
  if (!data.clipTarget) {
    sleep(1);
    return;
  }
  const { cameraId, segment } = data.clipTarget;
  const qs = `startAt=${encodeURIComponent(segment.startAt)}&endAt=${encodeURIComponent(segment.endAt)}`;
  const res = http.get(`${BASE_URL}/playback/cameras/${cameraId}/clip?${qs}`, {
    headers: { Authorization: `Bearer ${PERF_ACCESS_TOKEN}` },
    responseType: 'binary',
    timeout: '25s',
    tags: { group: 'playback_clip_mp4' },
  });
  const byteLen = res.body ? res.body.byteLength : 0;
  const ok = check(res, {
    'playback clip HTTP 200': (r) => r.status === 200,
    'playback clip non-empty mp4': () => byteLen > 1000,
  });
  clipDuration.add(res.timings.duration);
  clipTtfb.add(res.timings.waiting);
  if (byteLen > 0) clipBytes.add(byteLen);
  clipReqs.add(1);
  clipErrRate.add(!ok);
  sleep(0.3);
}
