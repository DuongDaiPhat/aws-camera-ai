import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { PoolClient } from 'pg';
import { DatabaseService } from '../database/database.service';
import {
  EvoiceResultsProvider,
  type EvoiceObservation,
  evoiceCallId,
} from './evoice-results.provider';

interface DueCall {
  notification_id: string;
  provider_id: string;
}

interface AcknowledgementTarget {
  event_id: string;
  event_status: string;
  emergency_contact_id: string | null;
  recipient_user_id: string | null;
  contact_name: string | null;
  eligible: boolean;
}

const MAX_LOOKUPS_PER_TICK = 3;

@Injectable()
export class EvoiceResultsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EvoiceResultsService.name);
  private readonly active: boolean;
  private readonly intervalSeconds: number;
  private readonly ttlSeconds: number;
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;

  constructor(
    config: ConfigService,
    private readonly db: DatabaseService,
    private readonly provider: EvoiceResultsProvider,
  ) {
    const selected =
      config.get<string>('APP_ENV') === 'staging' &&
      config.get<string>('NOTIFICATION_VOICE_PROVIDER') === 'evoice';
    if (selected && config.get<string>('SENDER_DRY_RUN') === 'false' && !provider.enabled) {
      throw new Error('eVoice real calls require credentials for result verification');
    }
    this.active = selected && provider.enabled;
    this.intervalSeconds = Number(config.get<string>('EVOICE_RESULT_POLL_SECONDS') || '10');
    this.ttlSeconds = Number(config.get<string>('EVOICE_RESULT_TTL_SECONDS') || '180');
    if (
      !Number.isSafeInteger(this.intervalSeconds) ||
      this.intervalSeconds < 1 ||
      !Number.isSafeInteger(this.ttlSeconds) ||
      this.ttlSeconds < this.intervalSeconds
    ) {
      throw new Error('Invalid eVoice result polling configuration');
    }
  }

  onModuleInit(): void {
    if (!this.active) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = this.verifyDue()
        .catch(() => this.logger.warn('eVoice status polling will retry'))
        .finally(() => {
          this.running = undefined;
        });
    }, this.intervalSeconds * 1000).unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.running;
  }

  // Callbacks are only hints. The actual result comes from an authenticated lookup.
  async callback(referenceId: string): Promise<void> {
    if (!evoiceCallId.test(referenceId)) return;
    await this.verifyDue(referenceId);
  }

  async verifyDue(referenceId?: string): Promise<void> {
    if (!this.active) return;
    const { rows } = await this.db.query<DueCall>(
      `WITH due AS (
         SELECT notification_id FROM evoice_call_results
         WHERE provider_id IS NOT NULL AND finished_at IS NULL AND accepted_at IS NOT NULL
           AND ($1::text IS NULL OR provider_id=$1)
           AND (checked_at IS NULL OR checked_at <= clock_timestamp()-$2*interval '1 second')
         ORDER BY checked_at NULLS FIRST,accepted_at
         LIMIT $3 FOR UPDATE SKIP LOCKED
       ) UPDATE evoice_call_results r SET checked_at=clock_timestamp()
       FROM due WHERE r.notification_id=due.notification_id
       RETURNING r.notification_id,r.provider_id`,
      [referenceId ?? null, this.intervalSeconds, MAX_LOOKUPS_PER_TICK],
    );
    await Promise.all(rows.map((call) => this.verify(call)));
  }

  private async verify(call: DueCall): Promise<void> {
    let observation: EvoiceObservation;
    try {
      observation = await this.provider.lookup(call.provider_id);
    } catch {
      this.logger.warn({ notificationId: call.notification_id }, 'eVoice lookup failed');
      // An unavailable provider may hide an acknowledgment. Stop polling only
      // at the configured deadline; do not close or start another call.
      await this.db.query(
        `UPDATE evoice_call_results SET finished_at=clock_timestamp(),
           outcome=CASE WHEN outcome='PENDING' THEN 'UNKNOWN' ELSE outcome END
         WHERE notification_id=$1 AND finished_at IS NULL
           AND accepted_at <= clock_timestamp()-$2*interval '1 second'`,
        [call.notification_id, this.ttlSeconds],
      );
      return;
    }
    await this.db.transaction((client) => this.record(client, call, observation));
  }

  private async record(
    client: PoolClient,
    call: DueCall,
    observation: EvoiceObservation,
  ): Promise<void> {
    // Match the locking order of dashboard close and notification claim.
    await client.query(
      'SELECT e.id FROM events e JOIN notifications n ON n.event_id=e.id WHERE n.id=$1 FOR UPDATE OF e',
      [call.notification_id],
    );
    const updated = await client.query(
      `UPDATE evoice_call_results SET outcome=$3,duration_seconds=$4,
         finished_at=CASE WHEN $3='ANSWERED_CONFIRMED' OR
           accepted_at <= clock_timestamp()-$5*interval '1 second' THEN clock_timestamp() ELSE NULL END
       WHERE notification_id=$1 AND provider_id=$2 AND finished_at IS NULL RETURNING notification_id`,
      [
        call.notification_id,
        call.provider_id,
        observation.outcome,
        observation.durationSeconds,
        this.ttlSeconds,
      ],
    );
    if (!updated.rowCount) return;
    if (observation.outcome === 'ANSWERED_CONFIRMED') await this.acknowledge(client, call);
  }

  private async acknowledge(client: PoolClient, call: DueCall): Promise<void> {
    const {
      rows: [target],
    } = await client.query<AcknowledgementTarget>(
      `SELECT e.id AS event_id,e.status AS event_status,n.emergency_contact_id,
         CASE WHEN n.emergency_contact_id IS NULL THEN n.recipient_user_id END AS recipient_user_id,
         c.name AS contact_name,
         COALESCE(a.owner_user_id=d.owner_user_id AND a.mode='REAL'
           AND n.provider_message_id=$2 AND n.status='SENT' AND (
             (c.owner_user_id=d.owner_user_id AND c.is_enabled AND c.is_verified
               AND a.recipient_ref='contact:' || c.id::text
               AND a.recipient_key=encode(digest(c.phone_e164,'sha256'),'hex')
               AND r.enabled AND r.verified_at <= clock_timestamp() AND r.destination=c.phone_e164)
             OR (n.emergency_contact_id IS NULL AND p.call_enabled
               AND p.otp_verified_at <= clock_timestamp() AND can_access_camera(p.user_id,e.camera_id)
               AND p.registration_id::text=n.payload->>'recipientRegistrationId'
               AND a.recipient_ref='user:' || p.user_id::text
               AND a.recipient_key=encode(digest(p.phone,'sha256'),'hex'))
           ),false) AS eligible
       FROM notifications n JOIN events e ON e.id=n.event_id
       JOIN cameras cam ON cam.id=e.camera_id JOIN devices d ON d.id=cam.device_id
       JOIN cloud_notification_attempts a ON a.notification_id=n.id
       LEFT JOIN emergency_contacts c ON c.id=n.emergency_contact_id
       LEFT JOIN cloud_notification_routes r ON r.owner_user_id=c.owner_user_id
         AND r.recipient_ref='contact:' || c.id::text AND r.channel='CONNECT_CALL'
       LEFT JOIN user_phone_alert_settings p ON p.user_id=n.recipient_user_id
       WHERE n.id=$1 AND n.channel='CONNECT_CALL' FOR UPDATE OF n`,
      [call.notification_id, call.provider_id],
    );
    if (
      !target?.eligible ||
      target.event_status !== 'ESCALATED' ||
      !(target.emergency_contact_id || target.recipient_user_id)
    )
      return;
    const confirmation = await client.query(
      `INSERT INTO confirmations(event_id,notification_id,emergency_contact_id,user_id,channel,response,
         phase,is_authoritative,source_message_id)
       VALUES ($1,$2,$3,$5,'CONNECT_CALL','ACKNOWLEDGED','EMERGENCY',true,$4)
       ON CONFLICT (event_id,phase) WHERE is_authoritative DO NOTHING RETURNING id`,
      [
        target.event_id,
        call.notification_id,
        target.emergency_contact_id,
        call.provider_id,
        target.recipient_user_id ?? null,
      ],
    );
    if (!confirmation.rowCount) return;
    await client.query(
      `UPDATE events SET status='CLOSED',closed_at=clock_timestamp(),escalation_deadline_at=NULL,version=version+1
       WHERE id=$1 AND status='ESCALATED'`,
      [target.event_id],
    );
    await client.query(
      `INSERT INTO event_status_history(event_id,from_status,to_status,reason,actor_type,actor_user_id,channel,metadata)
       VALUES ($1,'ESCALATED','CLOSED','EMERGENCY_ACKNOWLEDGED',
         CASE WHEN $5::uuid IS NULL THEN 'EMERGENCY_CONTACT'::actor_type ELSE 'USER'::actor_type END,
         $5,'CONNECT_CALL',
         jsonb_build_object('emergencyContactId',$2::text,'emergencyContactName',$3::text,'notificationId',$4::text))`,
      [
        target.event_id,
        target.emergency_contact_id,
        target.contact_name,
        call.notification_id,
        target.recipient_user_id ?? null,
      ],
    );
    await client.query(
      `UPDATE notifications SET status='CONFIRMED',confirmed_at=clock_timestamp(),error_code=NULL
       WHERE id=$1`,
      [call.notification_id],
    );
  }
}
