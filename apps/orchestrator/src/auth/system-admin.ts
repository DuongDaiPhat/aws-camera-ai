import { SetMetadata } from '@nestjs/common';
import type { TokenClaims } from './auth.types';

export const SYSTEM_ADMIN_EMAIL = 'admin@camerai.local';
export const SYSTEM_ADMIN_REQUIRED = Symbol('system-admin-required');
export const SystemAdminOnly = () => SetMetadata(SYSTEM_ADMIN_REQUIRED, true);

/**
 * Resolves designated system-admin emails from configuration (`SYSTEM_ADMIN_EMAILS`),
 * falling back to the reserved local `SYSTEM_ADMIN_EMAIL` when unset.
 */
export function getSystemAdminEmails(configuredEmails?: string | null): string[] {
  const source = configuredEmails ?? process.env.SYSTEM_ADMIN_EMAILS;
  if (!source || !source.trim()) {
    return [SYSTEM_ADMIN_EMAIL];
  }

  const normalized = source
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
  return normalized.length > 0 ? Array.from(new Set(normalized)) : [SYSTEM_ADMIN_EMAIL];
}

/** Checks whether the actor has `ADMIN` role and belongs to the designated system-admin list. */
export function isSystemAdmin(
  actor?: Pick<TokenClaims, 'role' | 'email'>,
  configuredEmails?: string | null,
): boolean {
  if (actor?.role !== 'ADMIN' || !actor.email) {
    return false;
  }
  const normalizedEmail = actor.email.trim().toLowerCase();
  return getSystemAdminEmails(configuredEmails).includes(normalizedEmail);
}
