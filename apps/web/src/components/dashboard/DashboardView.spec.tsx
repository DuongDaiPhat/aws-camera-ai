// @vitest-environment jsdom
import { act, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toUIEventItem } from '@/lib/events-client';
import type { CurrentUser, UIEventItem } from '@/types';
import { DashboardView } from './DashboardView';

const deps = vi.hoisted(() => ({
  auth: vi.fn(),
  events: vi.fn(),
  attention: vi.fn(),
  logout: vi.fn(),
  sos: vi.fn(),
  markRead: vi.fn(),
  finishEntrance: vi.fn(),
  overviewMounted: vi.fn(),
  overviewUnmounted: vi.fn(),
  playbackMounted: vi.fn(),
  playbackUnmounted: vi.fn(),
}));

vi.mock('@/hooks', () => ({
  useAuth: deps.auth,
  useEvents: deps.events,
  useEventStats: () => ({ stats: { cameraTotalCount: 4 }, isLoading: false, error: null }),
}));
vi.mock('@/hooks/useAccountPreferences', () => ({
  useAccountPreferences: () => ({ inAppAlerts: true, soundAlerts: false }),
  useNewAlertSound: () => undefined,
}));
vi.mock('@/hooks/useFireAttention', () => ({ useFireAttention: deps.attention }));
vi.mock('@/hooks/useLoginEntrance', () => ({
  useLoginEntrance: () => ({
    phase: 'done',
    finish: deps.finishEntrance,
    onReady: () => undefined,
  }),
}));
vi.mock('@/hooks/useNotificationReadState', () => ({
  useNotificationReadState: () => ({ read: new Set(), markRead: deps.markRead }),
}));
vi.mock('@/lib/events-client', async (original) => ({
  ...(await original<typeof import('@/lib/events-client')>()),
  triggerSosHelp: deps.sos,
}));
vi.mock('@/components/cameras', () => ({
  CameraView: ({ user }: { user: CurrentUser }) => <section aria-label={`Camera ${user.role}`} />,
}));
vi.mock('@/components/settings', () => ({
  SettingsView: () => <section aria-label="Thiết lập hộ" />,
}));
vi.mock('@/components/household/FamilyView', () => ({
  FamilyView: () => <section aria-label="Quản lý thành viên" />,
}));
vi.mock('@/components/known-faces/KnownFacesView', () => ({
  KnownFacesView: ({ isAdmin }: { isAdmin: boolean }) => (
    <section aria-label={isAdmin ? 'Quản lý người quen' : 'Xem người quen'} />
  ),
}));
vi.mock('@/components/zones', () => ({ ZonesView: () => <section aria-label="Các vùng" /> }));
vi.mock('@/components/wellness/WellnessView', () => ({
  WellnessView: () => <section aria-label="Theo dõi an toàn" />,
}));
vi.mock('@/components/playback/PlaybackView', () => ({
  PlaybackView: ({ selectedDate, active = true }: { selectedDate?: Date; active?: boolean }) => {
    useEffect(() => {
      deps.playbackMounted();
      return () => deps.playbackUnmounted();
    }, []);
    return (
      <section aria-label="Phát lại camera" hidden={!active}>
        {selectedDate?.getDate()}
      </section>
    );
  },
}));
vi.mock('@/components/admin', () => ({
  AdminAccountsView: ({ currentUserId }: { currentUserId: string }) => (
    <section aria-label="Quản lý tài khoản">{currentUserId}</section>
  ),
  AdminAuditLogsView: () => <section aria-label="Nhật ký" />,
  AdminOverviewView: () => <section aria-label="Tổng quan dịch vụ" />,
  AdminResourcesView: () => <section aria-label="Hạn mức" />,
  AdminServicesView: () => <section aria-label="Sức khỏe dịch vụ" />,
  AdminSettingsView: () => <section aria-label="Thiết lập hệ thống" />,
  AdminStatusStrip: () => <aside aria-label="Trạng thái hệ thống" />,
}));
vi.mock('./DashboardOverview', () => ({
  DashboardOverview: ({
    active,
    blocked,
    isAdmin,
    onNavigate,
    userId,
  }: {
    active: boolean;
    blocked: boolean;
    isAdmin: boolean;
    onNavigate: (page: string) => void;
    userId?: string;
  }) => {
    const [page, setPage] = useState(1);
    useEffect(() => {
      deps.overviewMounted(userId);
      return () => deps.overviewUnmounted(userId);
    }, [userId]);
    return (
      <section aria-label="Camera Tổng quan" hidden={!active} data-can-manage={isAdmin}>
        <button disabled={blocked} onClick={() => setPage((value) => value + 1)}>
          Trang camera {page}
        </button>
        <button onClick={() => onNavigate('cameras')}>Mở trang Camera</button>
      </section>
    );
  },
}));
vi.mock('@/components/events/NotificationInbox', () => ({
  NotificationInbox: ({
    recentEvents,
    onViewDetail,
    actionVersion,
  }: {
    recentEvents: UIEventItem[];
    onViewDetail: (event: UIEventItem) => void;
    actionVersion: number;
  }) => (
    <section aria-label="Hộp thông báo" data-action-version={actionVersion}>
      {recentEvents.map((event) => (
        <button key={event.id} onClick={() => onViewDetail(event)}>
          Chi tiết {event.id}
        </button>
      ))}
    </section>
  ),
}));
vi.mock('@/components/events', async (original) => ({
  ...(await original<typeof import('@/components/events')>()),
  EventDetailModal: ({
    event,
    onConfirmOk,
    onCloseEmergency,
  }: {
    event: UIEventItem | null;
    onConfirmOk: (id: string) => Promise<void>;
    onCloseEmergency?: (id: string) => Promise<void>;
  }) =>
    event && (
      <section role="dialog" aria-label="Chi tiết sự kiện">
        <span>{event.id}</span>
        <button onClick={() => void onConfirmOk(event.id)}>Xác nhận an toàn</button>
        {onCloseEmergency && (
          <button onClick={() => void onCloseEmergency(event.id)}>Đóng cảnh báo khẩn cấp</button>
        )}
      </section>
    ),
}));
vi.mock('@/components/events/FireAttention', () => ({
  FireAttention: ({ event, onReviewed }: { event: UIEventItem; onReviewed: () => void }) => (
    <section role="alertdialog" aria-label="Cảnh báo lửa">
      <span>{event.id}</span>
      <button onClick={onReviewed}>Đã xem cảnh báo</button>
    </section>
  ),
}));

