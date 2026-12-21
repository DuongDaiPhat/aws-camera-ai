import type { PoolClient } from 'pg';
import type { NotificationJob } from '../cloud-queue/queue-contract';
import { MAX_EVOICE_CONTACTS } from './notification-cloud.config';

export async function expandEvoiceIntent(
  client: PoolClient,
  payload: NotificationJob,
  allowedPhones: string[],
): Promise<NotificationJob[]> {
  // Only verified, enabled routes from the event owner qualify. Deduplicate
  // contacts sharing a phone before applying the US-27 maximum.
  const { rows: contacts } = await client.query<{ id: string }>(
    `SELECT id FROM (
       SELECT DISTINCT ON (c.phone_e164) c.id, c.priority_order
       FROM emergency_contacts c JOIN cloud_notification_routes r
         ON r.owner_user_id=c.owner_user_id AND r.recipient_ref='contact:' || c.id::text
         AND r.channel='CONNECT_CALL' AND r.destination=c.phone_e164
       WHERE c.owner_user_id=$1 AND c.is_enabled AND c.is_verified
         AND r.enabled AND r.verified_at <= clock_timestamp()
         AND c.phone_e164=ANY($2::text[])
         AND NOT EXISTS (
           SELECT 1 FROM notifications n WHERE n.event_id=$3
             AND n.channel='CONNECT_CALL' AND n.emergency_contact_id=c.id
             AND n.payload->>'voiceProvider'='evoice'
         )
       ORDER BY c.phone_e164,c.priority_order,c.id
     ) eligible ORDER BY priority_order,id LIMIT $4`,
    [payload.ownerScopeId, allowedPhones, payload.eventId, MAX_EVOICE_CONTACTS],
  );
  await client.query(
    `UPDATE notifications SET emergency_contact_id=$2,
       payload=payload || '{"cloudContactRequired":true,"voiceProvider":"evoice"}'::jsonb
     WHERE id=$1`,
    [payload.notificationId, contacts[0]?.id ?? null],
  );
  if (contacts.length <= 1) return [payload];
  const { rows: additional } = await client.query<{ id: string }>(
    `INSERT INTO notifications(event_id,recipient_user_id,emergency_contact_id,channel,status,
       escalation_level,payload)
     SELECT n.event_id,n.recipient_user_id,c.id,n.channel,n.status,n.escalation_level,n.payload
     FROM notifications n CROSS JOIN unnest($2::uuid[]) c(id)
     WHERE n.id=$1 RETURNING id`,
    [payload.notificationId, contacts.slice(1).map((contact) => contact.id)],
  );
  return [payload, ...additional.map(({ id }) => ({ ...payload, notificationId: id }))];
}
