import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let pg;
for (const candidate of [
  'pg',
  '/workspace/node_modules/pg',
  '/app/node_modules/pg',
  '/app/apps/orchestrator/node_modules/pg',
]) {
  try {
    pg = require(candidate);
    break;
  } catch {
    // try next path
  }
}
if (!pg) {
  throw new Error('Cannot resolve pg module');
}

/**
 * PERF-NOTIFY-001: Notification Pipeline & Escalation Burst Benchmark on AWS Staging VPC.
 *
 * Chay trong mang noi bo container orchestrator (AWS SSM), do truc tiep 2 thanh phan that:
 *   Part A: EscalationDeadlineWorkerService burst (25 su kien P0/P1 het han dong loat,
 *           do latenessMs theo tung batch 10 cua poll 5000ms + toc do day cloud_jobs SQS).
 *   Part B: NotificationRetryWorker Telegram burst (12 tin test kiem soat: 6 FIRE co mediaWait
 *           + 6 WELLNESS text thuan qua ArgusAIStagingBot, do head-of-line blocking tuan tu,
 *           thong luong msg/s va ti le DELIVERY_UNCERTAIN / 429).
 *
 * Cam ket an toan: don sach 100% dong synthetic trong events, notifications, cloud_jobs,
 * outbox_events, event_status_history trong khoi finally.
 */

const { Client } = pg;

const DATABASE_URL = process.env.DATABASE_URL;
const CAMERA_ID = process.env.CAMERA_ID || '3bc72a37-6cd2-4be3-b68c-abbd466cab32';
const RECIPIENT_USER_ID = process.env.RECIPIENT_USER_ID || 'a55b19d7-cfca-46cf-b223-656e48c70116';
const ESC_COUNT = Number(process.env.ESC_COUNT || 25);
const TG_FIRE_COUNT = Number(process.env.TG_FIRE_COUNT || 6);
const TG_TEXT_COUNT = Number(process.env.TG_TEXT_COUNT || 6);
const RUN_TAG = `perf-notify-001-${Date.now()}`;