const incident = toUIEventItem({
  id: 'front-door',
  eventType: 'PERSON_DETECTED',
  status: 'NOTIFIED',
  priority: 'P1',
  detectedAt: '2026-12-04T09:00:00Z',
  camera: { id: 'cam-1', name: 'Cổng' },
});
const confirmOk = vi.fn(async () => undefined);
const review = vi.fn();
let root: Root;
let host: HTMLDivElement;
let media: EventTarget & { matches: boolean };
const dialogMethods = Object.getOwnPropertyDescriptors(HTMLDialogElement.prototype);
const originalFonts = Object.getOwnPropertyDescriptor(document, 'fonts');

beforeEach(() => {
  vi.clearAllMocks();
  deps.sos.mockReset();
  deps.events.mockReturnValue({
    events: [incident],
    filteredEvents: [incident],
    paginatedEvents: [incident],
    isLoading: false,
    error: null,
    liveNoticeText: 'Có sự kiện mới',
    confirmOk,
    confirmHelp: vi.fn(),
    closeEmergency: vi.fn(),
    toggleFalseAlarm: vi.fn(),
    activeFilterTab: 'ALL',
    counts: {},
    currentPage: 1,
    totalPages: 1,
    totalFilteredItems: 1,
    pageSize: 10,
    resetFilters: vi.fn(),
    reload: vi.fn(),
  });
  deps.attention.mockReturnValue({ event: null, error: null, review });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  media = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal('matchMedia', () => media);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: { ready: Promise.resolve() },
  });
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = true;
      },
    },
    close: {
      configurable: true,
      value(this: HTMLDialogElement) {
        if (!this.open) return;
        this.open = false;
        this.dispatchEvent(new Event('close'));
      },
    },
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  for (const method of ['showModal', 'close'] as const) {
    const original = dialogMethods[method];
    if (original) Object.defineProperty(HTMLDialogElement.prototype, method, original);
    else Reflect.deleteProperty(HTMLDialogElement.prototype, method);
  }
  if (originalFonts) Object.defineProperty(document, 'fonts', originalFonts);
  else Reflect.deleteProperty(document, 'fonts');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render(role: CurrentUser['role']) {
  deps.auth.mockReturnValue({
    user: { id: 'household-user', role, fullName: 'An' },
    handleLogout: deps.logout,
  });
  await act(async () => root.render(<DashboardView />));
}

