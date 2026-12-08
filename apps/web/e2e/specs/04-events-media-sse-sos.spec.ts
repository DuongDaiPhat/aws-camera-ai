import type { Page } from '@playwright/test';
import { test, expect, qaName } from '../fixtures/auth.fixture';
import { SidebarNav } from '../pages/sidebar-nav.page';
import { EventsPage } from '../pages/events.page';
import { EventDetailModalPage } from '../pages/event-detail-modal.page';

interface ApiEventSummary {
  id: string;
  eventType: string;
  priority: 'P0' | 'P1' | 'P2' | 'P3';
  status: string;
  confidence?: number | null;
  detectedAt: string;
  thumbnailUrl?: string | null;
  camera?: { id?: string; name?: string } | null;
  zone?: { id?: string; name?: string } | null;
}

interface ApiListEventsResponse {
  data: ApiEventSummary[];
  meta?: {
    page?: number;
    pageSize?: number;
    total?: number;
    totalPages?: number;
  };
}

interface ApiMediaResponse {
  data?: Array<{
    mediaType?: string;
    url?: string;
    presignedUrl?: string;
  }>;
  media?: Array<{
    mediaType?: string;
    url?: string;
    presignedUrl?: string;
  }>;
  snapshotUrl?: string;
  url?: string;
}

const VALID_1X1_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z0AAAAASUVORK5CYII=';

function isListEventsUrl(url: URL): boolean {
  return url.pathname.endsWith('/api/v1/events');
}

function getApiBaseUrl(page: Page): string {
  const configured = process.env.NEXT_PUBLIC_API_BASE_URL;
  if (configured) return configured.replace(/\/+$/, '');
  const origin = new URL(page.url()).origin;
  return `${origin}/api/v1`;
}

async function getAccessToken(page: Page): Promise<string> {
  const token = await page.evaluate(() => window.sessionStorage.getItem('camerai_access_token'));
  expect(token, 'Expected camerai_access_token in sessionStorage').toBeTruthy();
  return token!;
}

async function apiGetJson<T>(
  page: Page,
  path: string,
  token?: string,
): Promise<{ status: number; body: T }> {
  const baseUrl = getApiBaseUrl(page);
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const response = await page.request.get(`${baseUrl}${path}`, { headers });
  const text = await response.text();
  const body = (text ? JSON.parse(text) : {}) as T;
  return { status: response.status(), body };
}

async function closeSosEventByApi(page: Page, eventId: string, note: string): Promise<void> {
  const baseUrl = getApiBaseUrl(page);
  const token = await getAccessToken(page);
  const response = await page.request.post(`${baseUrl}/events/${eventId}/close`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    data: { note },
  });
  // Accept 201 (normal close) or 409 (already closed via UI) so finally cleanup is idempotent.
  expect([200, 201, 409]).toContain(response.status());
}

function buildMockFireEvent(eventId: string, status: 'NOTIFIED' | 'ESCALATED') {
  const now = Date.now();
  return {
    id: eventId,
    eventType: 'FIRE_SMOKE_DETECTED',
    priority: 'P0' as const,
    status,
    confidence: 0.94,
    detectedAt: new Date(now - 5_000).toISOString(),
    escalationDeadlineAt: new Date(now + 120_000).toISOString(),
    thumbnailUrl: 'https://mock-s3.local/e2e-fire-snapshot.png',
    camera: { id: 'cam-qa-long-01', name: '[QA-LONG] Camera Bếp' },
    zone: { id: 'zone-qa-long-01', name: 'Khu vực Bếp' },
    isFalseAlarm: false,
  };
}

function buildMockFireDetail(eventId: string, status: 'NOTIFIED' | 'ESCALATED') {
  const base = buildMockFireEvent(eventId, status);
  return {
    ...base,
    source: 'AI_SERVICE',
    trackId: 'qa-long-fire-track-1',
    aiModelVersion: 'fire-smoke-yolo26n-v2',
    aiProcessedAt: base.detectedAt,
    media: [
      {
        mediaType: 'SNAPSHOT',
        url: 'https://mock-s3.local/e2e-fire-snapshot.png',
      },
    ],
    aiResults: [
      {
        resultId: 'qa-long-fire-res-1',
        module: 'M3_FIRE',
        status: 'SUCCESS',
        label: 'FIRE_SMOKE_DETECTED',
        confidence: 0.94,
        processedAt: base.detectedAt,
        metadata: {
          incidentConfidencePolicyVersion: 'fire-only-temporal-min-v1',
          consecutiveFrames: 3,
          windowSeconds: 10,
          detections: [
            {
              label: 'fire',
              confidence: 0.94,
              boundingBox: { x: 0.2, y: 0.2, width: 0.35, height: 0.35 },
            },
          ],
        },
      },
    ],
    statusHistory: [
      {
        fromStatus: 'DETECTED',
        toStatus: status,
        reason: '[QA-LONG] Simulated active fire alert for UI verification',
        createdAt: base.detectedAt,
      },
    ],
  };
}

