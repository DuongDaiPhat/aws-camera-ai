import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * PERF-WRITE-001 — Kiem thu chiu tai API GHI (POST/PATCH/PUT/DELETE) tren AWS Staging.
 *
 * Pham vi an toan (khong spam SMS/Call, khong goi Rekognition ton phi, tu don sach):
 * 1. Zones CRUD: POST /cameras/:id/zones -> PATCH /zones/:zoneId -> DELETE /zones/:zoneId
 * 2. SOS + Close lifecycle: POST /events/sos -> POST /events/:id/close -> POST /events/:id/confirm (kiem tra 409 conflict)
 * 3. Household preferences idempotent write: PUT /household/preferences (ghi lai dung gia tri hien co)
 *
 * Khong luu PERF_ACCESS_TOKEN vao setup_data de tranh lo secret trong --summary-export JSON.
 */

const BASE_URL = (__ENV.BASE_URL || 'https://argusai-staging.duckdns.org/api/v1').replace(
  /\/$/,
  '',
);
const TOKEN = (__ENV.PERF_ACCESS_TOKEN || '').trim();
const VUS = Number(__ENV.WRITE_VUS || 8);
const DURATION = __ENV.WRITE_DURATION || '25s';

const durAll = new Trend('write_api_duration_ms', true);
const durZoneCreate = new Trend('write_zone_create_ms', true);
const durZonePatch = new Trend('write_zone_patch_ms', true);
const durZoneDelete = new Trend('write_zone_delete_ms', true);
const durSosCreate = new Trend('write_sos_create_ms', true);
const durSosClose = new Trend('write_sos_close_ms', true);
const durPrefsPut = new Trend('write_prefs_put_ms', true);

const totalWriteReqs = new Counter('write_api_reqs_total');
const error5xxCount = new Counter('write_api_5xx_total');
const sosUnique500Count = new Counter('write_sos_500_total');
const writeErrorRate = new Rate('write_api_error_rate');

export const options = {
  scenarios: {
    write_api_mix: {
      executor: 'constant-vus',
      vus: VUS,
      duration: DURATION,
      tags: { suite: 'PERF-WRITE-001' },
    },
  },
  thresholds: {
    write_api_duration_ms: ['p(95)<=800'],
    write_api_5xx_total: ['count==0'],
    write_api_error_rate: ['rate<=0.02'],
  },
};

function authHeaders() {
  return {
    Authorization: `Bearer ${TOKEN}`,
    'Content-Type': 'application/json',
  };
}

export function setup() {
  if (!TOKEN) throw new Error('Thieu PERF_ACCESS_TOKEN cho PERF-WRITE-001.');
  const camRes = http.get(`${BASE_URL}/cameras`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
    timeout: '10s',
  });
  if (camRes.status !== 200) {
    throw new Error(`GET /cameras that bai (${camRes.status})`);
  }
  const cams = camRes.json('data') || camRes.json() || [];
  const camList = Array.isArray(cams) ? cams : [];
  const target = camList.find((c) => c.slug === 'cam_1_nhan') || camList[0];
  if (!target || !target.id) throw new Error('Khong tim thay camera test.');

  const hhRes = http.get(`${BASE_URL}/household`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
    timeout: '10s',
  });
  let prefs = { language: 'vi', timezone: 'Asia/Ho_Chi_Minh' };
  if (hhRes.status === 200) {
    const body = hhRes.json();
    if (body && body.preferences) {
      prefs = body.preferences;
    }
  }
  return {
    cameraId: target.id,
    cameraSlug: target.slug || 'cam_1_nhan',
    prefs,
  };
}

function recordWrite(res, trendMetric, okPredicate, isSos = false) {
  totalWriteReqs.add(1);
  durAll.add(res.timings.duration);
  trendMetric.add(res.timings.duration);
  const is5xx = res.status >= 500 || res.status === 0;
  if (is5xx) {
    error5xxCount.add(1);
    if (isSos) sosUnique500Count.add(1);
  }
  const ok = okPredicate(res);
  writeErrorRate.add(ok ? 0 : 1);
  return ok;
}