function button(name: string, scope: ParentNode = host): HTMLButtonElement {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find(
    (item) => item.getAttribute('aria-label') === name || item.textContent?.trim() === name,
  );
  if (!found) throw new Error(`Button not found: ${name}`);
  return found;
}

const click = (name: string, scope?: ParentNode) => act(async () => button(name, scope).click());
const drawer = () => host.querySelector<HTMLDialogElement>('dialog#dashboard-navigation-drawer')!;
const desktop = () => host.querySelector<HTMLElement>('aside[data-drawer="false"]')!;
const region = (label: string) => host.querySelector<HTMLElement>(`[aria-label="${label}"]`);

describe('Dashboard navigation', () => {
  it('opens the shared overview for a Viewer and keeps its selection when navigating back', async () => {
    await render('VIEWER');
    const overview = region('Camera Tổng quan')!;
    const header = () => host.querySelector<HTMLElement>('header[data-compact]')!;
    expect(host.querySelector('[data-role="VIEWER"][data-page="dashboard"]')).not.toBeNull();
    expect(host.querySelector('h1')?.textContent).toBe('Xin chào, An!');
    expect(header().dataset.compact).toBe('true');
    expect(region('Lịch tuần')).toBeNull();
    expect(header().querySelector('[aria-label="Mở lịch"]')).toBeNull();
    expect(overview.hidden).toBe(false);
    expect(overview.dataset.canManage).toBe('false');
    expect(region('Camera VIEWER')).toBeNull();
    expect(desktop().textContent).not.toContain('Thành viên gia đình');

    await click('Trang camera 1', overview);
    await click('Mở trang Camera', overview);
    expect(region('Camera VIEWER')).not.toBeNull();
    expect(header().dataset.compact).toBe('true');
    expect(region('Lịch tuần')).toBeNull();
    expect(overview.hidden).toBe(true);

    await click('Trang của tôi', desktop());
    expect(overview.hidden).toBe(false);
    expect(header().dataset.compact).toBe('true');
    expect(region('Lịch tuần')).toBeNull();
    expect(button('Trang camera 2', overview)).toBeDefined();
    expect(deps.overviewUnmounted).not.toHaveBeenCalled();
  });

  it('keeps the Caregiver overview and its current page while switching sections', async () => {
    await render('CAREGIVER');
    expect(host.querySelector<HTMLElement>('header[data-compact]')?.dataset.compact).toBe('false');
    expect(region('Lịch tuần')).not.toBeNull();
    await click('Trang camera 1');
    const overview = region('Camera Tổng quan')!;
    for (const [route, section] of [
      ['Camera (4)', 'Camera CAREGIVER'],
      ['Người quen', 'Quản lý người quen'],
      ['Khu vực giám sát', 'Các vùng'],
      ['Kiểm tra an toàn', 'Theo dõi an toàn'],
      ['Thành viên gia đình', 'Quản lý thành viên'],
      ['Cài đặt', 'Thiết lập hộ'],
      ['Xem lại thời gian', 'Phát lại camera'],
    ]) {
      await click(route!, desktop());
      expect(region(section!)).not.toBeNull();
      expect(overview.hidden).toBe(true);
    }
    await click('Tổng quan', desktop());
    expect(region('Camera Tổng quan')).toBe(overview);
    expect(overview.hidden).toBe(false);
    expect(button('Trang camera 2', overview)).toBeDefined();
    expect(deps.overviewMounted).toHaveBeenCalledOnce();
    expect(deps.overviewUnmounted).not.toHaveBeenCalled();
    expect(region('Phát lại camera')?.hidden).toBe(true);
    expect(deps.playbackMounted).toHaveBeenCalledOnce();
    expect(deps.playbackUnmounted).not.toHaveBeenCalled();
  });

  it('does not remount DashboardOverview when the initial user profile hydrates', async () => {
    deps.auth.mockReturnValue({ user: null, handleLogout: deps.logout });
    await act(async () => root.render(<DashboardView />));
    const initialOverview = region('Camera Tổng quan')!;
    expect(initialOverview).not.toBeNull();
    await click('Trang camera 1', initialOverview);
    expect(button('Trang camera 2', initialOverview)).toBeDefined();

    await render('CAREGIVER');
    expect(region('Camera Tổng quan')).toBe(initialOverview);
    expect(button('Trang camera 2', initialOverview)).toBeDefined();
  });

  it('dismisses the mobile drawer on navigation, backdrop click, resize and sign-out', async () => {
    await render('CAREGIVER');
    await click('Mở menu');
    expect(drawer().open).toBe(true);
    expect(button('Mở menu').getAttribute('aria-expanded')).toBe('true');
    await click('Cài đặt', drawer());
    expect(region('Thiết lập hộ')).not.toBeNull();
    expect(drawer().open).toBe(false);
    await click('Mở menu');
    await act(async () => drawer().click());
    expect(drawer().open).toBe(false);
    await click('Mở menu');
    media.matches = false;
    await act(async () => media.dispatchEvent(new Event('change')));
    expect(drawer().open).toBe(false);
    expect(button('Mở menu').getAttribute('aria-expanded')).toBe('false');
    media.matches = true;
    await click('Mở menu');
    await click('Đăng xuất', drawer());
    expect(deps.logout).toHaveBeenCalledOnce();
    expect(drawer().open).toBe(false);
  });

  it('keeps system admins in the management shell and routes each admin destination', async () => {
    await render('ADMIN');
    expect(region('Trạng thái hệ thống')).not.toBeNull();
    expect(region('Tổng quan dịch vụ')).not.toBeNull();
    expect(region('Camera Tổng quan')).toBeNull();
    for (const [route, section] of [
      ['Tài khoản & Hộ gia đình', 'Quản lý tài khoản'],
      ['Tình trạng dịch vụ', 'Sức khỏe dịch vụ'],
      ['Tài nguyên & Hạn mức', 'Hạn mức'],
      ['Nhật ký quản trị', 'Nhật ký'],
      ['Cài đặt hệ thống', 'Thiết lập hệ thống'],
    ]) {
      await click(route!, desktop());
      expect(region(section!)).not.toBeNull();
    }
    await click('Mở menu');
    expect(drawer().open).toBe(true);
    await click('Tổng quan hệ thống', drawer());
    expect(region('Tổng quan dịch vụ')).not.toBeNull();
    expect(drawer().open).toBe(false);
  });
});

