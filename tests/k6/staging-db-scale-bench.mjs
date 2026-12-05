import fs from 'node:fs';
import { createRequire } from 'node:module';

/**
 * PERF-DB-001 — Benchmark quy mo du lieu lon tren DB sao chep tach biet (perf_scale_clone).
 *
 * KHONG BAO GIO ghi/sua du lieu tren DB that `camerai`.
 * Chay tren `perf_scale_clone` (da sao chep schema + metadata user/camera tu `camerai`),
 * bom synthetic:
 * - 150,000 dong `events`
 * - 500,000 dong `playback_frames`
 * sau do chay `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` cho dung cac cau lenh SQL san xuat cua:
 * 1. EventsRepository.listEvents (page 1, LIMIT 20 OFFSET 0, co can_access_camera)
 * 2. EventsRepository.listEvents (trang sau, LIMIT 20 OFFSET 10000, co can_access_camera)
 * 3. EventsRepository.listEvents COUNT(*) (co can_access_camera)
 * 4. EventsRepository.getEventStats (24h & 30d, co can_access_camera)
 * 5. PlaybackFramesRepository.frames (1h range tren 500,000 dong)
 * 6. PlaybackFramesRepository.prune (DELETE LIMIT 10000 tren 500,000 dong)
 */

const CLONE_DATABASE_URL = process.env.CLONE_DATABASE_URL || '';
const TARGET_EVENTS = Number(process.env.SCALE_EVENTS || 150000);
const TARGET_PLAYBACK_FRAMES = Number(process.env.SCALE_PLAYBACK_FRAMES || 500000);
const SUMMARY_FILE = process.env.SUMMARY_FILE || '';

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

async function explainQuery(pool, name, sql, params = []) {
  const res = await pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
  const plan = res.rows[0]['QUERY PLAN'][0];
  const root = plan.Plan || {};
  const executionMs = Math.round((plan['Execution Time'] || 0) * 100) / 100;
  const planningMs = Math.round((plan['Planning Time'] || 0) * 100) / 100;

  // Thu thap cac loai Scan trong plan (Seq Scan vs Index Scan)
  const scanNodes = [];
  function walk(node) {
    if (!node) return;
    if (String(node['Node Type'] || '').includes('Scan')) {
      scanNodes.push({
        type: node['Node Type'],
        relation: node['Relation Name'] || null,
        index: node['Index Name'] || null,
        actualRows: node['Actual Rows'],
        rowsRemovedByFilter: node['Rows Removed by Filter'] || 0,
      });
    }
    if (Array.isArray(node.Plans)) {
      for (const child of node.Plans) walk(child);
    }
  }
  walk(root);

  return {
    name,
    planningMs,
    executionMs,
    sharedHitBlocks: root['Shared Hit Blocks'] || 0,
    sharedReadBlocks: root['Shared Read Blocks'] || 0,
    actualRows: root['Actual Rows'],
    hasSeqScan: scanNodes.some((s) => s.type === 'Seq Scan'),
    scans: scanNodes,
  };
}