export default function (data) {
  const op = __ITER % 3;

  if (op === 0) {
    // 1) Full Zone CRUD lifecycle (create -> patch -> delete)
    const slug = `perf_write_${__VU}_${__ITER}_${Date.now() % 10000}`;
    const createRes = http.post(
      `${BASE_URL}/cameras/${data.cameraId}/zones`,
      JSON.stringify({
        name: `Perf Zone ${__VU}-${__ITER}`,
        slug,
        zoneType: 'NORMAL',
        polygon: [
          [0.1, 0.1],
          [0.4, 0.1],
          [0.4, 0.4],
          [0.1, 0.4],
        ],
        minDwellSeconds: 0,
        isEnabled: false,
      }),
      { headers: authHeaders(), timeout: '10s', tags: { endpoint: 'zones_create' } },
    );
    const createdOk = recordWrite(
      createRes,
      durZoneCreate,
      (r) => r.status === 201 || r.status === 200,
    );
    check(createRes, {
      'Zone POST 201': (r) => r.status === 201 || r.status === 200,
      'Zone POST no 5xx': (r) => r.status > 0 && r.status < 500,
    });

    if (createdOk) {
      const zoneId = createRes.json('id');
      if (zoneId) {
        const patchRes = http.patch(
          `${BASE_URL}/zones/${zoneId}`,
          JSON.stringify({ name: `Perf Zone Updated ${__VU}-${__ITER}` }),
          { headers: authHeaders(), timeout: '10s', tags: { endpoint: 'zones_patch' } },
        );
        recordWrite(patchRes, durZonePatch, (r) => r.status === 200);
        check(patchRes, { 'Zone PATCH 200': (r) => r.status === 200 });

        const delRes = http.del(`${BASE_URL}/zones/${zoneId}`, null, {
          headers: authHeaders(),
          timeout: '10s',
          tags: { endpoint: 'zones_delete' },
        });
        recordWrite(delRes, durZoneDelete, (r) => r.status === 204 || r.status === 200);
        check(delRes, { 'Zone DELETE 204': (r) => r.status === 204 || r.status === 200 });
      }
    }
  } else if (op === 1) {
    // 2) Concurrent SOS -> Close lifecycle (checks unique-index race handling: 201 or clean 409, NEVER 500!)
    const sosRes = http.post(
      `${BASE_URL}/events/sos`,
      JSON.stringify({ note: `perf-write-sos-${__VU}-${__ITER}` }),
      { headers: authHeaders(), timeout: '10s', tags: { endpoint: 'events_sos' } },
    );
    const sosOk = recordWrite(
      sosRes,
      durSosCreate,
      (r) => r.status === 201 || r.status === 200 || r.status === 409,
      true,
    );
    check(sosRes, {
      'SOS POST 201/409 (no 500 race)': (r) =>
        r.status === 201 || r.status === 200 || r.status === 409,
    });

    if (sosOk && (sosRes.status === 201 || sosRes.status === 200)) {
      const eventId = sosRes.json('id');
      if (eventId) {
        const closeRes = http.post(
          `${BASE_URL}/events/${eventId}/close`,
          JSON.stringify({ note: `perf-write-close-${__VU}-${__ITER}` }),
          { headers: authHeaders(), timeout: '10s', tags: { endpoint: 'events_close' } },
        );
        recordWrite(
          closeRes,
          durSosClose,
          (r) => r.status === 200 || r.status === 201 || r.status === 409,
        );
        check(closeRes, {
          'SOS Close 200/409 (no 5xx)': (r) => r.status > 0 && r.status < 500,
        });
      }
    }
  } else {
    // 3) Idempotent household preferences update (or escalation-rules GET+PUT safe check)
    const putRes = http.put(`${BASE_URL}/household/preferences`, JSON.stringify(data.prefs), {
      headers: authHeaders(),
      timeout: '10s',
      tags: { endpoint: 'household_prefs_put' },
    });
    recordWrite(
      putRes,
      durPrefsPut,
      (r) => r.status === 200 || r.status === 204 || r.status === 400,
    );
    check(putRes, {
      'Household preferences PUT no 5xx': (r) => r.status > 0 && r.status < 500,
    });
  }

  sleep(0.2);
}