describe('Dashboard alerts', () => {
  it('reports SOS success and failure from the Viewer overview without duplicate submits', async () => {
    await render('VIEWER');
    let complete!: () => void;
    deps.sos.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
    );
    const sos = Array.from(host.querySelectorAll('button')).find((node) =>
      node.textContent?.includes('Yêu cầu trợ giúp'),
    )!;
    await act(async () => sos.click());
    expect(sos.disabled).toBe(true);
    await act(async () => sos.click());
    expect(deps.sos).toHaveBeenCalledOnce();
    await act(async () => complete());
    expect(host.textContent).toContain('Đã gửi yêu cầu trợ giúp khẩn cấp');
    deps.sos.mockRejectedValueOnce(new Error('Mất kết nối thử nghiệm'));
    await act(async () => sos.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Mất kết nối thử nghiệm');
    expect(sos.disabled).toBe(false);
  });

  it('marks an opened event as read and refreshes the Caregiver inbox after resolving it', async () => {
    await render('CAREGIVER');
    await act(async () =>
      desktop().querySelector<HTMLButtonElement>('[data-value="events"]')!.click(),
    );
    const inbox = region('Hộp thông báo')!;
    expect(inbox.getAttribute('data-action-version')).toBe('0');
    await click('Chi tiết front-door', inbox);
    expect(deps.markRead).toHaveBeenCalledWith('front-door');
    await click('Xác nhận an toàn', region('Chi tiết sự kiện')!);
    expect(confirmOk).toHaveBeenCalledWith('front-door', undefined);
    expect(inbox.getAttribute('data-action-version')).toBe('1');
    expect(region('Chi tiết sự kiện')).toBeNull();
  });

  it('lets a Viewer retry event loading and browse event history without managing emergencies', async () => {
    const initial = deps.events();
    const reload = vi.fn();
    const changePageSize = vi.fn();
    deps.events.mockReturnValue({ ...initial, isLoading: true });
    await render('VIEWER');
    await click('Thông báo của tôi', desktop());
    expect(host.textContent).toContain('Đang đồng bộ sự kiện camera');
    deps.events.mockReturnValue({ ...initial, error: 'Lỗi tải sự kiện', reload });
    await render('VIEWER');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Lỗi tải sự kiện');
    await click('Thử lại');
    expect(reload).toHaveBeenCalledOnce();

    deps.events.mockReturnValue({ ...initial, setPageSize: changePageSize });
    await render('VIEWER');
    expect(host.textContent).toContain('Có sự kiện mới');
    await click('Hiển thị 20 sự kiện mỗi trang');
    expect(changePageSize).toHaveBeenCalledWith(20);
    const detail = host.querySelector<HTMLButtonElement>('article button');
    expect(detail).not.toBeNull();
    await act(async () => detail!.click());
    expect(region('Chi tiết sự kiện')?.textContent).toContain('front-door');
    expect(region('Chi tiết sự kiện')?.textContent).not.toContain('Đóng cảnh báo khẩn cấp');
  });

  it('closes the drawer and blocks camera interactions while a fire alert requires attention', async () => {
    await render('CAREGIVER');
    await click('Mở menu');
    deps.attention.mockReturnValue({
      event: { ...incident, id: 'fire-1', eventType: 'FIRE_SMOKE_DETECTED' },
      isMandatory: true,
      error: null,
      review,
    });
    await render('CAREGIVER');
    expect(drawer().open).toBe(false);
    expect(host.querySelector('[data-role="CAREGIVER"][aria-hidden="true"]')).not.toBeNull();
    expect(button('Trang camera 1').disabled).toBe(true);
    await click('Đã xem cảnh báo', region('Cảnh báo lửa')!);
    expect(review).toHaveBeenCalledWith('fire-1');
  });

  it('surfaces fire synchronization errors and passes retry to the alert controller', async () => {
    const retry = vi.fn();
    deps.attention.mockReturnValue({ event: null, error: 'Chưa đồng bộ cảnh báo lửa', retry });
    await render('CAREGIVER');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      'Chưa đồng bộ cảnh báo lửa',
    );
    await click('Thử lại');
    expect(retry).toHaveBeenCalledOnce();
  });
});
