import type { PoolClient } from 'pg';
import type { NotificationJob } from '../cloud-queue/queue-contract';
import { MAX_EVOICE_CONTACTS } from './notification-cloud.config';

export async function expandEvoiceIntent(
  client: PoolClient,
  payload: NotificationJob,
  allowedPhones: string[],
): Promise<NotificationJob[]> {
  // Personal opt-in and camera permissions determine recipients. Deduplicate
  // shared phone numbers and retain the staging allowlist as the cost boundary.
  const { rows: recipients } = await client.query<{ id: string; registration_id: string }>(
    `SELECT id,registration_id FROM (
       SELECT DISTINCT ON (p.phone) u.id,p.registration_id,u.created_at
       FROM user_phone_alert_settings p JOIN users u ON u.id=p.user_id
       JOIN events e ON e.id=$3
       WHERE u.is_active AND u.role IN ('CAREGIVER','VIEWER','ADMIN')
         AND shares_camera_household(u.id,$1) AND can_access_camera(u.id,e.camera_id)
         AND p.call_enabled AND p.verified_at <= clock_timestamp()
         AND p.phone=ANY($2::text[])
         AND NOT EXISTS (
           SELECT 1 FROM notifications n WHERE n.event_id=$3
             AND n.channel='CONNECT_CALL' AND n.recipient_user_id=u.id
             AND n.payload->>'voiceProvider'='evoice'
             AND n.payload->>'recipientRegistrationId' IS NOT NULL
         )
       ORDER BY p.phone,u.created_at,u.id
     ) eligible ORDER BY created_at,id LIMIT $4`,
    [payload.ownerScopeId, allowedPhones, payload.eventId, MAX_EVOICE_CONTACTS],
  );
  const first = recipients[0];
  await client.query(
    `UPDATE notifications SET emergency_contact_id=NULL,
       recipient_user_id=COALESCE($2::uuid,recipient_user_id),
       payload=payload || jsonb_build_object('cloudContactRequired',$3::uuid IS NULL,
         'voiceProvider','evoice','recipientRegistrationId',$3::uuid)
     WHERE id=$1`,
    [payload.notificationId, first?.id ?? null, first?.registration_id ?? null],
  );
  if (recipients.length <= 1) return [payload];
  const { rows: additional } = await client.query<{ id: string }>(
    `INSERT INTO notifications(event_id,recipient_user_id,channel,status,
       escalation_level,payload)
     SELECT n.event_id,r.id,n.channel,n.status,n.escalation_level,
       n.payload || jsonb_build_object('recipientRegistrationId',r.registration_id)
     FROM notifications n CROSS JOIN unnest($2::uuid[],$3::uuid[]) r(id,registration_id)
     WHERE n.id=$1 RETURNING id`,
    [
      payload.notificationId,
      recipients.slice(1).map((recipient) => recipient.id),
      recipients.slice(1).map((recipient) => recipient.registration_id),
    ],
  );
  return [payload, ...additional.map(({ id }) => ({ ...payload, notificationId: id }))];
}
