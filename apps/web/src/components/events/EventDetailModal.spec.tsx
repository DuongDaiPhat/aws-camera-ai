// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventDetailModal } from './index';
import { useEventDetail } from '@/hooks/useEventDetail';
import { toUIEventItem } from '@/lib/events-client';
import type { EventDetail, UIEventItem } from '@/types';

vi.mock('./EventNotifications', () => ({
  EventNotifications: () => <div data-testid="mock-event-notifications" />,
}));

vi.mock('@/hooks/useEventDetail', () => ({
  useEventDetail: vi.fn(),
}));

let root: Root;
let container: HTMLDivElement;

function makeEvent(eventType: UIEventItem['eventType'] = 'FALL_DETECTED'): UIEventItem {
  return toUIEventItem({
    id: 'evt-modal-1',
    status: 'NOTIFIED',
    priority: 'P1',
    eventType,
    confidence: 0.88,
    detectedAt: '2026-10-27T10:00:00.000Z',
    escalationDeadlineAt: '2026-10-27T10:02:00.000Z',
    camera: { id: 'cam-1', name: 'Phòng khách' },
    zone: { id: 'z1', name: 'Khu sinh hoạt' },
  });
}

function makeDetail(eventType: UIEventItem['eventType'] = 'FALL_DETECTED'): EventDetail {
  return {
    id: 'evt-modal-1',
    eventType,
    status: 'NOTIFIED',
    priority: 'P1',
    confidence: 0.88,
    detectedAt: '2026-10-27T10:00:00.000Z',
    escalationDeadlineAt: '2026-10-27T10:02:00.000Z',
    camera: { id: 'cam-1', name: 'Phòng khách', cameraCode: 'CAM_01' },
    zone: { id: 'z1', name: 'Khu sinh hoạt', zoneType: 'LIVING_AREA' },
    media: [{ id: 'm1', mediaType: 'SNAPSHOT', url: 'https://s3.local/snap.jpg' }],
    aiResult: { pose: { torsoAngle: 45 }, personStatus: 'KNOWN' },
    statusHistory: [
      {
        id: 'sh-1',
        fromStatus: 'DETECTED',
        toStatus: 'NOTIFIED',
        createdAt: '2026-10-27T10:00:01.000Z',
        actorName: 'Hệ thống',
        note: 'Auto escalated',
      },
    ],
  } as unknown as EventDetail;
}

describe('EventDetailModal', () => {
  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  it('renders null when event is null, and renders non-fire detail with AI and history sections', () => {
    vi.mocked(useEventDetail).mockReturnValue({
      detail: null,
      isLoading: false,
      isSyncingEvidence: false,
      error: null,
      reload: vi.fn(),
    });
    act(() => {
      root.render(<EventDetailModal event={null} onClose={vi.fn()} />);
    });
    expect(container.innerHTML).toBe('');

    const reload = vi.fn();
    vi.mocked(useEventDetail).mockReturnValue({
      detail: makeDetail('FALL_DETECTED'),
      isLoading: false,
      isSyncingEvidence: false,
      error: 'Network hiccup',
      reload,
    });

    act(() => {
      root.render(<EventDetailModal event={makeEvent('FALL_DETECTED')} onClose={vi.fn()} />);
    });
    expect(container.textContent).toContain('Đang chờ xác nhận (Hệ thống)');
    expect(container.textContent).toContain('Network hiccup');
    act(() => {
      Array.from(container.querySelectorAll('button'))
        .find((b) => b.textContent?.includes('Thử tải lại'))
        ?.click();
    });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('renders fire view and handles OK confirmation, 409 error feedback, and mandatory close lock', async () => {
    vi.mocked(useEventDetail).mockReturnValue({
      detail: makeDetail('FIRE_SMOKE_DETECTED'),
      isLoading: false,
      isSyncingEvidence: false,
      error: null,
      reload: vi.fn(),
    });

    const onClose = vi.fn();
    const onConfirmOk = vi.fn().mockResolvedValue(undefined);
    const onConfirmHelp = vi.fn().mockRejectedValueOnce(new Error('HTTP 409 conflict'));

    act(() => {
      root.render(
        <EventDetailModal
          event={makeEvent('FIRE_SMOKE_DETECTED')}
          onClose={onClose}
          onConfirmOk={onConfirmOk}
          onConfirmHelp={onConfirmHelp}
          mandatory
          requireReview
        />,
      );
    });

    // Mandatory mode hides X close button
    expect(container.querySelector('button[aria-label="Đóng hộp thoại chi tiết"]')).toBeNull();

    // Conflict error maps to friendly Vietnamese notice
    const helpBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Cần giúp đỡ'),
    );
    await act(async () => {
      helpBtn?.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Sự kiện đã được xử lý bởi người khác');
    expect(onClose).not.toHaveBeenCalled();

    // OK closes modal
    const okBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Tôi ổn'),
    );
    await act(async () => {
      okBtn?.click();
      await Promise.resolve();
    });
    expect(onConfirmOk).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
