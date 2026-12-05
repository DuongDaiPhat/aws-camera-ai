import { expect, type Page } from '@playwright/test';

export type E2ERole = 'ADMIN' | 'CAREGIVER' | 'VIEWER';

export interface MockUserProfile {
  id: string;
  email: string;
  fullName: string;
  role: E2ERole;
  isActive: boolean;
  createdAt: string;
}

export const MOCK_USERS: Record<E2ERole, MockUserProfile> = {
  ADMIN: {
    id: '11111111-1111-4111-8111-111111111111',
    email: 'admin@camerai.local',
    fullName: 'Nguyễn Minh Anh',
    role: 'ADMIN',
    isActive: true,
    createdAt: '2026-11-01T00:00:00.000Z',
  },
  CAREGIVER: {
    id: '22222222-2222-4222-8222-222222222222',
    email: 'caregiver@camerai.local',
    fullName: 'Trần Gia Bảo',
    role: 'CAREGIVER',
    isActive: true,
    createdAt: '2026-11-01T00:00:00.000Z',
  },
  VIEWER: {
    id: '33333333-3333-4333-8333-333333333333',
    email: 'viewer@camerai.local',
    fullName: 'Lê Hồng Ngọc',
    role: 'VIEWER',
    isActive: true,
    createdAt: '2026-11-01T00:00:00.000Z',
  },
};

export async function seedMockSession(
  page: Page,
  baseURL: string,
  token = 'e2e-mock-access-token',
): Promise<void> {
  await page.context().addCookies([
    {
      name: 'camerai_session',
      value: 'active',
      url: baseURL,
      sameSite: 'Lax',
    },
  ]);
  await page.addInitScript((accessToken) => {
    window.sessionStorage.setItem('camerai_access_token', accessToken);
  }, token);
}

export function trackPageErrors(page: Page): () => void {
  const errors: string[] = [];
  page.on('pageerror', (error) => {
    errors.push(error.message);
  });
  return () => {
    expect(errors, `Unexpected runtime pageerror(s): ${errors.join('; ')}`).toEqual([]);
  };
}
