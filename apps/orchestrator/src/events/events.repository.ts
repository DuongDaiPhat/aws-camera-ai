import { ConflictException, Inject, Injectable, Logger } from '@nestjs/common';
import { Pool } from 'pg';
import { PG_POOL } from '../database/database.module';
import { eventVisibilityPredicate } from '../auth/resource-access.guard';
import type { components } from '@cam/contracts';
import { EventType, EventStatus, PriorityLevel, PersonStatus } from '@cam/contracts';

export interface ListEventsFilters {
  page: number;
  pageSize: number;
  eventType?: EventType[];
  status?: EventStatus[];
  priority?: PriorityLevel[];
  cameraId?: string;
  zoneId?: string;
  from?: string;
  to?: string;
  isFalseAlarm?: boolean;
  urgentFirst?: boolean;
  notificationState?: 'pending' | 'done' | 'logged';
  actorId?: string;
}

/** Cac trang thai con cho nguoi dung xu ly (FR-DSH-01). */
export const PENDING_EVENT_STATUSES: EventStatus[] = ['DETECTED', 'NOTIFIED', 'ESCALATED'];

/** Cac trang thai da khep lai. */
export const CLOSED_EVENT_STATUSES: EventStatus[] = ['RESOLVED', 'CLOSED'];

/** Cac loai su kien sinh ra tu viec nhin thay nguoi (US-03). */
export const PERSON_EVENT_TYPES: EventType[] = [
  'PERSON_DETECTED',
  'UNKNOWN_PERSON',
  'RESTRICTED_ZONE',
];

// Notification retention is a presentation rule. It does not change the incident lifecycle.
const NOTIFICATION_STATE_SQL = `
  CASE
    WHEN e.status = 'LOGGED_ONLY' THEN 'logged'
    WHEN e.status IN ('RESOLVED', 'CLOSED') OR e.is_false_alarm IS TRUE
      OR e.detected_at <= statement_timestamp() - CASE e.priority
        WHEN 'P0' THEN INTERVAL '3 hours' ELSE INTERVAL '8 hours' END
      THEN 'done'
    ELSE 'pending'
  END
`;

export interface EventDetailRecord extends EventListItemRecord {
  source: string;
  track_id: string | null;
  ai_label: string | null;
  ai_model_version: string | null;
  ai_processed_at: Date | null;
  ai_results: unknown[];
  aggregate_version: number;
  retain: boolean;
  correlation_id: string;
  notified_at: Date | null;
  escalated_at: Date | null;
  resolved_at: Date | null;
  closed_at: Date | null;
  version: number;
  rule_snapshot: Record<string, unknown> | null;
  triggering_results: unknown[];
}

export interface EventStatusHistoryRecord {
  from_status: EventStatus | null;
  to_status: EventStatus;
  reason: string | null;
  actor_type: string;
  actor_name: string | null;
  channel: string | null;
  created_at: Date;
}

export interface EventStatsAggregateRecord {
  total_events: number;
  person_detected_count: number;
  pending_count: number;
  resolved_count: number;
  false_alarm_count: number;
  latest_event_at: Date | null;
}

export interface EventTypeCountRecord {
  event_type: EventType;
  count: number;
}

export interface EventPriorityCountRecord {
  priority: PriorityLevel;
  count: number;
}

export interface CameraAvailabilityRecord {
  online_count: number;
  total_count: number;
}

export interface LatestPendingEventRecord {
  id: string;
  event_type: EventType;
  priority: PriorityLevel;
  camera_name: string | null;
  zone_name: string | null;
  detected_at: Date;
}

export interface EventStatsRecords {
  aggregate: EventStatsAggregateRecord;
  byType: EventTypeCountRecord[];
  byPriority: EventPriorityCountRecord[];
  cameras: CameraAvailabilityRecord;
  latestPendingEvent: LatestPendingEventRecord | null;
}

export interface EventListItemRecord {
  id: string;
  event_type: EventType;
  status: EventStatus;
  priority: PriorityLevel;
  confidence: number | null;
  person_status: PersonStatus | null;
  is_false_alarm: boolean;
  detected_at: Date;
  escalation_deadline_at?: Date | null;
  camera_id: string | null;
  camera_name: string | null;
  camera_owner_user_id?: string | null;
  zone_id: string | null;
  zone_name: string | null;
  matched_person_name: string | null;
  thumbnail_object_key: string | null;
  wellness_owner_user_id?: string | null;
  wellness_resident_user_id?: string | null;
  wellness_resident_name?: string | null;
  wellness_check_id?: string | null;
}