async function main() {
  if (!CLONE_DATABASE_URL || !CLONE_DATABASE_URL.includes('perf_scale_clone')) {
    throw new Error('AN TOAN: CLONE_DATABASE_URL bat buoc tro vao DB tach biet perf_scale_clone.');
  }

  const Pool = loadPgPool();
  const pool = new Pool({ connectionString: CLONE_DATABASE_URL, max: 4 });
  const startedAt = Date.now();

  try {
    // Lay 1 actor CAREGIVER & 1 camera co san tu clone
    const actorRes = await pool.query(
      `SELECT u.id AS user_id, c.id AS camera_id
       FROM cameras c
       JOIN devices d ON d.id = c.device_id
       JOIN users u ON u.id = d.owner_user_id
       WHERE c.is_enabled = true
       LIMIT 1`,
    );
    const seed = actorRes.rows[0];
    if (!seed) throw new Error('Khong tim thay user/camera trong perf_scale_clone.');

    const tSeed0 = Date.now();
    // 1) Bom 150,000 events realistic trai deu 30 ngay
    await pool.query(
      `INSERT INTO events (
         camera_id, event_type, status, priority, source, track_id,
         confidence, detected_at, created_at, ai_results
       )
       SELECT
         $1::uuid,
         (ARRAY['PERSON_DETECTED','PERSON_DETECTED','PERSON_DETECTED','UNKNOWN_PERSON','RESTRICTED_ZONE','FALL_DETECTED','FIRE_SMOKE_DETECTED'])[1 + (g % 7)]::event_type,
         (ARRAY['DETECTED','NOTIFIED','RESOLVED','CLOSED','ESCALATED'])[1 + (g % 5)]::event_status,
         (ARRAY['P3','P3','P3','P2','P1','P1','P0'])[1 + (g % 7)]::priority_level,
         'FRIGATE',
         'perf-db-' || g::text,
         0.85,
         now() - ((g::numeric / $2::numeric) * interval '30 days'),
         now() - ((g::numeric / $2::numeric) * interval '30 days'),
         '[]'::jsonb
       FROM generate_series(1, $2::int) AS g`,
      [seed.camera_id, TARGET_EVENTS],
    );

    // 2) Bom 500,000 playback_frames trai deu 7 ngay (moi 1.2s)
    await pool.query(
      `INSERT INTO playback_frames (camera_id, observed_at, boxes)
       SELECT
         $1::uuid,
         now() - interval '10 days' + (g * interval '1 second'),
         '[{"t":"p1","b":[0.2,0.2,0.4,0.7]}]'::jsonb
       FROM generate_series(1, $2::int) AS g
       ON CONFLICT DO NOTHING`,
      [seed.camera_id, TARGET_PLAYBACK_FRAMES],
    );

    await pool.query('ANALYZE events; ANALYZE playback_frames;');
    const seedElapsedMs = Date.now() - tSeed0;

    // Kich thuoc bang sau khi seed
    const sizeRes = await pool.query(
      `SELECT relname,
              n_live_tup::bigint AS live_rows,
              pg_total_relation_size(relid)::bigint AS total_bytes,
              pg_size_pretty(pg_total_relation_size(relid)) AS pretty_size
       FROM pg_stat_user_tables
       WHERE relname IN ('events', 'playback_frames')
       ORDER BY relname`,
    );

    const visibilityPredicate = `(CASE WHEN e.event_type = 'WELLNESS_TIMEOUT'
      THEN shares_camera_household($1::uuid, e.wellness_owner_user_id)
        OR shares_camera_household($1::uuid, e.wellness_resident_user_id)
      ELSE EXISTS (
        SELECT 1 FROM cameras camera JOIN devices d ON d.id = camera.device_id
        WHERE camera.id = e.camera_id AND can_access_camera($1::uuid, camera.id)
      ) END)`;

    const benchmarks = [];

    // Q1: listEvents Page 1 (LIMIT 20 OFFSET 0)
    benchmarks.push(
      await explainQuery(
        pool,
        'events_list_page1_offset0',
        `SELECT e.id, e.event_type, e.status, e.priority, e.detected_at
         FROM events e
         LEFT JOIN LATERAL (
           SELECT object_key FROM event_media
           WHERE event_id = e.id AND media_type IN ('THUMBNAIL', 'SNAPSHOT')
           ORDER BY CASE WHEN media_type = 'THUMBNAIL' THEN 1 ELSE 2 END
           LIMIT 1
         ) em ON true
         WHERE ${visibilityPredicate}
         ORDER BY e.detected_at DESC, e.id DESC
         LIMIT 20 OFFSET 0`,
        [seed.user_id],
      ),
    );

    // Q2: listEvents Deep Pagination (LIMIT 20 OFFSET 10000)
    benchmarks.push(
      await explainQuery(
        pool,
        'events_list_deep_offset10000',
        `SELECT e.id, e.event_type, e.status, e.priority, e.detected_at
         FROM events e
         LEFT JOIN LATERAL (
           SELECT object_key FROM event_media
           WHERE event_id = e.id AND media_type IN ('THUMBNAIL', 'SNAPSHOT')
           ORDER BY CASE WHEN media_type = 'THUMBNAIL' THEN 1 ELSE 2 END
           LIMIT 1
         ) em ON true
         WHERE ${visibilityPredicate}
         ORDER BY e.detected_at DESC, e.id DESC
         LIMIT 20 OFFSET 10000`,
        [seed.user_id],
      ),
    );

    // Q3: listEvents COUNT(*) with eventVisibilityPredicate across 150k rows
    benchmarks.push(
      await explainQuery(
        pool,
        'events_count_total_150k',
        `SELECT COUNT(*)::int AS total FROM events e WHERE ${visibilityPredicate}`,
        [seed.user_id],
      ),
    );

    // Q4: getEventStats 24h
    benchmarks.push(
      await explainQuery(
        pool,
        'events_stats_24h',
        `SELECT COUNT(*)::int AS total_events,
                COUNT(*) FILTER (WHERE event_type = 'PERSON_DETECTED')::int AS person_count,
                COUNT(*) FILTER (WHERE status IN ('DETECTED','NOTIFIED','ESCALATED'))::int AS pending_count
         FROM events e
         WHERE e.detected_at >= now() - interval '24 hours' AND ${visibilityPredicate}`,
        [seed.user_id],
      ),
    );

    // Q5: getEventStats 30d (full 150k scan with per-row visibility check)
    benchmarks.push(
      await explainQuery(
        pool,
        'events_stats_30d',
        `SELECT COUNT(*)::int AS total_events,
                COUNT(*) FILTER (WHERE event_type = 'PERSON_DETECTED')::int AS person_count,
                COUNT(*) FILTER (WHERE status IN ('DETECTED','NOTIFIED','ESCALATED'))::int AS pending_count
         FROM events e
         WHERE e.detected_at >= now() - interval '30 days' AND ${visibilityPredicate}`,
        [seed.user_id],
      ),
    );

    // Q6: playback_frames 1-hour range read (on 500k rows)
    benchmarks.push(
      await explainQuery(
        pool,
        'playback_frames_1h_range_500k',
        `SELECT observed_at AS at, boxes
         FROM playback_frames
         WHERE camera_id = $1::uuid
           AND observed_at >= now() - interval '5 days'
           AND observed_at <= now() - interval '5 days' + interval '1 hour'
         ORDER BY observed_at
         LIMIT 7200`,
        [seed.camera_id],
      ),
    );

    // Q7: playback_frames prune (DELETE LIMIT 10000 on 500k rows)
    benchmarks.push(
      await explainQuery(
        pool,
        'playback_frames_prune_10k_on_500k',
        `DELETE FROM playback_frames
         WHERE (camera_id, observed_at) IN (
           SELECT camera_id, observed_at
           FROM playback_frames
           WHERE observed_at < now() - 7 * make_interval(days => 1)
           ORDER BY observed_at
           LIMIT 10000
         )`,
      ),
    );

    const worstQuery = benchmarks.reduce(
      (a, b) => (b.executionMs > a.executionMs ? b : a),
      benchmarks[0],
    );

    const summary = {
      suite: 'PERF-DB-001',
      executedAt: new Date().toISOString(),
      isolatedCloneDb: 'perf_scale_clone',
      seededRows: {
        events: TARGET_EVENTS,
        playbackFrames: TARGET_PLAYBACK_FRAMES,
      },
      seedElapsedMs,
      tableSizes: sizeRes.rows,
      benchmarks,
      worstQuery: { name: worstQuery.name, executionMs: worstQuery.executionMs },
      totalElapsedMs: Date.now() - startedAt,
    };

    if (SUMMARY_FILE) {
      fs.writeFileSync(SUMMARY_FILE, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    }
    console.log(
      `===PERF_DB_SCALE_START===\n${JSON.stringify(summary, null, 2)}\n===PERF_DB_SCALE_END===`,
    );

    // Nguong nghiem thu: tat ca query <= 500ms o quy mo 150k events / 500k playback_frames
    const ok = benchmarks.every((b) => b.executionMs <= 500);
    process.exit(ok ? 0 : 99);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('PERF-DB-001 error:', err);
  process.exit(1);
});
