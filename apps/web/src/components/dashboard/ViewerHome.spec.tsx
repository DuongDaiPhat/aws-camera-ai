// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UIEventItem } from '@/types';
import { ViewerHome } from './ViewerHome';

const mocks = vi.hoisted(() => ({
  listWellnessSchedules: vi.fn(),
  listWellnessChecks: vi.fn(),
  confirmWellnessCheck: vi.fn(),
  triggerSosHelp: vi.fn(),
}));

vi.mock('@/lib/wellness-client', () => ({
  listWellnessSchedules: mocks.listWellnessSchedules,
  listWellnessChecks: mocks.listWellnessChecks,
  confirmWellnessCheck: mocks.confirmWellnessCheck,
}));

vi.mock('@/lib/events-client', () => ({
  triggerSosHelp: mocks.triggerSosHelp,
}));

function makeEvent(overrides: Partial<UIEventItem> = {}): UIEventItem {
  return {
    id: 'evt-1',
    camera: { id: 'cam-1', name: 'Phòng khách' },
    cameraCode: 'CAM-01',
    aiTag: 'Té ngã',
    eventType: 'FALL_DETECTED',
    priority: 'P1',
    status: 'NOTIFIED',
    confidence: 0.91,
    detectedAt: '2026-10-14T08:00:00Z',
    relativeTimeText: '2 phút trước',
    ...overrides,
  };
}

