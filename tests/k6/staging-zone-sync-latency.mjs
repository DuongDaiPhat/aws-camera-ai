import fs from 'node:fs';
import { createRequire } from 'node:module';

/**
 * PERF-ZONE-SYNC-001 — Do do tre dong bo vung cam tu API -> frigate-config-sync.worker (poll 5s) -> Frigate Edge.
 *
 * Chay 3 chu ky day du tren camera test cam_1_nhan:
 *   1. POST /cameras/:id/zones  -> cho camera_frigate_settings.sync_status = 'SYNCED' & applied_version = config_version
 *   2. PATCH /zones/:zoneId     -> cho SYNCED
 *   3. DELETE /zones/:zoneId    -> cho SYNCED
 * Tu dong don sach 100% vung tam trong finally; khong luu token ra JSON/log.
 */

const ORCHESTRATOR_URL = (process.env.ORCHESTRATOR_URL || 'http://127.0.0.1:3001/api/v1').replace(
  /\/$/,
  '',
);
const CAMERA_ID = process.env.CAMERA_ID || '3bc72a37-6cd2-4be3-b68c-abbd466cab32';
const ACCESS_TOKEN = (process.env.PERF_ACCESS_TOKEN || '').trim();
const DATABASE_URL = process.env.DATABASE_URL || '';
const CYCLES = Number(process.env.ZONE_SYNC_CYCLES || 3);
const SYNC_TIMEOUT_MS = Number(process.env.SYNC_TIMEOUT_MS || 25000);
const SUMMARY_FILE = process.env.SUMMARY_FILE || '';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function loadPgPool() {
  const require = createRequire(import.meta.url);
  for (const candidate of ['pg', '/workspace/node_modules/pg', '/app/node_modules/pg']) {
    try {
      return require(candidate).Pool;
    } catch {
      // try next
    }
  }
  throw new Error('Khong tim thay pg module.');
}

async function readFrigateSyncRow(pool, cameraId) {
  const res = await pool.query(
    `SELECT config_version, applied_version, sync_status, sync_error_code, sync_error_message, updated_at
     FROM camera_frigate_settings
     WHERE camera_id = $1
     LIMIT 1`,
    [cameraId],
  );
  return res.rows[0] || null;
}

async function waitForSynced(pool, cameraId, minConfigVersion, startMs) {
  const deadline = Date.now() + SYNC_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const row = await readFrigateSyncRow(pool, cameraId);
    if (
      row &&
      Number(row.config_version) >= minConfigVersion &&
      Number(row.applied_version) >= Number(row.config_version) &&
      row.sync_status === 'SYNCED'
    ) {
      return {
        synced: true,
        elapsedMs: Date.now() - startMs,
        configVersion: Number(row.config_version),
        appliedVersion: Number(row.applied_version),
        syncStatus: row.sync_status,
        lastError: row.sync_error_code || row.sync_error_message || null,
      };
    }
    await sleep(150);
  }
  const lastRow = await readFrigateSyncRow(pool, cameraId);
  return {
    synced: false,
    elapsedMs: Date.now() - startMs,
    configVersion: lastRow ? Number(lastRow.config_version) : null,
    appliedVersion: lastRow ? Number(lastRow.applied_version) : null,
    syncStatus: lastRow?.sync_status ?? 'MISSING',
    lastError: lastRow?.sync_error_code || lastRow?.sync_error_message || 'SYNC_TIMEOUT',
  };
}

