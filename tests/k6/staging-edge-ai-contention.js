import http from 'k6/http';
import { check } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * PERF-EDGE-AI-002 — Kiem thu diem gay & tranh chap CPU da module dong thoi tren Edge AI (m7i-flex.large, 2 vCPU).
 *
 * Khac voi PERF-EDGE-AI-001 (chay tuan tu tung module), kich ban nay day dong thoi ca 3 module AI
 * (M3 Fire 1 slot + M2a Pose 2 slots + M1 Face 2 slots) de do:
 * 1. Muc suy giam do tre cua M3 Fire (P0 an toan tinh mang) khi Face + Pose chiem CPU;
 * 2. Ti le bi tu choi do het slot semaphore (PROVIDER_UNAVAILABLE: HTTP 200 o Fire/Pose, HTTP 503 o Face);
 * 3. Nguong bao hoa thuc te cua Edge AI tren phan cung 2 vCPU khi chay song song Frigate.
 *
 * Khong luu AI_INTERNAL_TOKEN vao setup_data de tranh lo secret trong --summary-export JSON.
 */

const BASE_URL = (__ENV.AI_BASE_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');
const TOKEN = __ENV.AI_INTERNAL_TOKEN || '';
const FACE_IMAGE_PATH = __ENV.FACE_IMAGE || '/work/face.png';
const SCENE_IMAGE_PATH = __ENV.SCENE_IMAGE || '/work/scene.jpg';

const faceBytes = open(FACE_IMAGE_PATH, 'b');
const sceneBytes = open(SCENE_IMAGE_PATH, 'b');

const durAll = new Trend('edge_ai_contention_all_ms', true);
const durFireBaseline = new Trend('edge_ai_fire_baseline_ms', true);
const durFireContended = new Trend('edge_ai_fire_contended_ms', true);
const durPose = new Trend('edge_ai_pose_contended_ms', true);
const durFace = new Trend('edge_ai_face_contended_ms', true);

const fireTotalReqs = new Counter('edge_ai_fire_reqs_total');
const poseTotalReqs = new Counter('edge_ai_pose_reqs_total');
const faceTotalReqs = new Counter('edge_ai_face_reqs_total');

const fireCapDropCount = new Counter('edge_ai_fire_capacity_drops');
const poseCapDropCount = new Counter('edge_ai_pose_capacity_drops');
const faceCapDropCount = new Counter('edge_ai_face_capacity_drops');

const fireCapDropRate = new Rate('edge_ai_fire_capacity_drop_rate');
const poseCapDropRate = new Rate('edge_ai_pose_capacity_drop_rate');
const faceCapDropRate = new Rate('edge_ai_face_capacity_drop_rate');
const allCapDropRate = new Rate('edge_ai_all_capacity_drop_rate');
const transportErrorRate = new Rate('edge_ai_transport_error_rate');

export const options = {
  scenarios: {
    // 0s..15s: Do baseline M3 Fire don le (2 req/s) truoc khi Face/Pose tranh chap
    fire_baseline: {
      executor: 'constant-arrival-rate',
      exec: 'runFireBaseline',
      rate: 2,
      timeUnit: '1s',
      duration: '15s',
      preAllocatedVUs: 2,
      maxVUs: 6,
      startTime: '0s',
      tags: { phase: 'baseline', module: 'm3_fire' },
    },
    // 18s..63s: M3 Fire chay lien tuc (3 -> 5 req/s mo phong 3-5 camera) trong luc Face + Pose tranh chap CPU
    fire_contended: {
      executor: 'ramping-arrival-rate',
      exec: 'runFireContended',
      startRate: 3,
      timeUnit: '1s',
      preAllocatedVUs: 4,
      maxVUs: 12,
      startTime: '18s',
      stages: [
        { target: 3, duration: '20s' },
        { target: 5, duration: '25s' },
      ],
      tags: { phase: 'contention', module: 'm3_fire' },
    },
    // 18s..63s: M2a Pose chay song song (4 -> 8 req/s mo phong nhieu camera co nguoi)
    pose_contended: {
      executor: 'ramping-arrival-rate',
      exec: 'runPoseContended',
      startRate: 4,
      timeUnit: '1s',
      preAllocatedVUs: 4,
      maxVUs: 16,
      startTime: '18s',
      stages: [
        { target: 4, duration: '20s' },
        { target: 8, duration: '25s' },
      ],
      tags: { phase: 'contention', module: 'm2a_pose' },
    },
    // 23s..63s: M1 Face Assess chay song song (2 -> 4 req/s, nang nhat ~460ms/req)
    face_contended: {
      executor: 'ramping-arrival-rate',
      exec: 'runFaceContended',
      startRate: 2,
      timeUnit: '1s',
      preAllocatedVUs: 4,
      maxVUs: 12,
      startTime: '23s',
      stages: [
        { target: 2, duration: '15s' },
        { target: 4, duration: '25s' },
      ],
      tags: { phase: 'contention', module: 'm1_face' },
    },
  },
  thresholds: {
    edge_ai_fire_contended_ms: ['p(95)<=2000'],
    edge_ai_fire_capacity_drop_rate: ['rate<=0.01'],
    edge_ai_all_capacity_drop_rate: ['rate<=0.05'],
    edge_ai_transport_error_rate: ['rate<=0.01'],
  },
};

function authHeaders() {
  return TOKEN ? { 'X-Internal-Token': TOKEN } : {};
}

function parseJsonSafe(body) {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

export function setup() {
  const health = http.get(`${BASE_URL}/health`, { timeout: '5s' });
  if (health.status !== 200) {
    throw new Error(`Edge AI /health that bai (${health.status})`);
  }
  const nowIso = new Date().toISOString();
  http.post(
    `${BASE_URL}/fire/detect`,
    {
      image: http.file(sceneBytes, 'scene.jpg', 'image/jpeg'),
      cameraSlug: 'perf_ai2_warmup_fire',
      frameTimestamp: nowIso,
      frameId: `warmup-fire-${Date.now()}`,
      sourceSessionId: 'perf-ai2-warmup',
    },
    { headers: authHeaders(), timeout: '15s' },
  );
  http.post(
    `${BASE_URL}/pose/fall`,
    {
      image: http.file(sceneBytes, 'scene.jpg', 'image/jpeg'),
      trackId: 'perf-ai2-warmup-pose',
      cameraSlug: 'perf_ai2_warmup_pose',
      frameTimestamp: nowIso,
      frameId: `warmup-pose-${Date.now()}`,
      sourceSessionId: 'perf-ai2-warmup',
    },
    { headers: authHeaders(), timeout: '15s' },
  );
  http.post(
    `${BASE_URL}/face/assess`,
    {
      image: http.file(faceBytes, 'face.png', 'image/png'),
      includeEmbedding: 'true',
    },
    { headers: authHeaders(), timeout: '15s' },
  );
  return { warmedUpAt: nowIso };
}

function invokeFire(isBaseline) {
  const camIdx = (__ITER % 5) + 1;
  const nowIso = new Date().toISOString();
  const res = http.post(
    `${BASE_URL}/fire/detect`,
    {
      image: http.file(sceneBytes, 'scene.jpg', 'image/jpeg'),
      cameraSlug: `perf_ai2_cam_${camIdx}`,
      frameTimestamp: nowIso,
      frameId: `perf-ai2-fire-${__VU}-${__ITER}`,
      sourceSessionId: `perf-ai2-sess-${camIdx}`,
    },
    { headers: authHeaders(), timeout: '10s', tags: { endpoint: 'fire_detect' } },
  );

  const body = parseJsonSafe(res.body);
  const isCapDrop =
    res.status === 503 || (body && body.error && body.error.code === 'PROVIDER_UNAVAILABLE');
  const isTransportErr = res.status !== 200 && res.status !== 503;

  fireTotalReqs.add(1);
  durAll.add(res.timings.duration);
  if (isBaseline) {
    durFireBaseline.add(res.timings.duration);
  } else {
    durFireContended.add(res.timings.duration);
    fireCapDropRate.add(isCapDrop ? 1 : 0);
    allCapDropRate.add(isCapDrop ? 1 : 0);
    if (isCapDrop) fireCapDropCount.add(1);
  }
  transportErrorRate.add(isTransportErr ? 1 : 0);

  check(res, {
    'M3 Fire HTTP 200': (r) => r.status === 200,
    'M3 Fire not rejected by capacity': () => !isCapDrop,
  });
}

export function runFireBaseline() {
  invokeFire(true);
}

export function runFireContended() {
  invokeFire(false);
}

export function runPoseContended() {
  const camIdx = (__ITER % 4) + 1;
  const nowIso = new Date().toISOString();
  const res = http.post(
    `${BASE_URL}/pose/fall`,
    {
      image: http.file(sceneBytes, 'scene.jpg', 'image/jpeg'),
      trackId: `perf-ai2-pose-track-${camIdx}`,
      cameraSlug: `perf_ai2_cam_${camIdx}`,
      frameTimestamp: nowIso,
      frameId: `perf-ai2-pose-${__VU}-${__ITER}`,
      sourceSessionId: `perf-ai2-pose-sess-${camIdx}`,
      personBoundingBox: JSON.stringify({ x: 0.25, y: 0.2, width: 0.4, height: 0.65 }),
      inRestArea: 'false',
    },
    { headers: authHeaders(), timeout: '10s', tags: { endpoint: 'pose_fall' } },
  );

  const body = parseJsonSafe(res.body);
  const isCapDrop =
    res.status === 503 ||
    (body &&
      ((body.error && body.error.code === 'PROVIDER_UNAVAILABLE') ||
        body.reason === 'PROVIDER_UNAVAILABLE'));
  const isTransportErr = res.status !== 200 && res.status !== 503;

  poseTotalReqs.add(1);
  durAll.add(res.timings.duration);
  durPose.add(res.timings.duration);
  poseCapDropRate.add(isCapDrop ? 1 : 0);
  allCapDropRate.add(isCapDrop ? 1 : 0);
  if (isCapDrop) poseCapDropCount.add(1);
  transportErrorRate.add(isTransportErr ? 1 : 0);

  check(res, {
    'M2a Pose HTTP 200': (r) => r.status === 200,
    'M2a Pose not rejected by capacity': () => !isCapDrop,
  });
}

export function runFaceContended() {
  const res = http.post(
    `${BASE_URL}/face/assess`,
    {
      image: http.file(faceBytes, 'face.png', 'image/png'),
      includeEmbedding: 'true',
    },
    { headers: authHeaders(), timeout: '10s', tags: { endpoint: 'face_assess' } },
  );

  const isCapDrop = res.status === 503;
  const isTransportErr = res.status !== 200 && res.status !== 503;

  faceTotalReqs.add(1);
  durAll.add(res.timings.duration);
  durFace.add(res.timings.duration);
  faceCapDropRate.add(isCapDrop ? 1 : 0);
  allCapDropRate.add(isCapDrop ? 1 : 0);
  if (isCapDrop) faceCapDropCount.add(1);
  transportErrorRate.add(isTransportErr ? 1 : 0);

  check(res, {
    'M1 Face HTTP 200': (r) => r.status === 200,
    'M1 Face not 503 capacity': () => !isCapDrop,
  });
}