if (!DATABASE_URL) {
  console.error('Missing DATABASE_URL');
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

async function main() {
  const client = new Client({ connectionString: DATABASE_URL });
  await client.connect();

  const createdEventIds = [];
  const startedAt = new Date().toISOString();

  try {
    // Baseline snapshot of notifications & cloud_jobs
    const { rows: beforeNotif } = await client.query(
      `SELECT channel, status, COUNT(*)::int AS cnt FROM notifications GROUP BY channel, status ORDER BY channel, status`,
    );

    // =========================================================================
    // PART A: EscalationDeadlineWorkerService Burst (25 simultaneous deadlines)
    // =========================================================================
    const escEventIds = [];
    const deadlineAt = new Date(Date.now() + 2500);
    const detectedAt = new Date(Date.now() - 28000);

    for (let i = 0; i < ESC_COUNT; i += 1) {
      const isP0 = i < 15;
      const eventType = isP0 ? 'FIRE_SMOKE_DETECTED' : 'FALL_DETECTED';
      const priority = isP0 ? 'P0' : 'P1';
      const {
        rows: [ev],
      } = await client.query(
        `INSERT INTO events (
           camera_id, event_type, status, priority, source, track_id,
           confidence, ai_label, detected_at, notified_at, escalation_deadline_at
         ) VALUES ($1, $2::event_type, 'NOTIFIED', $3::priority_level, 'FRIGATE', $4, 0.92, $5, $6, $6, $7)
         RETURNING id`,
        [
          CAMERA_ID,
          eventType,
          priority,
          `${RUN_TAG}-esc-${String(i + 1).padStart(2, '0')}`,
          isP0 ? 'fire' : 'fall',
          detectedAt,
          deadlineAt,
        ],
      );
      escEventIds.push(ev.id);
      createdEventIds.push(ev.id);
    }

    const escPollDeadline = Date.now() + 35000;
    let escRows = [];
    while (Date.now() < escPollDeadline) {
      await sleep(300);
      const { rows } = await client.query(
        `SELECT e.id, e.event_type, e.priority, e.status, e.escalated_at,
                EXTRACT(EPOCH FROM (e.escalated_at - $2::timestamptz)) * 1000.0 AS lateness_ms
         FROM events e
         WHERE e.id = ANY($1::uuid[])
         ORDER BY e.escalated_at ASC NULLS LAST, e.id ASC`,
        [escEventIds, deadlineAt],
      );
      escRows = rows;
      const done = rows.filter((r) => r.status === 'ESCALATED').length;
      if (done === ESC_COUNT) break;
    }

    // Give CloudJobPublisher 3s to flush cloud_jobs for those 25 CONNECT_CALL intents
    await sleep(3000);
    const { rows: escCloudJobs } = await client.query(
      `SELECT id, status, attempts, created_at, last_error
       FROM cloud_jobs
       WHERE event_id = ANY($1::uuid[])`,
      [escEventIds],
    );

    const escDoneRows = escRows.filter((r) => r.status === 'ESCALATED');
    const escLatenessAll = escDoneRows.map((r) => Number(r.lateness_ms));
    const batch1 = escDoneRows.slice(0, 10).map((r) => Number(r.lateness_ms));
    const batch2 = escDoneRows.slice(10, 20).map((r) => Number(r.lateness_ms));
    const batch3 = escDoneRows.slice(20).map((r) => Number(r.lateness_ms));
    const escDrainMs = escDoneRows.length
      ? Number(
          (
            new Date(escDoneRows[escDoneRows.length - 1].escalated_at).getTime() -
            deadlineAt.getTime()
          ).toFixed(2),
        )
      : null;

    const cloudJobsByStatus = escCloudJobs.reduce((acc, j) => {
      acc[j.status] = (acc[j.status] || 0) + 1;
      return acc;
    }, {});

    // =========================================================================
    // PART B: NotificationRetryWorker Live Telegram Burst (12 controlled jobs)
    // =========================================================================
    const tgTotal = TG_FIRE_COUNT + TG_TEXT_COUNT;
    const tgEventIds = [];
    const tgNotifIds = [];
    const tgBurstStartMs = Date.now();

    for (let i = 0; i < tgTotal; i += 1) {
      const isFireMediaWait = i < TG_FIRE_COUNT;
      const eventType = isFireMediaWait ? 'FIRE_SMOKE_DETECTED' : 'WELLNESS_TIMEOUT';
      const priority = isFireMediaWait ? 'P0' : 'P2';
      const now = new Date();
      const {
        rows: [ev],
      } = await client.query(
        `INSERT INTO events (
           camera_id, event_type, status, priority, source, track_id,
           confidence, ai_label, detected_at, notified_at
         ) VALUES ($1, $2::event_type, 'NOTIFIED', $3::priority_level, 'FRIGATE', $4, 0.91, $5, $6, $6)
         RETURNING id`,
        [
          CAMERA_ID,
          eventType,
          priority,
          `${RUN_TAG}-tg-${String(i + 1).padStart(2, '0')}`,
          isFireMediaWait ? 'fire_perf_test' : 'wellness_perf_test',
          now,
        ],
      );
      tgEventIds.push(ev.id);
      createdEventIds.push(ev.id);

      const {
        rows: [notif],
      } = await client.query(
        `INSERT INTO notifications (
           event_id, recipient_user_id, channel, status, escalation_level,
           attempt_count, max_attempts, delivery_driver, payload
         ) VALUES ($1, $2, 'TELEGRAM', 'PENDING', 0, 0, 4, 'local', $3::jsonb)
         RETURNING id`,
        [
          ev.id,
          RECIPIENT_USER_ID,
          JSON.stringify({
            perfTest: 'PERF-NOTIFY-001',
            seq: i + 1,
            mode: isFireMediaWait ? 'fire_media_wait' : 'text_only',
          }),
        ],
      );
      tgNotifIds.push(notif.id);
    }

    const tgPollDeadline = Date.now() + 95000;
    let tgRows = [];
    while (Date.now() < tgPollDeadline) {
      await sleep(500);
      const { rows } = await client.query(
        `SELECT n.id, n.event_id, e.event_type, n.status, n.attempt_count, n.error_code,
                n.telegram_message_kind, n.created_at, n.sent_at, n.failed_at,
                EXTRACT(EPOCH FROM (COALESCE(n.sent_at, n.failed_at) - n.created_at)) * 1000.0 AS queue_to_final_ms
         FROM notifications n
         JOIN events e ON e.id = n.event_id
         WHERE n.id = ANY($1::uuid[])
         ORDER BY n.created_at ASC, n.id ASC`,
        [tgNotifIds],
      );
      tgRows = rows;
      const terminal = rows.filter(
        (r) =>
          r.status === 'SENT' ||
          r.status === 'CONFIRMED' ||
          r.status === 'SKIPPED' ||
          (r.status === 'FAILED' && r.attempt_count >= 4),
      ).length;
      if (terminal === tgTotal) break;
    }

    const tgBurstEndMs = Date.now();
    const sentRows = tgRows.filter((r) => r.status === 'SENT' || r.status === 'CONFIRMED');
    const failedRows = tgRows.filter((r) => r.status === 'FAILED');
    const pendingRows = tgRows.filter((r) => r.status === 'PENDING');
    const fireTgLat = sentRows
      .filter((r) => r.event_type === 'FIRE_SMOKE_DETECTED')
      .map((r) => Number(r.queue_to_final_ms));
    const textTgLat = sentRows
      .filter((r) => r.event_type === 'WELLNESS_TIMEOUT')
      .map((r) => Number(r.queue_to_final_ms));
    const allTgSentLat = sentRows.map((r) => Number(r.queue_to_final_ms));
    const lastSentAtMs = sentRows.length
      ? Math.max(...sentRows.map((r) => new Date(r.sent_at).getTime()))
      : tgBurstEndMs;
    const drainDurationSec = Number(((lastSentAtMs - tgBurstStartMs) / 1000).toFixed(2));
    const errorCodeCounts = tgRows.reduce((acc, r) => {
      if (r.error_code) acc[r.error_code] = (acc[r.error_code] || 0) + 1;
      return acc;
    }, {});

    const summary = {
      caseId: 'PERF-NOTIFY-001',
      runTag: RUN_TAG,
      environment: 'AWS Staging VPC (argusai-staging t3.small)',
      startedAt,
      finishedAt: new Date().toISOString(),
      baselineNotifications: beforeNotif,
      partA_escalationBurst: {
        injectedCount: ESC_COUNT,
        escalatedCount: escDoneRows.length,
        workerConfig: { pollIntervalMs: 5000, batchSize: 10 },
        totalDrainAfterDeadlineMs: escDrainMs,
        latenessAllMs: summarize(escLatenessAll),
        latenessBatch1_1to10Ms: summarize(batch1),
        latenessBatch2_11to20Ms: summarize(batch2),
        latenessBatch3_21to25Ms: summarize(batch3),
        cloudJobsCreated: escCloudJobs.length,
        cloudJobsSentToSqs: escCloudJobs.filter((j) => j.status === 'SENT').length,
        cloudJobsByStatus,
        thresholdLatenessMs: 1000,
        passedLatenessThreshold: (percentile(escLatenessAll, 95) ?? 999999) <= 1000,
      },
      partB_telegramLiveBurst: {
        injectedCount: tgTotal,
        fireMediaWaitCount: TG_FIRE_COUNT,
        textOnlyCount: TG_TEXT_COUNT,
        workerConfig: {
          pollMs: 3000,
          batchSize: 20,
          mediaWaitMs: 1000,
          timeoutMs: 5000,
          serialLoop: true,
        },
        sentCount: sentRows.length,
        failedCount: failedRows.length,
        stillPendingCount: pendingRows.length,
        drainDurationSec,
        throughputMsgPerSec:
          drainDurationSec > 0 ? Number((sentRows.length / drainDurationSec).toFixed(2)) : 0,
        queueToSentAllMs: summarize(allTgSentLat),
        queueToSentFireMediaWaitMs: summarize(fireTgLat),
        queueToSentTextAfterFireMs: summarize(textTgLat),
        errorCodeCounts,
        perMessageTimeline: tgRows.map((r, idx) => ({
          seq: idx + 1,
          eventType: r.event_type,
          status: r.status,
          attempts: r.attempt_count,
          kind: r.telegram_message_kind,
          errorCode: r.error_code,
          queueToFinalMs:
            r.queue_to_final_ms !== null ? Number(Number(r.queue_to_final_ms).toFixed(1)) : null,
        })),
      },
    };

    console.log('NOTIFY_BURST_JSON_START');
    console.log(JSON.stringify(summary, null, 2));
    console.log('NOTIFY_BURST_JSON_END');
  } finally {
    if (createdEventIds.length > 0) {
      await client.query(`DELETE FROM cloud_jobs WHERE event_id = ANY($1::uuid[])`, [
        createdEventIds,
      ]);
      await client
        .query(`DELETE FROM outbox_events WHERE aggregate_id = ANY($1::uuid[])`, [createdEventIds])
        .catch(() => null);
      const del = await client.query(`DELETE FROM events WHERE id = ANY($1::uuid[])`, [
        createdEventIds,
      ]);
      console.error(`CLEANED_SYNTHETIC_EVENTS=${del.rowCount}`);
    }
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
