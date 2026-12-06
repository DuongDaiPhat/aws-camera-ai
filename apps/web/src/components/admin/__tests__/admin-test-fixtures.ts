import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import * as apiClient from '@/lib/api-client';
import type {
  AdminAuditLogItem,
  AdminHouseholdItem,
  AdminOverviewData,
  AdminResourcesData,
  AdminServicesData,
  AdminSystemSettingsData,
} from '@/lib/admin-client';

vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof apiClient>()),
  apiFetch: vi.fn(),
}));

export const request = vi.mocked(apiClient.apiFetch);
const timestamp = '2026-12-05T08:00:00Z';
const gib = 1024 ** 3;
export const overview: AdminOverviewData = {
  generatedAt: timestamp,
  overallStatus: 'ok',
  services: ['orchestrator', 'database', 'ai', 'storage'].map((key) => ({
    key,
    name: key,
    status: 'ok',
    detail: '',
  })),
  counts: {
    householdCount: 2,
    totalAccounts: 4,
    activeAccounts: 3,
    inactiveAccounts: 1,
    adminAccounts: 1,
    totalCameras: 5,
    enabledCameras: 4,
    disabledCameras: 1,
    storageUsedBytes: 2 * gib,
    allocatedStorageQuotaGb: 100,
    recordingErrors24h: 0,
    aiErrors24h: 0,
    notificationErrors24h: 0,
  },
  trends: [
    {
      date: '2026-12-04',
      storageAddedBytes: 0,
      errorsCount: 0,
      notificationTotal: 0,
      notificationSuccessRate: 0,
    },
    {
      date: '2026-12-05',
      storageAddedBytes: 1024 ** 2,
      errorsCount: 6,
      notificationTotal: 4,
      notificationSuccessRate: 75,
    },
  ],
};
export const degraded: AdminOverviewData = {
  ...overview,
  overallStatus: 'degraded',
  services: overview.services
    .slice(0, 3)
    .map((service) => ({ ...service, status: 'error', detail: 'Timeout' })),
  counts: { ...overview.counts, recordingErrors24h: 1, aiErrors24h: 2, notificationErrors24h: 3 },
};
export const household: AdminHouseholdItem = {
  ownerId: 'owner-1',
  ownerEmail: 'owner@example.test',
  ownerFullName: 'An',
  ownerRole: 'CAREGIVER',
  ownerActive: true,
  memberCount: 2,
  cameraCount: 3,
  enabledCameraCount: 2,
  storageUsedBytes: 2 * gib,
  maxCameras: 8,
  storageQuotaGb: 100,
  retentionDays: 30,
  servicePlan: 'STANDARD',
  createdAt: timestamp,
};
export const resources: AdminResourcesData = {
  defaults: {
    defaultMaxCameras: 8,
    defaultStorageQuotaGb: 100,
    defaultRetentionDays: 30,
    allowedRetentionDays: [7, 30, 365],
  },
  households: [
    household,
    { ...household, ownerId: 'owner-2', storageQuotaGb: 1 },
    { ...household, ownerId: 'owner-3', storageQuotaGb: 0 },
  ],
};
export const settings: AdminSystemSettingsData = {
  integrations: {
    authProvider: 'cognito',
    storageProvider: 'S3',
    faceProvider: 'REKOGNITION',
    telegramEnabled: true,
    frigateUrl: 'https://frigate.invalid',
  },
  loginPolicy: {
    sessionTimeoutMinutes: 60,
    requireMfaForAdmin: false,
    allowSelfSignup: true,
    maxLoginAttempts: 5,
  },
  technicalLimits: { aiConfidenceFloor: 0.5, maxUploadMb: 10 },
  adminAccounts: [
    {
      id: 'admin-1',
      email: 'active@example.test',
      fullName: 'Active',
      isActive: true,
      createdAt: timestamp,
    },
    {
      id: 'admin-2',
      email: 'locked@example.test',
      fullName: 'Locked',
      isActive: false,
      createdAt: timestamp,
    },
  ],
  updatedAt: timestamp,
};
export const incident = {
  id: 'incident-1',
  subsystem: 'RECORDING',
  code: 'STORAGE_TIMEOUT',
  summary: 'Storage request timed out',
  occurredAt: timestamp,
} as const;
export const services: AdminServicesData = {
  checkedAt: timestamp,
  connections: [
    { id: 'db', label: 'Database', status: 'ok', detail: '1 ms' },
    { id: 'storage', label: 'Storage', status: 'error', detail: 'Timeout' },
  ],
  frigateSync: { pending: 1, synced: 2, failed: 3 },
  notificationChannels: [{ channel: 'TELEGRAM', sent24h: 8, failed24h: 2, pending24h: 1 }],
  incidents: { items: [incident], total: 6, page: 1, pageSize: 5 },
};
const auditLog: AdminAuditLogItem = {
  id: 'log-1',
  actorUserId: 'admin-1',
  actorEmail: 'admin@example.test',
  actorFullName: 'Admin',
  actorRole: 'ADMIN',
  action: 'USER_ROLE_CHANGED',
  entityType: 'USER',
  entityId: '123456789012',
  ipAddress: null,
  metadata: { role: 'VIEWER' },
  createdAt: timestamp,
};
export const auditPage = {
  items: [
    auditLog,
    {
      ...auditLog,
      id: 'log-2',
      actorFullName: null,
      actorEmail: null,
      actorRole: null,
      entityId: null,
      metadata: {},
    },
  ],
  total: 6,
  page: 1,
  pageSize: 5,
};

export let host: HTMLDivElement;
let root: Root;
export function setupAdminViewTest() {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    request.mockReset().mockRejectedValue(new Error('Unexpected admin API request'));
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
}

export async function mount(view: ReactElement) {
  await act(async () => root.render(view));
}

export function button(label: string, within: ParentNode = host) {
  const match = Array.from(within.querySelectorAll('button')).find(
    (candidate) =>
      candidate.textContent?.trim() === label || candidate.getAttribute('aria-label') === label,
  );
  if (!match) throw new Error(`Button not found: ${label}`);
  return match;
}

export async function click(label: string, within: ParentNode = host) {
  await act(async () => button(label, within).click());
}

export function setField(field: HTMLInputElement | HTMLSelectElement, value: string) {
  const isSelect = field instanceof HTMLSelectElement;
  const prototype = isSelect ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(field, value);
  field.dispatchEvent(new Event(isSelect ? 'change' : 'input', { bubbles: true }));
}

export function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function expectReadRetry({
  endpoint,
  view,
  data,
  loading,
  content,
}: {
  endpoint: string;
  view: ReactElement;
  data: unknown;
  loading: string;
  content: string;
}) {
  const first = deferred();
  request.mockReturnValueOnce(first.promise).mockResolvedValueOnce(data);
  await mount(view);
  expect(host.textContent).toContain(loading);
  expect(host.textContent).not.toContain(content);
  await act(async () => first.reject(new Error('403 Forbidden')));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('403 Forbidden');
  expect(host.textContent).not.toContain(content);
  await click('Thử lại');
  expect(request.mock.calls).toEqual([[endpoint], [endpoint]]);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).toContain(content);
}