describe('ViewerHome', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  function clickButton(label: string) {
    const btn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes(label),
    );
    expect(btn).toBeTruthy();
    btn!.click();
  }

  it('hiển thị trạng thái rỗng và lỗi tải dữ liệu ban đầu', async () => {
    mocks.listWellnessSchedules.mockRejectedValueOnce(new Error('Lỗi tải an toàn'));
    mocks.listWellnessChecks.mockResolvedValueOnce({ data: [] });
    const onReady = vi.fn();

    await act(async () =>
      root.render(
        <ViewerHome events={[]} onNavigate={vi.fn()} onViewEvent={vi.fn()} onReady={onReady} />,
      ),
    );

    expect(host.textContent).toContain('Xin chào, bạn');
    expect(host.textContent).toContain('Lỗi tải an toàn');
    expect(host.textContent).toContain('Hiện tại không có yêu cầu xác nhận nào đang chờ.');
    expect(host.textContent).toContain('Chưa có lịch kiểm tra an toàn nào được kích hoạt.');
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it('hiển thị lịch kế tiếp, xác nhận Tôi ổn / Cần giúp đỡ, SOS và điều hướng nhanh', async () => {
    const schedules = [
      {
        id: 'sch-disabled',
        residentUserId: 'u-1',
        name: 'Tắt',
        checkAt: '06:00',
        daysOfWeek: [1, 2],
        lookbackHours: 6,
        graceSeconds: 300,
        cameraIds: [],
        timezone: 'Asia/Ho_Chi_Minh',
        isEnabled: false,
        version: 1,
      },
      {
        id: 'sch-evening',
        residentUserId: 'u-1',
        name: 'Tối',
        checkAt: '20:00',
        daysOfWeek: [1, 3, 5],
        lookbackHours: 6,
        graceSeconds: 300,
        cameraIds: [],
        timezone: 'Asia/Ho_Chi_Minh',
        isEnabled: true,
        version: 1,
      },
      {
        id: 'sch-morning',
        residentUserId: 'u-1',
        name: 'Buổi sáng',
        checkAt: '08:00',
        daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
        lookbackHours: 6,
        graceSeconds: 300,
        cameraIds: [],
        timezone: 'Asia/Ho_Chi_Minh',
        isEnabled: true,
        version: 1,
      },
    ];
    const checks = [
      {
        id: 'chk-1',
        scheduleId: 'sch-morning',
        residentUserId: 'u-1',
        ownerUserId: 'o-1',
        scheduledFor: '2026-10-14T01:00:00Z',
        localDate: '2026-10-14',
        scheduleVersion: 1,
        status: 'ESCALATING',
        decisionReason: null,
        presenceState: 'HOME',
        lookbackStartedAt: '2026-10-13T19:00:00Z',
        lookbackEndedAt: '2026-10-14T01:00:00Z',
        lastActivityAt: null,
        graceSeconds: 300,
        eventId: 'evt-w1',
        eventStatus: 'NOTIFIED',
        evaluatedAt: '2026-10-14T01:00:00Z',
        requestSentAt: '2026-10-14T01:01:00Z',
        confirmationDeadlineAt: '2026-10-14T01:06:00Z',
        deliveryDeadlineAt: null,
      },
      {
        id: 'chk-2',
        scheduleId: 'sch-evening',
        residentUserId: 'u-1',
        ownerUserId: 'o-1',
        scheduledFor: '2026-10-14T13:00:00Z',
        localDate: '2026-10-14',
        scheduleVersion: 1,
        status: 'ESCALATING',
        decisionReason: null,
        presenceState: 'HOME',
        lookbackStartedAt: '2026-10-14T07:00:00Z',
        lookbackEndedAt: '2026-10-14T13:00:00Z',
        lastActivityAt: null,
        graceSeconds: 300,
        eventId: 'evt-w2',
        eventStatus: 'NOTIFIED',
        evaluatedAt: '2026-10-14T13:00:00Z',
        requestSentAt: '2026-10-14T13:01:00Z',
        confirmationDeadlineAt: '2026-10-14T13:06:00Z',
        deliveryDeadlineAt: null,
      },
    ];
    mocks.listWellnessSchedules.mockResolvedValue({ data: schedules });
    mocks.listWellnessChecks.mockResolvedValue({ data: checks });
    const onNavigate = vi.fn();
    const onViewEvent = vi.fn();
    const evt = makeEvent();

    await act(async () =>
      root.render(
        <ViewerHome
          userName="Bác An"
          events={[evt, makeEvent({ id: 'evt-done', status: 'RESOLVED' })]}
          onNavigate={onNavigate}
          onViewEvent={onViewEvent}
        />,
      ),
    );

    expect(host.textContent).toContain('Xin chào, Bác An');
    expect(host.textContent).toContain('Buổi sáng');
    expect(host.textContent).toContain('Hàng ngày');
    expect(host.textContent).toContain('3 đang chờ');

    // Xác nhận Tôi ổn thất bại -> giữ commandId và hiện lỗi, sau đó thành công
    mocks.confirmWellnessCheck.mockRejectedValueOnce(new Error('Mất mạng tạm thời'));
    await act(async () => clickButton('Tôi ổn'));
    expect(host.textContent).toContain('Mất mạng tạm thời');
    const firstCmd = mocks.confirmWellnessCheck.mock.calls[0][1].commandId;

    mocks.confirmWellnessCheck.mockResolvedValueOnce({ status: 'RESOLVED' });
    await act(async () => clickButton('Tôi ổn'));
    expect(mocks.confirmWellnessCheck.mock.calls[1][1].commandId).toBe(firstCmd);
    expect(host.textContent).toContain('Đã xác nhận bạn an toàn.');

    // Xác nhận Cần giúp đỡ thành công
    mocks.confirmWellnessCheck.mockResolvedValueOnce({ status: 'ESCALATED' });
    await act(async () => clickButton('Cần giúp đỡ'));
    expect(host.textContent).toContain('Đã gửi yêu cầu trợ giúp tới người chăm sóc.');

    // SOS thất bại rồi thành công
    mocks.triggerSosHelp.mockRejectedValueOnce(new Error('Lỗi SOS'));
    await act(async () => clickButton('Yêu cầu trợ giúp'));
    expect(host.textContent).toContain('Lỗi SOS');

    mocks.triggerSosHelp.mockResolvedValueOnce({ id: 'sos-1' });
    await act(async () => clickButton('Yêu cầu trợ giúp'));
    expect(host.textContent).toContain(
      'Đã gửi yêu cầu trợ giúp khẩn cấp tới người chăm sóc trong hộ.',
    );

    // Điều hướng sự kiện và 3 nút nhanh
    await act(async () => clickButton('Xem chi tiết'));
    expect(onViewEvent).toHaveBeenCalledWith(evt);

    await act(async () => clickButton('Camera trực tiếp'));
    await act(async () => clickButton('Xem lại'));
    await act(async () => clickButton('Thông báo của tôi'));
    expect(onNavigate).toHaveBeenNthCalledWith(1, 'cameras');
    expect(onNavigate).toHaveBeenNthCalledWith(2, 'playback');
    expect(onNavigate).toHaveBeenNthCalledWith(3, 'events');

    // Khi schedules chi con lich ngay cu the
    mocks.listWellnessSchedules.mockResolvedValueOnce({ data: [schedules[1]] });
    await act(async () => clickButton('Cần giúp đỡ'));
    expect(host.textContent).toContain('T2, T4, T6');
  });
});