async function apiJson(method, path, body) {
  const t0 = performance.now();
  const res = await fetch(`${ORCHESTRATOR_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const apiMs = Math.round((performance.now() - t0) * 100) / 100;
  let data = null;
  const text = await res.text();
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text.slice(0, 200) };
  }
  return { status: res.status, apiMs, data };
}

async function main() {
  if (!ACCESS_TOKEN || !DATABASE_URL) {
    throw new Error('Thieu PERF_ACCESS_TOKEN hoac DATABASE_URL cho PERF-ZONE-SYNC-001.');
  }
  const Pool = loadPgPool();
  const pool = new Pool({ connectionString: DATABASE_URL, max: 3 });
  const runId = `perf-zsync-${Date.now().toString(36)}`;
  const cycles = [];
  const allSyncMs = [];
  const allApiMs = [];
  const createdZoneIds = [];

  try {
    for (let c = 1; c <= CYCLES; c += 1) {
      const before = await readFrigateSyncRow(pool, CAMERA_ID);
      const baseVer = Number(before?.config_version || 0);

      // 1) Create zone
      const tCreate = Date.now();
      const createRes = await apiJson('POST', `/cameras/${CAMERA_ID}/zones`, {
        name: `Perf Sync Zone ${c}`,
        slug: `perf_zsync_${Date.now().toString(36)}_${c}`,
        zoneType: 'RESTRICTED',
        polygon: [
          [0.15, 0.15],
          [0.45, 0.15],
          [0.45, 0.45],
          [0.15, 0.45],
        ],
        minDwellSeconds: 5,
        isEnabled: true,
      });
      allApiMs.push(createRes.apiMs);
      const zoneId = createRes.data?.id || null;
      if (zoneId) createdZoneIds.push(zoneId);
      const createSync = await waitForSynced(pool, CAMERA_ID, baseVer + 1, tCreate);
      if (createSync.synced) allSyncMs.push(createSync.elapsedMs);

      // 2) Patch zone
      let patchRes = null;
      let patchSync = null;
      if (zoneId) {
        const tPatch = Date.now();
        patchRes = await apiJson('PATCH', `/zones/${zoneId}`, {
          name: `Perf Sync Zone ${c} Updated`,
          polygon: [
            [0.2, 0.2],
            [0.5, 0.2],
            [0.5, 0.5],
            [0.2, 0.5],
          ],
        });
        allApiMs.push(patchRes.apiMs);
        patchSync = await waitForSynced(
          pool,
          CAMERA_ID,
          (createSync.configVersion || baseVer + 1) + 1,
          tPatch,
        );
        if (patchSync.synced) allSyncMs.push(patchSync.elapsedMs);
      }

      // 3) Delete zone
      let delRes = null;
      let delSync = null;
      if (zoneId) {
        const tDel = Date.now();
        delRes = await apiJson('DELETE', `/zones/${zoneId}`);
        allApiMs.push(delRes.apiMs);
        delSync = await waitForSynced(
          pool,
          CAMERA_ID,
          (patchSync?.configVersion || createSync.configVersion || baseVer + 2) + 1,
          tDel,
        );
        if (delSync.synced) allSyncMs.push(delSync.elapsedMs);
      }

      cycles.push({
        cycle: c,
        create: { status: createRes.status, apiMs: createRes.apiMs, ...createSync },
        patch: patchRes ? { status: patchRes.status, apiMs: patchRes.apiMs, ...patchSync } : null,
        delete: delRes ? { status: delRes.status, apiMs: delRes.apiMs, ...delSync } : null,
      });
    }
  } finally {
    // Dam bao khong con zone tam perf_zsync_% trong DB
    await pool.query(`DELETE FROM zones WHERE slug LIKE 'perf_zsync_%'`).catch(() => {});
    await pool.end();
  }

  const totalOps = cycles.length * 3;
  const syncedOps = allSyncMs.length;

  const summary = {
    suite: 'PERF-ZONE-SYNC-001',
    runId,
    executedAt: new Date().toISOString(),
    cameraId: CAMERA_ID,
    cyclesRequested: CYCLES,
    totalOperations: totalOps,
    syncedOperations: syncedOps,
    syncSuccessRate: Math.round((syncedOps / Math.max(1, totalOps)) * 10000) / 10000,
    apiLatencyMs: stats(allApiMs),
    e2eFrigateSyncMs: stats(allSyncMs),
    cycles,
  };

  if (SUMMARY_FILE) {
    fs.writeFileSync(SUMMARY_FILE, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  }
  console.log(
    `===PERF_ZONE_SYNC_START===\n${JSON.stringify(summary, null, 2)}\n===PERF_ZONE_SYNC_END===`,
  );

  const ok = syncedOps === totalOps && summary.e2eFrigateSyncMs.p95 <= 8000;
  process.exit(ok ? 0 : 99);
}

main().catch((err) => {
  console.error('PERF-ZONE-SYNC-001 error:', err);
  process.exit(1);
});
