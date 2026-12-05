import http from 'k6/http';
import { check } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * PERF-EDGE-AI-001 — Load test truc tiep Edge AI Service (FastAPI) tren AWS Staging Edge (m7i-flex.large).
 *
 * Do du 3 module AI that trong cung mot phien:
 * - M3 Fire/Smoke   : POST /fire/detect   (mac dinh 2 req/s x 30s)
 * - M2a Pose/Fall   : POST /pose/fall     (mac dinh 3 req/s x 30s)
 * - M1 Face Quality : POST /face/assess   (mac dinh 2 req/s x 30s)
 * - Health probes   : GET /health, GET /fire/health
 *
 * Khong luu AI_INTERNAL_TOKEN vao setup_data de tranh lo secret trong --summary-export JSON.
 */

const BASE_URL = (__ENV.AI_BASE_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');
const TOKEN = __ENV.AI_INTERNAL_TOKEN || '';
const STAGE_DURATION = __ENV.STAGE_DURATION || '30s';
const FIRE_RATE = Number(__ENV.FIRE_RATE || 2);
const POSE_RATE = Number(__ENV.POSE_RATE || 3);
const FACE_RATE = Number(__ENV.FACE_RATE || 2);
const FACE_IMAGE_PATH = __ENV.FACE_IMAGE || '/work/face.png';
const SCENE_IMAGE_PATH = __ENV.SCENE_IMAGE || '/work/scene.jpg';

const faceBytes = open(FACE_IMAGE_PATH, 'b');
const sceneBytes = open(SCENE_IMAGE_PATH, 'b');

const durAll = new Trend('edge_ai_all_duration', true);
const durFire = new Trend('edge_ai_fire_duration', true);
const durPose = new Trend('edge_ai_pose_duration', true);
const durFace = new Trend('edge_ai_face_duration', true);
const measuredReqs = new Counter('edge_ai_measured_reqs');
const errorRate = new Rate('edge_ai_error_rate');

const stageSeconds = Number.parseInt(STAGE_DURATION, 10) || 30;

export const options = {
  scenarios: {
    fire_detect: {
      executor: 'constant-arrival-rate',
      exec: 'runFire',
      rate: FIRE_RATE,
      timeUnit: '1s',
      duration: STAGE_DURATION,
      preAllocatedVUs: 2,
      maxVUs: 6,
      startTime: '0s',
      tags: { module: 'm3_fire' },
    },
    pose_fall: {
      executor: 'constant-arrival-rate',
      exec: 'runPose',
      rate: POSE_RATE,
      timeUnit: '1s',
      duration: STAGE_DURATION,
      preAllocatedVUs: 2,
      maxVUs: 6,
      startTime: `${stageSeconds + 2}s`,
      tags: { module: 'm2a_pose' },
    },
    face_assess: {
      executor: 'constant-arrival-rate',
      exec: 'runFace',
      rate: FACE_RATE,
      timeUnit: '1s',
      duration: STAGE_DURATION,
      preAllocatedVUs: 2,
      maxVUs: 6,
      startTime: `${(stageSeconds + 2) * 2}s`,
      tags: { module: 'm1_face' },
    },
  },
  thresholds: {
    edge_ai_all_duration: ['p(95)<=2000'],
    edge_ai_fire_duration: ['p(95)<=2000'],
    edge_ai_pose_duration: ['p(95)<=2000'],
    edge_ai_face_duration: ['p(95)<=2000'],
    edge_ai_error_rate: ['rate<=0.01'],
    http_req_failed: ['rate<=0.01'],
  },
};

function authHeaders() {
  return TOKEN ? { 'X-Internal-Token': TOKEN } : {};
}

export function setup() {
  const health = http.get(`${BASE_URL}/health`, { timeout: '5s' });
  if (health.status !== 200) {
    throw new Error(`Edge AI /health that bai (${health.status})`);
  }
  const fireHealth = http.get(`${BASE_URL}/fire/health`, {
    headers: authHeaders(),
    timeout: '5s',
  });

  // Warm-up ca 3 model AI 1 lan truoc khi do
  const nowIso = new Date().toISOString();
  const warmFire = http.post(
    `${BASE_URL}/fire/detect`,
    {
      image: http.file(sceneBytes, 'scene.jpg', 'image/jpeg'),
      cameraSlug: 'perf_edge_warmup_fire',
      frameTimestamp: nowIso,
      frameId: `warmup-fire-${Date.now()}`,
      sourceSessionId: 'perf-edge-warmup',
    },
    { headers: authHeaders(), timeout: '15s' },
  );
  const warmPose = http.post(
    `${BASE_URL}/pose/fall`,
    {
      image: http.file(sceneBytes, 'scene.jpg', 'image/jpeg'),
      trackId: 'perf-edge-warmup-track',
      cameraSlug: 'perf_edge_warmup_pose',
      frameTimestamp: nowIso,
      frameId: `warmup-pose-${Date.now()}`,
      sourceSessionId: 'perf-edge-warmup',
    },
    { headers: authHeaders(), timeout: '15s' },
  );
  const warmFace = http.post(
    `${BASE_URL}/face/assess`,
    {
      image: http.file(faceBytes, 'face.png', 'image/png'),
      includeEmbedding: 'true',
    },
    { headers: authHeaders(), timeout: '15s' },
  );

  return {
    baseUrl: BASE_URL,
    serviceVersion: health.json('version') || 'unknown',
    faceProvider: health.json('face_provider') || 'unknown',
    fireHealthStatus: fireHealth.status,
    sessionId: `perf-edge-${Date.now()}`,
    config: {
      stageDuration: STAGE_DURATION,
      fireRate: FIRE_RATE,
      poseRate: POSE_RATE,
      faceRate: FACE_RATE,
    },
    warmup: {
      fireStatus: warmFire.status,
      fireMs: Math.round(warmFire.timings.duration),
      poseStatus: warmPose.status,
      poseMs: Math.round(warmPose.timings.duration),
      faceStatus: warmFace.status,
      faceMs: Math.round(warmFace.timings.duration),
    },
  };
}

export function runFire(data) {
  const ts = new Date().toISOString();
  const res = http.post(
    `${BASE_URL}/fire/detect`,
    {
      image: http.file(sceneBytes, 'scene.jpg', 'image/jpeg'),
      cameraSlug: `perf_edge_fire_vu_${__VU}`,
      frameTimestamp: ts,
      frameId: `fire-${__VU}-${__ITER}-${Date.now()}`,
      sourceSessionId: data.sessionId,
    },
    { headers: authHeaders(), tags: { module: 'm3_fire' }, timeout: '10s' },
  );
  const ok = check(res, { 'fire/detect HTTP 200': (r) => r.status === 200 });
  durAll.add(res.timings.duration);
  durFire.add(res.timings.duration);
  measuredReqs.add(1);
  errorRate.add(!ok);
}

export function runPose(data) {
  const ts = new Date().toISOString();
  const res = http.post(
    `${BASE_URL}/pose/fall`,
    {
      image: http.file(sceneBytes, 'scene.jpg', 'image/jpeg'),
      trackId: `perf-edge-track-${__VU}`,
      cameraSlug: `perf_edge_pose_vu_${__VU}`,
      frameTimestamp: ts,
      frameId: `pose-${__VU}-${__ITER}-${Date.now()}`,
      sourceSessionId: data.sessionId,
    },
    { headers: authHeaders(), tags: { module: 'm2a_pose' }, timeout: '10s' },
  );
  const ok = check(res, { 'pose/fall HTTP 200': (r) => r.status === 200 });
  durAll.add(res.timings.duration);
  durPose.add(res.timings.duration);
  measuredReqs.add(1);
  errorRate.add(!ok);
}

export function runFace() {
  const res = http.post(
    `${BASE_URL}/face/assess`,
    {
      image: http.file(faceBytes, 'face.png', 'image/png'),
      includeEmbedding: 'true',
    },
    { headers: authHeaders(), tags: { module: 'm1_face' }, timeout: '10s' },
  );
  const ok = check(res, {
    'face/assess HTTP 200': (r) => r.status === 200 && r.json('gateStatus') !== undefined,
  });
  durAll.add(res.timings.duration);
  durFace.add(res.timings.duration);
  measuredReqs.add(1);
  errorRate.add(!ok);
}

export default function (data) {
  runFire(data);
}