/** Cot dung chung cho moi truy van tra ve EventSummary (US-06). */
const EVENT_SUMMARY_PROJECTION = `
    e.id,
    e.event_type,
    e.status,
    e.priority,
    e.confidence,
    e.person_status,
    e.is_false_alarm,
    e.detected_at,
    e.escalation_deadline_at,
    c.id AS camera_id,
    c.name AS camera_name,
    cd.owner_user_id AS camera_owner_user_id,
    e.zone_id,
    COALESCE(e.zone_name, z.name) AS zone_name,
    kf.person_name AS matched_person_name,
    e.wellness_owner_user_id, e.wellness_resident_user_id,
    wu.full_name AS wellness_resident_name, wr.id AS wellness_check_id,
    em.object_key AS thumbnail_object_key
`;

/**
 * Nguon du lieu dung chung cho EventSummary.
 * LATERAL uu tien THUMBNAIL truoc SNAPSHOT de the su kien tai anh nhe hon.
 */
const EVENT_SUMMARY_SOURCE = `
  FROM events e
  LEFT JOIN wellness_check_runs wr ON wr.event_id=e.id
  LEFT JOIN users wu ON wu.id=e.wellness_resident_user_id
  LEFT JOIN cameras c ON c.id = e.camera_id
  LEFT JOIN devices cd ON cd.id = c.device_id
  LEFT JOIN zones z ON z.id = e.zone_id
  LEFT JOIN known_faces kf ON kf.id = e.matched_known_face_id
  LEFT JOIN LATERAL (
    SELECT object_key
    FROM event_media
    WHERE event_id = e.id AND media_type IN ('THUMBNAIL', 'SNAPSHOT')
    ORDER BY CASE WHEN media_type = 'THUMBNAIL' THEN 1 ELSE 2 END
    LIMIT 1
  ) em ON true
`;

const CREATE_EVENT_QUERY = `
  INSERT INTO events (
    camera_id,
    zone_id,
    zone_name,
    event_type,
    status,
    priority,
    source,
    track_id,
    dedup_key,
    confidence,
    detection_confidence,
    ai_results,
    correlation_id,
    detected_at
  ) VALUES (
    $1, $2, $3, $4, $5, $6, $7, $8, $9, NULL, $10, $11,
    COALESCE($12, gen_random_uuid()), $13
  )
  ON CONFLICT (dedup_key) WHERE dedup_key IS NOT NULL DO NOTHING
  RETURNING id,
            camera_id,
            zone_id,
            zone_name,
            event_type,
            status,
            priority,
            source,
            track_id,
            dedup_key,
            confidence,
            detection_confidence,
            ai_results,
            correlation_id,
            detected_at,
            created_at,
            updated_at;
`;

export interface CameraRecord {
  id: string;
  name: string;
  slug: string;
  timezone?: string;
  zone_config_applied?: boolean;
  zone_config_version?: number;
  rtsp_url?: string;
  owner_user_id?: string;
  detect_width?: number;
  detect_height?: number;
  ai_m1_face_enabled?: boolean;
  ai_m4_zone_enabled?: boolean;
}

export interface ZoneRecord {
  id: string;
  camera_id: string;
  name: string;
  slug: string;
  zone_type?: 'RESTRICTED' | 'REST_AREA' | 'NORMAL';
  min_dwell_seconds?: number;
  active_from?: string | null;
  active_to?: string | null;
}

export interface CreateEventInput {
  cameraId: string | null;
  zoneId: string | null;
  zoneName?: string | null;
  eventType: EventType;
  status?: EventStatus;
  priority?: PriorityLevel;
  source?: string;
  trackId: string;
  dedupKey: string;
  detectionConfidence: number;
  aiResults?: unknown[];
  correlationId?: string;
  detectedAt: Date;
}