test.describe('Cluster 4 — Events, S3 Media, Real-Time SSE, SOS & Fire UI', () => {
  test('E2E-C4-001 [Happy Path] Caregiver NotificationInbox filters, state tabs and history toggle match API', async ({
    caregiverAPage,
  }) => {
    const sidebar = new SidebarNav(caregiverAPage);
    const eventsPage = new EventsPage(caregiverAPage);

    await sidebar.gotoDashboard();
    await sidebar.expectRole('CAREGIVER');

    const initialListPromise = caregiverAPage.waitForResponse((res) => {
      const url = new URL(res.url());
      return (
        isListEventsUrl(url) &&
        url.searchParams.get('pageSize') === '10' &&
        url.searchParams.get('urgentFirst') === 'true' &&
        res.request().method() === 'GET' &&
        res.status() === 200
      );
    });
    await sidebar.goTo('events', 'Thông báo');
    const initialListRes = await initialListPromise;
    expect(new URL(initialListRes.url()).searchParams.get('pageSize')).toBe('10');

    await eventsPage.waitForInboxReady();
    await expect(eventsPage.inboxMetrics).toBeVisible();
    await expect(eventsPage.inboxListTitle).toHaveText('Thông báo trong ngày');

    // Filter by event type ('Té ngã' -> FALL_DETECTED) and verify API query param
    const typeFilterPromise = caregiverAPage.waitForResponse(
      (res) =>
        isListEventsUrl(new URL(res.url())) &&
        new URL(res.url()).searchParams.get('eventType') === 'FALL_DETECTED' &&
        res.status() === 200,
    );
    await eventsPage.selectInboxTypeFilter('Té ngã');
    await typeFilterPromise;

    // Filter by processing state ('Cần xử lý' -> notificationState=pending)
    const stateFilterPromise = caregiverAPage.waitForResponse(
      (res) =>
        isListEventsUrl(new URL(res.url())) &&
        new URL(res.url()).searchParams.get('notificationState') === 'pending' &&
        res.status() === 200,
    );
    await eventsPage.selectInboxStateFilter('Cần xử lý');
    await stateFilterPromise;

    // Reset filters back to all
    await eventsPage.selectInboxTypeFilter('Tất cả loại');
    await eventsPage.selectInboxStateFilter('Tất cả trạng thái');

    // Toggle to archive history and back to today
    await eventsPage.switchInboxToHistory();
    await expect(eventsPage.inboxHistoryToggleButton).toHaveText('Về hôm nay');
    await eventsPage.switchInboxToToday();
    await expect(eventsPage.inboxHistoryToggleButton).toHaveText('Lịch sử');
  });

  test('E2E-C4-002 [Happy Path / BVA] Viewer EventHistory filter tabs & pagination pageSize 5/10/20 match API counts', async ({
    viewerPage,
  }) => {
    const sidebar = new SidebarNav(viewerPage);
    const eventsPage = new EventsPage(viewerPage);

    const eventsLoadPromise = viewerPage.waitForResponse(
      (res) =>
        isListEventsUrl(new URL(res.url())) &&
        new URL(res.url()).searchParams.get('pageSize') === '100' &&
        res.status() === 200,
    );
    await sidebar.gotoDashboard();
    await sidebar.expectRole('VIEWER');
    await eventsLoadPromise;

    await sidebar.goTo('events', 'Thông báo của tôi');
    await eventsPage.waitForEventHistoryReady();

    // Verify tab counts match total from API
    const token = await getAccessToken(viewerPage);
    const apiRes = await apiGetJson<ApiListEventsResponse>(
      viewerPage,
      '/events?pageSize=100',
      token,
    );
    expect(apiRes.status).toBe(200);

    const allCount = await eventsPage.getFilterTabCount('ALL');
    const urgentCount = await eventsPage.getFilterTabCount('URGENT');
    const safeCount = await eventsPage.getFilterTabCount('SAFE');
    const infoCount = await eventsPage.getFilterTabCount('INFO');
    expect(allCount).toBeGreaterThanOrEqual(apiRes.body.data.length);
    expect(urgentCount + safeCount).toBeLessThanOrEqual(allCount);
    expect(infoCount).toBeLessThanOrEqual(allCount);

    // Switch through all 4 filter tabs
    for (const tab of ['URGENT', 'SAFE', 'INFO', 'ALL'] as const) {
      await eventsPage.selectFilterTab(tab);
      const tabCount = await eventsPage.getFilterTabCount(tab);
      if (tabCount === 0) {
        await expect(eventsPage.emptyStateHeading).toBeVisible();
      } else {
        const expectedOnPage1 = Math.min(5, tabCount);
        await expect(eventsPage.eventCards).toHaveCount(expectedOnPage1);
      }
    }

    // BVA on pageSize options [5, 10, 20] and page navigation when total > 5
    if (allCount > 0) {
      await expect(eventsPage.paginationNav).toBeVisible();
      await expect(eventsPage.paginationInfo).toContainText(`trong ${allCount} sự kiện`);

      for (const size of [5, 10, 20] as const) {
        await eventsPage.selectPageSize(size);
        const expectedVisible = Math.min(size, allCount);
        await expect(eventsPage.eventCards).toHaveCount(expectedVisible);
        await expect(eventsPage.paginationInfo).toContainText(`Hiển thị 1 - ${expectedVisible}`);
      }

      if (allCount > 5) {
        await eventsPage.selectPageSize(5);
        await expect(eventsPage.prevPageButton).toBeDisabled();
        await expect(eventsPage.nextPageButton).toBeEnabled();
        await eventsPage.nextPageButton.click();
        await expect(eventsPage.pageNumberButton(2)).toHaveAttribute('aria-current', 'page');
        await expect(eventsPage.prevPageButton).toBeEnabled();
        await eventsPage.prevPageButton.click();
        await expect(eventsPage.pageNumberButton(1)).toHaveAttribute('aria-current', 'page');
      }
    }
  });

  test('E2E-C4-003 [Role Isolation] Admin console hides household events tab, SOS button and NotificationBell', async ({
    adminPage,
  }) => {
    const sidebar = new SidebarNav(adminPage);
    const eventsPage = new EventsPage(adminPage);

    await sidebar.gotoDashboard();
    await sidebar.expectRole('ADMIN');
    await sidebar.expectHiddenNavIds(['events']);
    await expect(eventsPage.headerSosButton).toHaveCount(0);
    await expect(eventsPage.bellButton).toHaveCount(0);
  });

  test('E2E-C4-004 [Happy Path / S3 Media] EventDetailModal loads /events/{id}, verifies /events/{id}/media 200 and renders S3 presigned <img>', async ({
    caregiverAPage,
  }) => {
    const sidebar = new SidebarNav(caregiverAPage);
    const eventsPage = new EventsPage(caregiverAPage);
    const modal = new EventDetailModalPage(caregiverAPage);

    await sidebar.gotoDashboard();
    const token = await getAccessToken(caregiverAPage);
    const listRes = await apiGetJson<ApiListEventsResponse>(
      caregiverAPage,
      '/events?pageSize=50',
      token,
    );
    expect(listRes.status).toBe(200);

    const mediaCandidate = listRes.body.data.find((ev) => Boolean(ev.thumbnailUrl));
    test.skip(
      !mediaCandidate,
      'Staging Household A currently has no events with S3 thumbnail/media',
    );

    const targetEvent = mediaCandidate!;
    const mediaRes = await apiGetJson<ApiMediaResponse>(
      caregiverAPage,
      `/events/${targetEvent.id}/media`,
      token,
    );
    expect(mediaRes.status).toBe(200);

    await sidebar.goTo('events', 'Thông báo');
    await eventsPage.waitForInboxReady();

    // Match the same calendar day check used by NotificationInbox ("today" vs "history")
    const detectedDate = new Date(targetEvent.detectedAt);
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    if (detectedDate.getTime() < todayStart.getTime()) {
      await eventsPage.switchInboxToHistory();
    }

    // Filter by the candidate's eventType when possible so it sits on page 1
    const typeLabelMap: Record<string, string> = {
      UNKNOWN_PERSON: 'Người lạ',
      FIRE_SMOKE_DETECTED: 'Lửa',
      FALL_DETECTED: 'Té ngã',
      RESTRICTED_ZONE: 'Vùng cấm',
      PERSON_DETECTED: 'Phát hiện người',
      WELLNESS_TIMEOUT: 'Kiểm tra an toàn',
    };
    const filterLabel = typeLabelMap[targetEvent.eventType];
    if (filterLabel) {
      await eventsPage.selectInboxTypeFilter(filterLabel);
    }

    const detailPromise = caregiverAPage.waitForResponse(
      (res) =>
        res.url().includes('/api/v1/events/') &&
        !res.url().includes('/notifications') &&
        !res.url().includes('/media') &&
        res.request().method() === 'GET' &&
        res.status() === 200,
    );
    const notifResPromise = caregiverAPage.waitForResponse(
      (res) =>
        res.url().includes(`/api/v1/events/${targetEvent.id}/notifications`) &&
        res.request().method() === 'GET' &&
        res.status() === 200,
    );
    await eventsPage.openInboxRow(0);
    await detailPromise;
    const notifRes = await notifResPromise;
    const notifJson = (await notifRes.json()) as { data?: unknown[] };

    await modal.waitForOpen();
    await modal.expectSnapshotLoaded();
    if (Array.isArray(notifJson.data) && notifJson.data.length > 0) {
      await expect(modal.notificationsHeading).toBeVisible();
    } else {
      await expect(modal.notificationsHeading).toHaveCount(0);
    }
    await modal.closeModal();
  });

  test('E2E-C4-005 [Negative / S3 Security] Unauthenticated /media returns 401, invalid UUID returns 400 and unsigned S3 URL returns 403', async ({
    caregiverAPage,
  }) => {
    const sidebar = new SidebarNav(caregiverAPage);
    await sidebar.gotoDashboard();
    const token = await getAccessToken(caregiverAPage);

    const listRes = await apiGetJson<ApiListEventsResponse>(
      caregiverAPage,
      '/events?pageSize=20',
      token,
    );
    expect(listRes.status).toBe(200);
    test.skip(
      listRes.body.data.length === 0,
      'Staging Household A has no events for /media security test',
    );

    const eventWithMedia =
      listRes.body.data.find((ev) => Boolean(ev.thumbnailUrl)) ?? listRes.body.data[0]!;

    // 401 without Authorization header
    const unauthRes = await apiGetJson<Record<string, unknown>>(
      caregiverAPage,
      `/events/${eventWithMedia.id}/media`,
    );
    expect(unauthRes.status).toBe(401);

    // 400 with malformed UUID
    const badUuidRes = await apiGetJson<Record<string, unknown>>(
      caregiverAPage,
      '/events/not-a-valid-uuid/media',
      token,
    );
    expect(badUuidRes.status).toBe(400);

    // 403 AccessDenied when query signature is stripped from presigned S3 URL
    const mediaRes = await apiGetJson<ApiMediaResponse>(
      caregiverAPage,
      `/events/${eventWithMedia.id}/media`,
      token,
    );
    expect(mediaRes.status).toBe(200);
    const signedUrl =
      mediaRes.body.media?.[0]?.url ??
      mediaRes.body.data?.[0]?.url ??
      mediaRes.body.snapshotUrl ??
      mediaRes.body.url ??
      eventWithMedia.thumbnailUrl;

    if (signedUrl && signedUrl.includes('?')) {
      const unsignedUrl = signedUrl.split('?')[0]!;
      const s3Res = await caregiverAPage.request.get(unsignedUrl);
      expect(s3Res.status()).toBe(403);
    }
  });

  test.describe.serial('Household A SOS & Real-Time SSE lifecycle', () => {
    test('E2E-C4-006 [Cross-Role / Real-Time SSE / Household Isolation] Viewer SOS pushes P1 ESCALATED via SSE to Caregiver A without reload and is isolated from Caregiver B', async ({
      viewerPage,
      caregiverAPage,
      caregiverBPage,
    }) => {
      const viewerSidebar = new SidebarNav(viewerPage);
      const viewerEvents = new EventsPage(viewerPage);
      const caregiverASidebar = new SidebarNav(caregiverAPage);
      const caregiverAEvents = new EventsPage(caregiverAPage);
      const caregiverAModal = new EventDetailModalPage(caregiverAPage);
      const caregiverBSidebar = new SidebarNav(caregiverBPage);
      const caregiverBEvents = new EventsPage(caregiverBPage);

      let createdSosId: string | null = null;
      const closeNote = qaName('[QA-LONG]', 'Close SOS SSE test');

      try {
        // 1. Open SSE streams on Viewer, Caregiver A (Household A) & Caregiver B (Household B)
        const viewerSsePromise = viewerPage.waitForResponse(
          (res) => res.url().includes('/api/v1/events/stream') && res.status() === 200,
        );
        const caregiverASsePromise = caregiverAPage.waitForResponse(
          (res) => res.url().includes('/api/v1/events/stream') && res.status() === 200,
        );
        const caregiverBSsePromise = caregiverBPage.waitForResponse(
          (res) => res.url().includes('/api/v1/events/stream') && res.status() === 200,
        );

        await Promise.all([
          viewerSidebar.gotoDashboard(),
          caregiverASidebar.gotoDashboard(),
          caregiverBSidebar.gotoDashboard(),
        ]);
        await Promise.all([viewerSsePromise, caregiverASsePromise, caregiverBSsePromise]);

        // Navigate Caregiver A & B to their NotificationInbox ('events') BEFORE SOS fires
        await caregiverASidebar.goTo('events', 'Thông báo');
        await caregiverAEvents.waitForInboxReady();
        await caregiverBSidebar.goTo('events', 'Thông báo');
        await caregiverBEvents.waitForInboxReady();

        // Capture baseline count for Caregiver B to verify zero leak
        const caregiverBToken = await getAccessToken(caregiverBPage);
        const caregiverBListBefore = await apiGetJson<ApiListEventsResponse>(
          caregiverBPage,
          '/events?pageSize=20',
          caregiverBToken,
        );
        expect(caregiverBListBefore.status).toBe(200);

        // 2. Viewer triggers Header SOS
        const sosApiPromise = viewerPage.waitForResponse(
          (res) => res.url().endsWith('/api/v1/events/sos') && res.request().method() === 'POST',
        );
        // Watch for Caregiver A NotificationInbox list refetch triggered by SSE without reload
        const caregiverARefreshPromise = caregiverAPage.waitForResponse(
          (res) =>
            isListEventsUrl(new URL(res.url())) &&
            new URL(res.url()).searchParams.get('urgentFirst') === 'true' &&
            res.request().method() === 'GET' &&
            res.status() === 200,
        );

        await viewerEvents.triggerHeaderSos();
        const sosApiRes = await sosApiPromise;
        expect(sosApiRes.status()).toBe(201);
        const sosPayload = (await sosApiRes.json()) as ApiEventSummary;
        createdSosId = sosPayload.id;
        expect(sosPayload.eventType).toBe('WELLNESS_TIMEOUT');
        expect(sosPayload.priority).toBe('P1');
        expect(sosPayload.status).toBe('ESCALATED');

        await expect(viewerEvents.sosSuccessBanner).toBeVisible();

        // 3. Caregiver A receives the new P1/ESCALATED SOS in real-time WITHOUT page.reload()
        await caregiverARefreshPromise;
        const topRow = caregiverAEvents.inboxRows.first();
        await expect(topRow).toBeVisible();
        await expect(topRow).toContainText('Quá hạn kiểm tra an toàn');
        await expect(topRow).toContainText('P1');
        await expect(topRow).toContainText('Đã chuyển cấp');

        // 4. Household Isolation: Caregiver B (Household B) never sees this SOS event
        const caregiverBListAfter = await apiGetJson<ApiListEventsResponse>(
          caregiverBPage,
          '/events?pageSize=20',
          caregiverBToken,
        );
        expect(caregiverBListAfter.status).toBe(200);
        expect(caregiverBListAfter.body.data.some((ev) => ev.id === createdSosId)).toBe(false);

        const caregiverBForbidden = await apiGetJson<Record<string, unknown>>(
          caregiverBPage,
          `/events/${createdSosId}`,
          caregiverBToken,
        );
        expect(caregiverBForbidden.status).toBe(403);

        // 5. Cleanup via UI: Caregiver A opens the SOS modal and closes it
        await topRow.click();
        await caregiverAModal.waitForOpen('Chi tiết sự kiện');
        const closeResPromise = caregiverAPage.waitForResponse(
          (res) =>
            res.url().includes(`/api/v1/events/${createdSosId}/close`) &&
            res.request().method() === 'POST',
        );
        await caregiverAModal.closeEmergency(closeNote);
        const closeRes = await closeResPromise;
        expect([200, 201]).toContain(closeRes.status());
        createdSosId = null;
      } finally {
        if (createdSosId) {
          await closeSosEventByApi(caregiverAPage, createdSosId, closeNote);
        }
      }
    });

    test('E2E-C4-007 [State Transition / Negative 409 / Persistence] SOS rejects /confirm with 409, hides close button for Viewer and persists CLOSED after reload', async ({
      viewerPage,
      caregiverAPage,
    }) => {
      const viewerSidebar = new SidebarNav(viewerPage);
      const viewerEvents = new EventsPage(viewerPage);
      const viewerModal = new EventDetailModalPage(viewerPage);
      const caregiverASidebar = new SidebarNav(caregiverAPage);
      const caregiverAEvents = new EventsPage(caregiverAPage);
      const caregiverAModal = new EventDetailModalPage(caregiverAPage);

      let createdSosId: string | null = null;
      const cleanupNote = qaName('[QA-LONG]', 'Verify SOS persistence');

      try {
        const viewerInitialEventsPromise = viewerPage.waitForResponse(
          (res) =>
            isListEventsUrl(new URL(res.url())) &&
            res.request().method() === 'GET' &&
            res.status() === 200,
        );
        const viewerSsePromise = viewerPage.waitForResponse(
          (res) => res.url().includes('/api/v1/events/stream') && res.status() === 200,
        );
        const caregiverASsePromise = caregiverAPage.waitForResponse(
          (res) => res.url().includes('/api/v1/events/stream') && res.status() === 200,
        );

        await Promise.all([viewerSidebar.gotoDashboard(), caregiverASidebar.gotoDashboard()]);
        await Promise.all([viewerInitialEventsPromise, viewerSsePromise, caregiverASsePromise]);

        // Trigger SOS via API using viewer's session so note carries [QA-LONG] prefix
        const viewerBase = getApiBaseUrl(viewerPage);
        const viewerToken = await getAccessToken(viewerPage);
        const createRes = await viewerPage.request.post(`${viewerBase}/events/sos`, {
          headers: {
            Authorization: `Bearer ${viewerToken}`,
            'Content-Type': 'application/json',
          },
          data: { note: cleanupNote },
        });
        expect(createRes.status()).toBe(201);
        const sosEvent = (await createRes.json()) as ApiEventSummary;
        createdSosId = sosEvent.id;

        // Negative: /confirm on WELLNESS_TIMEOUT SOS returns 409 Conflict
        const confirmConflictRes = await viewerPage.request.post(
          `${viewerBase}/events/${createdSosId}/confirm`,
          {
            headers: {
              Authorization: `Bearer ${viewerToken}`,
              'Content-Type': 'application/json',
            },
            data: { response: 'IM_OK' },
          },
        );
        expect(confirmConflictRes.status()).toBe(409);

        // Negative Role Check: Viewer sees ESCALATED badge and CANNOT close emergency or mark false alarm
        await viewerSidebar.goTo('events', 'Thông báo của tôi');
        await viewerEvents.waitForEventHistoryReady();
        await viewerEvents.selectFilterTab('URGENT');
        const sosCard = viewerEvents.eventCards
          .filter({ hasText: 'Chưa ghi nhận hoạt động' })
          .first();
        await expect(sosCard).toBeVisible();
        await sosCard.getByRole('button', { name: 'Xử lý khẩn cấp' }).click();
        await viewerModal.waitForOpen('Chi tiết sự kiện');
        await expect(viewerModal.escalatedStatusBadge).toBeVisible();
        await expect(viewerModal.closeEmergencyButton).toHaveCount(0);
        await expect(viewerModal.falseAlarmButton).toHaveCount(0);
        await viewerModal.closeModal();

        // State Transition: Caregiver A closes SOS in UI
        await caregiverASidebar.goTo('events', 'Thông báo');
        await caregiverAEvents.waitForInboxReady();
        await caregiverAEvents.selectInboxTypeFilter('Kiểm tra an toàn');
        await caregiverAEvents.selectInboxStateFilter('Cần xử lý');
        await caregiverAEvents.openInboxRow(0);
        await caregiverAModal.waitForOpen('Chi tiết sự kiện');
        await caregiverAModal.closeEmergency(cleanupNote);

        // Persistence after full page reload
        await caregiverAPage.reload();
        await caregiverASidebar.waitForReady();
        await caregiverASidebar.goTo('events', 'Thông báo');
        await caregiverAEvents.waitForInboxReady();
        await caregiverAEvents.selectInboxTypeFilter('Kiểm tra an toàn');
        await caregiverAEvents.selectInboxStateFilter('Đã xử lý');
        await expect(caregiverAEvents.inboxRows.first()).toContainText('Đã xử lý');
        await caregiverAEvents.openInboxRow(0);
        await caregiverAModal.waitForOpen('Chi tiết sự kiện');
        await expect(caregiverAModal.closedStatusBadge).toBeVisible();
        await caregiverAModal.closeModal();
        createdSosId = null;
      } finally {
        if (createdSosId) {
          await closeSosEventByApi(caregiverAPage, createdSosId, cleanupNote);
        }
      }
    });
  });

  test('E2E-C4-008 [Negative / Cross-Household Isolation] Caregiver B receives 403 for Household A event detail, media, notifications and close', async ({
    caregiverAPage,
    caregiverBPage,
  }) => {
    const caregiverASidebar = new SidebarNav(caregiverAPage);
    const caregiverBSidebar = new SidebarNav(caregiverBPage);
    await Promise.all([caregiverASidebar.gotoDashboard(), caregiverBSidebar.gotoDashboard()]);

    const tokenA = await getAccessToken(caregiverAPage);
    const tokenB = await getAccessToken(caregiverBPage);
    const listA = await apiGetJson<ApiListEventsResponse>(
      caregiverAPage,
      '/events?pageSize=10',
      tokenA,
    );
    expect(listA.status).toBe(200);
    test.skip(
      listA.body.data.length === 0,
      'Staging Household A has no events to verify 403 isolation',
    );

    const householdAEventId = listA.body.data[0]!.id;
    const baseUrlB = getApiBaseUrl(caregiverBPage);

    const detailRes = await apiGetJson<Record<string, unknown>>(
      caregiverBPage,
      `/events/${householdAEventId}`,
      tokenB,
    );
    const mediaRes = await apiGetJson<Record<string, unknown>>(
      caregiverBPage,
      `/events/${householdAEventId}/media`,
      tokenB,
    );
    const notifRes = await apiGetJson<Record<string, unknown>>(
      caregiverBPage,
      `/events/${householdAEventId}/notifications`,
      tokenB,
    );
    const closeRes = await caregiverBPage.request.post(
      `${baseUrlB}/events/${householdAEventId}/close`,
      {
        headers: {
          Authorization: `Bearer ${tokenB}`,
          'Content-Type': 'application/json',
        },
        data: { note: qaName('[QA-LONG]', 'Cross-household 403 check') },
      },
    );

    expect(detailRes.status).toBe(403);
    expect(mediaRes.status).toBe(403);
    expect(notifRes.status).toBe(403);
    expect(closeRes.status()).toBe(403);
  });

  test('E2E-C4-009 [Fire UI] FireAttention, Gọi 114 link, FireBoxes evidence and FireEvidenceSection render for active P0 fire incident', async ({
    caregiverAPage,
  }) => {
    const sidebar = new SidebarNav(caregiverAPage);
    const eventsPage = new EventsPage(caregiverAPage);
    const modal = new EventDetailModalPage(caregiverAPage);

    // First probe Staging for any real active P0 FIRE_SMOKE_DETECTED event;
    // when Staging has none (expected clean state), use page.route() simulation below.
    await sidebar.gotoDashboard();
    const token = await getAccessToken(caregiverAPage);
    const activeFireRes = await apiGetJson<ApiListEventsResponse>(
      caregiverAPage,
      '/events?notificationState=pending&priority=P0&status=DETECTED&status=NOTIFIED&status=ESCALATED&pageSize=20',
      token,
    );
    const realFire = activeFireRes.body.data.find(
      (ev) => ev.eventType === 'FIRE_SMOKE_DETECTED' && ev.priority === 'P0',
    );

    const simulatedFireId = '00000000-0000-4000-8000-00000000c409';
    const usingSimulation = !realFire;

    try {
      if (usingSimulation) {
        // Fallback simulation because Staging currently has no active FIRE_SMOKE_DETECTED incident.
        const mockFireSummary = buildMockFireEvent(simulatedFireId, 'NOTIFIED');
        const mockFireDetail = buildMockFireDetail(simulatedFireId, 'NOTIFIED');
        const pngBuffer = Buffer.from(VALID_1X1_PNG_BASE64, 'base64');

        await caregiverAPage.route(
          (url) => isListEventsUrl(url),
          (route) =>
            route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({
                data: [mockFireSummary],
                meta: { page: 1, pageSize: 100, total: 1, totalPages: 1 },
              }),
            }),
        );
        await caregiverAPage.route(
          (url) => url.pathname.endsWith(`/api/v1/events/${simulatedFireId}`),
          (route) =>
            route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify(mockFireDetail),
            }),
        );
        await caregiverAPage.route(
          (url) => url.pathname.endsWith(`/api/v1/events/${simulatedFireId}/notifications`),
          (route) =>
            route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({ data: [] }),
            }),
        );
        await caregiverAPage.route('https://mock-s3.local/e2e-fire-snapshot.png', (route) =>
          route.fulfill({
            status: 200,
            contentType: 'image/png',
            body: pngBuffer,
          }),
        );

        await caregiverAPage.reload();
        await sidebar.waitForReady();
      }

      // Verify FireAttention overlay & 114 link
      await eventsPage.expectFireAttentionVisible();
      await expect(eventsPage.fireEmergencyCallLink).toHaveAttribute('href', 'tel:114');
      await expect(eventsPage.fireEmergencyCallLink).toHaveAttribute(
        'title',
        'Gọi 114 — Cảnh sát PCCC & cứu nạn, cứu hộ',
      );

      // Transition to mandatory fire EventDetailModal
      await eventsPage.inspectFireAttention();
      await modal.waitForOpen('Cảnh báo khẩn cấp phát hiện lửa');
      await expect(modal.mandatoryBadge).toBeVisible();
      await expect(modal.closeButton).toHaveCount(0);
      await expect(modal.emergencyCallLink).toHaveAttribute('href', 'tel:114');

      // Evidence viewer: snapshot + FireBoxes + FireEvidenceSection + video tab
      await expect(modal.snapshotTabButton).toHaveAttribute('aria-pressed', 'true');
      await modal.expectSnapshotLoaded();
      await expect(modal.fireSummarySection).toBeVisible();
      await expect(modal.fireSummarySection).toContainText('Tóm tắt hiện trường');

      if (usingSimulation) {
        await expect(modal.fireBoxesSvg).toBeVisible();
        await expect(modal.fireEvidenceSection).toBeVisible();
        await expect(modal.fireEvidenceSection).toContainText('Phân tích dấu hiệu lửa');
        await expect(modal.fireEvidenceSection).toContainText('3 khung hình / 10s');
        await expect(modal.fireEvidenceSection).toContainText('Lửa — độ tin cậy 94%');
      }

      await modal.switchToVideoTab();
      await expect(modal.recordingSection).toBeVisible();
    } finally {
      if (usingSimulation) {
        await caregiverAPage.unrouteAll({ behavior: 'ignoreErrors' });
      }
    }
  });

  test('E2E-C4-010 [Fire UI / Role Constraint] Viewer sees ESCALATED FireAttention with disabled SOS button and restricted footer', async ({
    viewerPage,
  }) => {
    const sidebar = new SidebarNav(viewerPage);
    const eventsPage = new EventsPage(viewerPage);
    const modal = new EventDetailModalPage(viewerPage);

    const simulatedFireId = '00000000-0000-4000-8000-00000000c410';
    // Simulated ESCALATED P0 fire incident via page.route() to verify VIEWER role constraints deterministically.
    const mockFireSummary = buildMockFireEvent(simulatedFireId, 'ESCALATED');
    const mockFireDetail = buildMockFireDetail(simulatedFireId, 'ESCALATED');
    const pngBuffer = Buffer.from(VALID_1X1_PNG_BASE64, 'base64');

    try {
      await viewerPage.route(
        (url) => isListEventsUrl(url),
        (route) =>
          route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              data: [mockFireSummary],
              meta: { page: 1, pageSize: 100, total: 1, totalPages: 1 },
            }),
          }),
      );
      await viewerPage.route(
        (url) => url.pathname.endsWith(`/api/v1/events/${simulatedFireId}`),
        (route) =>
          route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(mockFireDetail),
          }),
      );
      await viewerPage.route(
        (url) => url.pathname.endsWith(`/api/v1/events/${simulatedFireId}/notifications`),
        (route) =>
          route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ data: [] }),
          }),
      );
      await viewerPage.route('https://mock-s3.local/e2e-fire-snapshot.png', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'image/png',
          body: pngBuffer,
        }),
      );

      await sidebar.gotoDashboard();
      await sidebar.expectRole('VIEWER');

      await eventsPage.expectFireAttentionVisible();
      await expect(eventsPage.fireAttentionDialog).toContainText('Đang leo thang');
      // Header SOS must be disabled while FireAttention is active
      await expect(eventsPage.headerSosButton).toBeDisabled();

      await eventsPage.inspectFireAttention();
      await modal.waitForOpen('Cảnh báo khẩn cấp phát hiện lửa');
      await expect(modal.escalatedStatusBadge).toBeVisible();
      await expect(modal.closeEmergencyButton).toHaveCount(0);
      await expect(modal.falseAlarmButton).toHaveCount(0);
      await expect(modal.reviewedButton).toBeEnabled();
    } finally {
      await viewerPage.unrouteAll({ behavior: 'ignoreErrors' });
    }
  });

  test('E2E-C4-011 [Error / Recovery] Viewer EventHistory 500 shows ErrorState and retry recovers after unrouting', async ({
    viewerPage,
  }) => {
    const sidebar = new SidebarNav(viewerPage);
    const eventsPage = new EventsPage(viewerPage);

    const listMatcher = (url: URL) => isListEventsUrl(url);

    try {
      await viewerPage.route(listMatcher, (route) =>
        route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ message: '[QA-LONG] Simulated 500 error' }),
        }),
      );

      await sidebar.gotoDashboard();
      await sidebar.goTo('events', 'Thông báo của tôi');

      await expect(eventsPage.errorState).toBeVisible();
      await expect(eventsPage.errorStateHeading).toBeVisible();
      await expect(eventsPage.errorRetryButton).toBeVisible();

      // Unroute so live Staging API responds 200 on retry
      await viewerPage.unroute(listMatcher);
      const recoveryPromise = viewerPage.waitForResponse(
        (res) => isListEventsUrl(new URL(res.url())) && res.status() === 200,
      );
      await eventsPage.errorRetryButton.click();
      await recoveryPromise;

      await expect(eventsPage.errorState).toHaveCount(0);
      await eventsPage.waitForEventHistoryReady();
    } finally {
      await viewerPage.unrouteAll({ behavior: 'ignoreErrors' });
    }
  });

  test('E2E-C4-012 [Empty State] Viewer EventHistory empty [] response renders EmptyState with reset filter button', async ({
    viewerPage,
  }) => {
    const sidebar = new SidebarNav(viewerPage);
    const eventsPage = new EventsPage(viewerPage);

    try {
      await viewerPage.route(
        (url) => isListEventsUrl(url),
        (route) =>
          route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              data: [],
              meta: { page: 1, pageSize: 100, total: 0, totalPages: 1 },
            }),
          }),
      );

      await sidebar.gotoDashboard();
      await sidebar.goTo('events', 'Thông báo của tôi');
      await eventsPage.waitForEventHistoryReady();

      await expect(eventsPage.emptyStateHeading).toBeVisible();
      await expect(eventsPage.resetFilterButton).toBeVisible();
      await expect(eventsPage.resetFilterButton).toHaveText(/Đặt lại bộ lọc/);
      await eventsPage.resetFilterButton.click();
      await expect(eventsPage.filterTab('ALL')).toHaveAttribute('aria-selected', 'true');
    } finally {
      await viewerPage.unrouteAll({ behavior: 'ignoreErrors' });
    }
  });

  test('E2E-C4-013 [Error / Empty / Recovery] Caregiver NotificationInbox handles 500 error retry and empty state cleanly', async ({
    caregiverAPage,
  }) => {
    const sidebar = new SidebarNav(caregiverAPage);
    const eventsPage = new EventsPage(caregiverAPage);
    const listMatcher = (url: URL) => isListEventsUrl(url);

    try {
      await caregiverAPage.route(listMatcher, (route) =>
        route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ message: '[QA-LONG] Simulated inbox 500' }),
        }),
      );

      await sidebar.gotoDashboard();
      await sidebar.goTo('events', 'Thông báo');

      await expect(eventsPage.inboxErrorAlert).toBeVisible();
      await expect(eventsPage.inboxErrorAlert).toContainText('Chưa tải được thông báo.');
      await expect(eventsPage.inboxRetryButton).toBeVisible();

      // Switch route to empty 200 [] and click Thử lại
      await caregiverAPage.unroute(listMatcher);
      await caregiverAPage.route(listMatcher, (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            data: [],
            meta: { page: 1, pageSize: 10, total: 0, totalPages: 1 },
          }),
        }),
      );

      await eventsPage.inboxRetryButton.click();
      await expect(eventsPage.inboxErrorAlert).toHaveCount(0);
      await expect(eventsPage.inboxResultsRegion).toContainText('Hôm nay chưa có thông báo.');
    } finally {
      await caregiverAPage.unrouteAll({ behavior: 'ignoreErrors' });
    }
  });

  test('E2E-C4-014 [Happy Path / NotificationBell] Caregiver bell popover renders at most 5 sorted alerts and navigates to NotificationInbox', async ({
    caregiverAPage,
  }) => {
    const sidebar = new SidebarNav(caregiverAPage);
    const eventsPage = new EventsPage(caregiverAPage);

    await sidebar.gotoDashboard();
    await eventsPage.openNotificationBell();

    await expect(eventsPage.bellDialog).toContainText('Thông báo mới nhất');
    const itemCount = await eventsPage.bellItems.count();
    expect(itemCount).toBeLessThanOrEqual(5);
    if (itemCount === 0) {
      await expect(eventsPage.bellDialog).toContainText('Không có thông báo mới');
    }

    await eventsPage.bellViewAllButton.click();
    await expect(eventsPage.bellDialog).toBeHidden();
    await eventsPage.waitForInboxReady();
  });
});