export interface EventRecord {
  id: string;
  camera_id: string | null;
  zone_id: string | null;
  zone_name?: string | null;
  event_type: EventType;
  status: EventStatus;
  priority: PriorityLevel;
  source: string;
  track_id: string | null;
  dedup_key: string | null;
  confidence: number | null;
  detection_confidence?: number | null;
  ai_results: unknown[];
  correlation_id: string;
  detected_at: Date;
  created_at: Date;
  updated_at: Date;
}

export interface UpdateEventInput {
  eventId: string;
  cameraId: string | null;
  zoneId: string | null;
  zoneName?: string | null;
  eventType: EventType;
  priority: PriorityLevel;
  detectionConfidence: number;
}

@Injectable()
export class EventsRepository {
  private readonly logger = new Logger(EventsRepository.name);

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async canReceiveEvent(userId: string, recipients: string[], eventId?: string): Promise<boolean> {
    if (eventId) return this.canViewEvent(userId, eventId);
    const { rowCount } = await this.pool.query(
      `SELECT 1 FROM users actor WHERE id = $1 AND is_active
       AND ((email = 'admin@camerai.local' AND role = 'ADMIN') OR EXISTS (
         SELECT 1 FROM unnest($2::uuid[]) AS recipient(id)
         WHERE shares_camera_household(actor.id, recipient.id)
       ))`,
      [userId, recipients],
    );
    return rowCount === 1;
  }

  async canViewEvent(userId: string, eventId: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `SELECT 1 FROM events e WHERE e.id = $2 AND ${eventVisibilityPredicate('$1')}`,
      [userId, eventId],
    );
    return rowCount === 1;
  }

  /**
   * Tra cứu camera theo slug (do Frigate gửi `after.camera` dạng slug).
   */
  async findCameraBySlug(slug: string): Promise<CameraRecord | null> {
    const query = `
        SELECT c.id, c.name, c.slug, c.timezone, d.owner_user_id,
               COALESCE(f.detect_width, c.detect_width) AS detect_width,
               COALESCE(f.detect_height, c.detect_height) AS detect_height,
             COALESCE(f.sync_status = 'SYNCED' AND f.applied_version = f.config_version, false)
               AS zone_config_applied,
             f.applied_version AS zone_config_version,
             COALESCE(ai.m1_face_enabled, true) AS ai_m1_face_enabled,
             COALESCE(ai.m4_zone_enabled, true) AS ai_m4_zone_enabled
      FROM cameras c
      JOIN devices d ON c.device_id = d.id
      LEFT JOIN users owner_u ON owner_u.id = d.owner_user_id
      LEFT JOIN household_ai_module_settings ai
        ON ai.owner_user_id = COALESCE(owner_u.household_owner_id, owner_u.id)
      LEFT JOIN camera_frigate_settings f ON f.camera_id = c.id
      WHERE c.slug = $1 AND c.is_enabled = true
      LIMIT 1;
    `;
    const res = await this.pool.query<CameraRecord>(query, [slug]);
    return res.rows[0] ?? null;
  }

  /**
   * Tra cứu zone theo camera_id và slug của zone.
   */
  async findEligibleZones(cameraId: string, zoneSlugs: string[]): Promise<ZoneRecord[]> {
    if (zoneSlugs.length === 0) return [];
    const query = `
      SELECT id, camera_id, name, slug, zone_type, min_dwell_seconds,
             active_from::text, active_to::text
      FROM zones
      WHERE camera_id = $1 AND slug = ANY($2) AND is_enabled = true
        AND zone_type = 'RESTRICTED'
      ORDER BY id ASC
      LIMIT 500;
    `;
    const res = await this.pool.query<ZoneRecord>(query, [cameraId, zoneSlugs]);
    return res.rows;
  }

  /** @deprecated Dung findEligibleZones de danh gia day du tat ca zone hien tai. */
  async findZoneByCameraAndSlug(cameraId: string, zoneSlug: string): Promise<ZoneRecord | null> {
    const result = await this.pool.query<ZoneRecord>(
      `SELECT id, camera_id, name, slug, zone_type, min_dwell_seconds,
              active_from::text, active_to::text
       FROM zones
       WHERE camera_id = $1 AND slug = $2 AND is_enabled = true
       LIMIT 1`,
      [cameraId, zoneSlug],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Chèn sự kiện vào bảng `events`.
   * Khử trùng lặp bằng `ON CONFLICT (dedup_key) DO NOTHING`.
   * Trả về EventRecord nếu tạo mới thành công, null nếu bị trùng lặp (deduplicated).
   */
  async createEvent(input: CreateEventInput): Promise<EventRecord | null> {
    const values = [
      input.cameraId,
      input.zoneId,
      input.zoneName ?? null,
      input.eventType,
      input.status ?? 'DETECTED',
      input.priority ?? 'P3',
      input.source ?? 'FRIGATE',
      input.trackId,
      input.dedupKey,
      input.detectionConfidence,
      JSON.stringify(input.aiResults ?? []),
      input.correlationId ?? null,
      input.detectedAt,
    ];

    try {
      const res = await this.pool.query<EventRecord>(CREATE_EVENT_QUERY, values);
      if (res.rows.length === 0) {
        // Bị trùng lặp theo dedup_key
        return null;
      }
      return res.rows[0];
    } catch (error) {
      this.logger.error(
        `Lỗi khi ghi event vào PostgreSQL (dedupKey: ${input.dedupKey}, trackId: ${input.trackId})`,
        error,
      );
      throw error;
    }
  }

  /**
   * Tra cứu event Frigate theo dedup_key ổn định của track.
   */
  async findEventByDedupKey(dedupKey: string): Promise<EventRecord | null> {
    const query = `
      SELECT id,
             camera_id,
             zone_id,
             zone_name,
             event_type,
             status,
             priority,
             source,
             track_id,
             dedup_key,
             confidence,
             detection_confidence,
             ai_results,
             correlation_id,
             detected_at,
             created_at,
             updated_at
      FROM events
      WHERE dedup_key = $1
      LIMIT 1;
    `;

    const result = await this.pool.query<EventRecord>(query, [dedupKey]);
    return result.rows[0] ?? null;
  }

  /**
   * Đồng bộ dữ liệu mới nhất của một track vào event đã tồn tại.
   */
  async updateEvent(input: UpdateEventInput): Promise<EventRecord | null> {
    const query = `
      UPDATE events
      SET camera_id = COALESCE(camera_id, $2),
          zone_id = CASE
            WHEN event_type <> 'RESTRICTED_ZONE' AND $3::uuid IS NOT NULL THEN $3::uuid
            ELSE zone_id
          END,
          zone_name = CASE
            WHEN event_type <> 'RESTRICTED_ZONE' AND $3::uuid IS NOT NULL THEN $4
            ELSE zone_name
          END,
          event_type = CASE
            WHEN event_type = 'RESTRICTED_ZONE' THEN event_type
            WHEN $5::event_type = 'RESTRICTED_ZONE' AND priority IN ('P2', 'P3')
              THEN 'RESTRICTED_ZONE'::event_type
            WHEN ai_processed_at IS NOT NULL THEN event_type
            ELSE $5::event_type
          END,
          priority = CASE
            WHEN event_type = 'RESTRICTED_ZONE' THEN priority
            WHEN $5::event_type = 'RESTRICTED_ZONE' AND priority IN ('P2', 'P3')
              THEN 'P1'::priority_level
            WHEN ai_processed_at IS NOT NULL THEN priority
            ELSE $6::priority_level
          END,
          ai_label = CASE
            WHEN $5::event_type = 'RESTRICTED_ZONE' AND priority IN ('P2', 'P3')
              THEN NULL
            ELSE ai_label
          END,
          confidence = CASE
            WHEN $5::event_type = 'RESTRICTED_ZONE' AND priority IN ('P2', 'P3')
              THEN NULL
            ELSE confidence
          END,
          ai_model_version = CASE
            WHEN $5::event_type = 'RESTRICTED_ZONE' AND priority IN ('P2', 'P3')
              THEN NULL
            ELSE ai_model_version
          END,
          ai_processed_at = CASE
            WHEN $5::event_type = 'RESTRICTED_ZONE' AND priority IN ('P2', 'P3')
              THEN NULL
            ELSE ai_processed_at
          END,
          detection_confidence = CASE
            WHEN detection_confidence IS NULL THEN $7
            ELSE GREATEST(detection_confidence, $7)
          END
      WHERE id = $1
      RETURNING id,
                camera_id,
                zone_id,
                zone_name,
                event_type,
                status,
                priority,
                source,
                track_id,
                dedup_key,
                confidence,
                detection_confidence,
                ai_results,
                correlation_id,
                detected_at,
                created_at,
                updated_at;
    `;

    const values = [
      input.eventId,
      input.cameraId,
      input.zoneId,
      input.zoneName ?? null,
      input.eventType,
      input.priority,
      input.detectionConfidence,
    ];
    const result = await this.pool.query<EventRecord>(query, values);
    return result.rows[0] ?? null;
  }

  /**
   * Truy vấn danh sách sự kiện có lọc và phân trang (US-06, US-21).
   */
  async listEvents(
    filters: ListEventsFilters,
  ): Promise<{ events: EventListItemRecord[]; total: number }> {
    const { whereClause, params, nextIdx } = buildEventFilterConditions(filters);
    const countQuery = `SELECT COUNT(*)::int AS total FROM events e ${whereClause};`;
    const countRes = await this.pool.query<{ total: number }>(countQuery, params);
    const total = countRes.rows[0]?.total ?? 0;

    const offset = (filters.page - 1) * filters.pageSize;
    const dataParams = [...params, filters.pageSize, offset];
    const urgentOrder = filters.urgentFirst
      ? `CASE
           WHEN e.status <> 'AI_FAILED' AND e.detected_at <= statement_timestamp()
             AND (${NOTIFICATION_STATE_SQL}) = 'pending'
             THEN CASE e.priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END
           ELSE 3
         END, `
      : '';
    const dataQuery = `
      SELECT ${EVENT_SUMMARY_PROJECTION}
      ${EVENT_SUMMARY_SOURCE}
      ${whereClause}
      ORDER BY ${urgentOrder}e.detected_at DESC, e.id DESC
      LIMIT $${nextIdx} OFFSET $${nextIdx + 1};
    `;

    const dataRes = await this.pool.query<EventListItemRecord>(dataQuery, dataParams);
    return { events: dataRes.rows, total };
  }

  /**
   * Tra cứu 1 sự kiện kèm camera, zone, và thumbnail để gửi SSE.
   */
  async findEventSummaryById(id: string): Promise<EventListItemRecord | null> {
    const query = `
      SELECT ${EVENT_SUMMARY_PROJECTION}
      ${EVENT_SUMMARY_SOURCE}
      WHERE e.id = $1
      LIMIT 1;
    `;
    const res = await this.pool.query<EventListItemRecord>(query, [id]);
    return res.rows[0] ?? null;
  }

  /**
   * Tra cuu day du mot su kien de dung cho man hinh chi tiet (US-21).
   */
  async listEventNotifications(
    eventId: string,
    actorId: string | null,
  ): Promise<{ data: components['schemas']['Notification'][] } | null> {
    const { rows } = await this.pool.query<{ data: components['schemas']['Notification'][] }>(
      `SELECT COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
           'id', n.id, 'channel', n.channel, 'status', n.status,
           'escalationLevel', n.escalation_level, 'attemptCount', n.attempt_count,
           'recipientName', COALESCE(ec.name, CASE WHEN n.channel='CONNECT_CALL'
             AND n.payload->>'recipientRegistrationId' IS NOT NULL THEN recipient.full_name END),
           'callOutcome', voice.outcome,
           'errorCode', COALESCE(n.error_code, CASE
             WHEN n.status = 'PENDING' AND n.delivery_driver = 'sqs' AND j.status = 'FAILED'
             THEN 'UNCERTAIN' END), 'sentAt', n.sent_at, 'confirmedAt', n.confirmed_at,
           'createdAt', n.created_at
         ) ORDER BY n.created_at DESC, n.id)
         FROM notifications n
         LEFT JOIN cloud_jobs j ON j.id = n.id AND j.kind = 'notification.job'
         LEFT JOIN evoice_call_results voice ON voice.notification_id=n.id
         LEFT JOIN emergency_contacts ec ON ec.id=n.emergency_contact_id
         LEFT JOIN users recipient ON recipient.id=n.recipient_user_id
         WHERE n.event_id = e.id
       ), '[]'::jsonb) AS data
       FROM events e
       WHERE e.id = $1 AND ($2::uuid IS NULL OR ${eventVisibilityPredicate('$2')})`,
      [eventId, actorId],
    );
    return rows[0] ?? null;
  }

  async findEventDetailById(id: string): Promise<EventDetailRecord | null> {
    const query = `
      SELECT ${EVENT_SUMMARY_PROJECTION},
             e.source,
             e.track_id,
             e.ai_label,
             e.ai_model_version,
             e.ai_processed_at,
             e.ai_results,
             e.aggregate_version,
             e.retain,
             e.correlation_id,
             e.notified_at,
             e.escalated_at,
             e.resolved_at,
             e.closed_at,
             e.version,
             e.rule_snapshot,
             e.triggering_results
      ${EVENT_SUMMARY_SOURCE}
      WHERE e.id = $1
      LIMIT 1;
    `;
    const res = await this.pool.query<EventDetailRecord>(query, [id]);
    return res.rows[0] ?? null;
  }

  /**
   * Lich su chuyen trang thai cua mot su kien (FR-EVT-05).
   */
  async listStatusHistoryByEventId(
    eventId: string,
    limit: number,
  ): Promise<EventStatusHistoryRecord[]> {
    const query = `
      SELECT h.from_status,
             h.to_status,
             h.reason,
             h.actor_type,
             COALESCE(u.full_name, CASE WHEN h.actor_type='EMERGENCY_CONTACT'
               THEN h.metadata->>'emergencyContactName' END) AS actor_name,
             h.channel,
             h.created_at
      FROM event_status_history h
      LEFT JOIN users u ON u.id = h.actor_user_id
      WHERE h.event_id = $1
      ORDER BY h.created_at ASC
      LIMIT $2;
    `;
    const res = await this.pool.query<EventStatusHistoryRecord>(query, [eventId, limit]);
    return res.rows;
  }

  /**
   * Dem so lieu tong hop cho dashboard trong cua so `since` -> hien tai (FR-DSH-01).
   * Cac truy van doc lap nen chay song song de dashboard tai nhanh.
   */
  async getEventStats(
    since: Date,
    groupLimit: number,
    actorId?: string,
  ): Promise<EventStatsRecords> {
    const [aggregate, byType, byPriority, cameras, latestPendingEvent] = await Promise.all([
      this.aggregateEventStats(since, actorId),
      this.countEventsByType(since, groupLimit, actorId),
      this.countEventsByPriority(since, groupLimit, actorId),
      this.countCameraAvailability(actorId),
      this.findLatestPendingEvent(since, actorId),
    ]);

    return { aggregate, byType, byPriority, cameras, latestPendingEvent };
  }

  private async aggregateEventStats(
    since: Date,
    actor?: string,
  ): Promise<EventStatsAggregateRecord> {
    const query = `
      SELECT COUNT(*)::int AS total_events,
             COUNT(*) FILTER (WHERE event_type = ANY($2))::int AS person_detected_count,
             COUNT(*) FILTER (WHERE status = ANY($3))::int AS pending_count,
             COUNT(*) FILTER (WHERE status = ANY($4))::int AS resolved_count,
             COUNT(*) FILTER (WHERE is_false_alarm)::int AS false_alarm_count,
             MAX(detected_at) AS latest_event_at
      FROM events e
      WHERE e.detected_at >= $1 ${actor ? `AND ${eventVisibilityPredicate('$5')}` : ''};
    `;
    const res = await this.pool.query<EventStatsAggregateRecord>(query, [
      since,
      PERSON_EVENT_TYPES,
      PENDING_EVENT_STATUSES,
      CLOSED_EVENT_STATUSES,
      ...(actor ? [actor] : []),
    ]);

    return (
      res.rows[0] ?? {
        total_events: 0,
        person_detected_count: 0,
        pending_count: 0,
        resolved_count: 0,
        false_alarm_count: 0,
        latest_event_at: null,
      }
    );
  }

  private async countEventsByType(
    since: Date,
    limit: number,
    actor?: string,
  ): Promise<EventTypeCountRecord[]> {
    const query = `
      SELECT event_type, COUNT(*)::int AS count
      FROM events e
      WHERE e.detected_at >= $1 ${actor ? `AND ${eventVisibilityPredicate('$3')}` : ''}
      GROUP BY event_type
      ORDER BY count DESC
      LIMIT $2;
    `;
    const res = await this.pool.query<EventTypeCountRecord>(query, [
      since,
      limit,
      ...(actor ? [actor] : []),
    ]);
    return res.rows;
  }

  private async countEventsByPriority(
    since: Date,
    limit: number,
    actor?: string,
  ): Promise<EventPriorityCountRecord[]> {
    const query = `
      SELECT priority, COUNT(*)::int AS count
      FROM events e
      WHERE e.detected_at >= $1 ${actor ? `AND ${eventVisibilityPredicate('$3')}` : ''}
      GROUP BY priority
      ORDER BY priority ASC
      LIMIT $2;
    `;
    const res = await this.pool.query<EventPriorityCountRecord>(query, [
      since,
      limit,
      ...(actor ? [actor] : []),
    ]);
    return res.rows;
  }

  private async countCameraAvailability(actor?: string): Promise<CameraAvailabilityRecord> {
    const query = `
      SELECT COUNT(*)::int AS total_count,
             COUNT(*) FILTER (
               WHERE c.is_enabled AND COALESCE(s.status::text, d.status::text) = 'ONLINE'
             )::int AS online_count
      FROM cameras c
      JOIN devices d ON d.id = c.device_id
      LEFT JOIN camera_sources s ON s.camera_id = c.id
      ${actor ? 'WHERE can_access_camera($1, c.id)' : ''};
    `;
    const res = await this.pool.query<CameraAvailabilityRecord>(query, actor ? [actor] : []);
    return res.rows[0] ?? { online_count: 0, total_count: 0 };
  }

  private async findLatestPendingEvent(
    since: Date,
    actor?: string,
  ): Promise<LatestPendingEventRecord | null> {
    const query = `
      SELECT e.id,
             e.event_type,
             e.priority,
             c.name AS camera_name,
             COALESCE(e.zone_name, z.name) AS zone_name,
             e.detected_at
      FROM events e
      LEFT JOIN cameras c ON c.id = e.camera_id
      LEFT JOIN zones z ON z.id = e.zone_id
      WHERE e.detected_at >= $1 AND e.status = ANY($2) ${actor ? `AND ${eventVisibilityPredicate('$3')}` : ''}
      ORDER BY e.priority ASC, e.detected_at DESC
      LIMIT 1;
    `;
    const res = await this.pool.query<LatestPendingEventRecord>(query, [
      since,
      PENDING_EVENT_STATUSES,
      ...(actor ? [actor] : []),
    ]);
    return res.rows[0] ?? null;
  }

  async getSyncedFaceCollectionVersion(ownerUserId: string): Promise<number> {
    const res = await this.pool.query<{ synced_version: number }>(
      'SELECT synced_version FROM face_collection_sync WHERE owner_user_id = $1 LIMIT 1',
      [ownerUserId],
    );
    return res.rows[0]?.synced_version ?? 1;
  }

  /**
   * Tạo sự kiện cầu cứu khẩn cấp (SOS) do thành viên trong hộ bấm nút Yêu cầu trợ giúp,
   * chuyển thẳng sang trạng thái ESCALATED và tạo thông báo Telegram tới Caregiver/Admin cùng hộ.
   */
  async createSosEvent(actorUserId: string, note?: string): Promise<string> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const userRes = await client.query<{
        id: string;
        full_name: string;
        household_owner_id: string;
      }>(
        `SELECT id, full_name, COALESCE(household_owner_id, id) AS household_owner_id
         FROM users
         WHERE id = $1 AND is_active = TRUE
         LIMIT 1`,
        [actorUserId],
      );
      const actor = userRes.rows[0];
      if (!actor) {
        throw new Error(`Active user not found for SOS event: ${actorUserId}`);
      }

      const now = new Date();
      const trimmedNote = note?.trim() || null;
      const eventRes = await client.query<{ id: string }>(
        `INSERT INTO events (
           event_type, status, priority, source, detected_at, notified_at, escalated_at,
           wellness_owner_user_id, wellness_resident_user_id, rule_snapshot, aggregate_version
         )
         VALUES (
           'WELLNESS_TIMEOUT', 'ESCALATED', 'P1', 'MANUAL', $1, $1, $1,
           $2, $3, $4::jsonb, 1
         )
         RETURNING id`,
        [
          now,
          actor.household_owner_id,
          actor.id,
          JSON.stringify({
            priority: 'P1',
            source: 'MANUAL_SOS',
            requesterUserId: actor.id,
            requesterName: actor.full_name,
            note: trimmedNote,
          }),
        ],
      );
      const eventId = eventRes.rows[0].id;

      await client.query(
        `INSERT INTO event_status_history (
           event_id, from_status, to_status, reason, actor_type, actor_user_id, channel, metadata
         )
         VALUES (
           $1, 'NOTIFIED', 'ESCALATED', 'VIEWER_SOS_HELP', 'USER', $2, 'DASHBOARD',
           jsonb_build_object('source', 'MANUAL_SOS', 'requesterName', $3::text, 'note', $4::text)
         )`,
        [eventId, actor.id, actor.full_name, trimmedNote],
      );

      await client.query(
        `INSERT INTO notifications (
           event_id, recipient_user_id, channel, status, escalation_level, payload
         )
         SELECT $1, u.id, 'TELEGRAM', 'PENDING', 1,
                jsonb_build_object(
                  'eventType', 'WELLNESS_TIMEOUT',
                  'priority', 'P1',
                  'source', 'MANUAL_SOS',
                  'requesterUserId', $2::text,
                  'requesterName', $3::text,
                  'note', $4::text
                )
         FROM users u
         WHERE u.is_active = TRUE
           AND u.role IN ('ADMIN', 'CAREGIVER')
           AND shares_camera_household($2::uuid, u.id)`,
        [eventId, actor.id, actor.full_name, trimmedNote],
      );

      await client.query('COMMIT');
      return eventId;
    } catch (error) {
      await client.query('ROLLBACK');
      if (
        typeof error === 'object' &&
        error !== null &&
        (error as { code?: string }).code === '23505'
      ) {
        throw new ConflictException(
          'Bạn đã có một yêu cầu trợ giúp khẩn cấp đang chờ xử lý trong hộ.',
        );
      }
      throw error;
    } finally {
      client.release();
    }
  }
}

export interface FilterConditionsResult {
  whereClause: string;
  params: unknown[];
  nextIdx: number;
}

interface FilterConditionHandler {
  check: (f: ListEventsFilters) => boolean;
  sql: (idx: number) => string;
  param: (f: ListEventsFilters) => unknown;
}

const FILTER_HANDLERS: FilterConditionHandler[] = [
  {
    check: (f) => f.notificationState !== undefined,
    sql: (i) => `(${NOTIFICATION_STATE_SQL}) = $${i}`,
    param: (f) => f.notificationState,
  },
  {
    check: (f) => Boolean(f.eventType?.length),
    sql: (i) => `e.event_type = ANY($${i})`,
    param: (f) => f.eventType,
  },
  {
    check: (f) => Boolean(f.status?.length),
    sql: (i) => `e.status = ANY($${i})`,
    param: (f) => f.status,
  },
  {
    check: (f) => Boolean(f.priority?.length),
    sql: (i) => `e.priority = ANY($${i})`,
    param: (f) => f.priority,
  },
  {
    check: (f) => Boolean(f.cameraId),
    sql: (i) => `e.camera_id = $${i}`,
    param: (f) => f.cameraId,
  },
  {
    check: (f) => Boolean(f.zoneId),
    sql: (i) => `e.zone_id = $${i}`,
    param: (f) => f.zoneId,
  },
  {
    check: (f) => Boolean(f.from),
    sql: (i) => `e.detected_at >= $${i}`,
    param: (f) => f.from,
  },
  {
    check: (f) => Boolean(f.to),
    sql: (i) => `e.detected_at <= $${i}`,
    param: (f) => f.to,
  },
  {
    check: (f) => f.isFalseAlarm !== undefined,
    sql: (i) => `e.is_false_alarm = $${i}`,
    param: (f) => f.isFalseAlarm,
  },
];

function buildEventFilterConditions(filters: ListEventsFilters): FilterConditionsResult {
  const conditions: string[] = [];
  const params: unknown[] = [];
  let idx = 1;

  for (const handler of FILTER_HANDLERS) {
    if (handler.check(filters)) {
      conditions.push(handler.sql(idx++));
      params.push(handler.param(filters));
    }
  }

  if (filters.actorId) {
    conditions.push(eventVisibilityPredicate(`$${idx}`));
    params.push(filters.actorId);
    idx++;
  }
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  return { whereClause, params, nextIdx: idx };
}
