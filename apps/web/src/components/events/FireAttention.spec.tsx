// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FireAttention } from './FireAttention';
import { useEventDetail } from '@/hooks/useEventDetail';
import { toUIEventItem } from '@/lib/events-client';
import type { EventDetail } from '@/types';

vi.mock('./EventNotifications', () => ({
  EventNotifications: () => null,
}));

vi.mock('@/hooks/useEventDetail', () => ({
  useEventDetail: vi.fn(),
}));

let root: Root;
let container: HTMLDivElement;

function makeFireEvent() {
  return toUIEventItem({
    id: 'evt-att-1',
    status: 'NOTIFIED',
    priority: 'P0',
    eventType: 'FIRE_SMOKE_DETECTED',
    detectedAt: '2026-10-27T10:00:00.000Z',
    escalationDeadlineAt: new Date(Date.now() + 90_000).toISOString(),
    camera: { id: 'cam-1', name: 'Bếp chính' },
    zone: { id: 'z1', name: 'Bếp' },
  });
}

describe('FireAttention', () => {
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

  it('renders urgent attention dialog and transitions to EventDetailModal when inspecting', () => {
    const liveDetail = {
      id: 'evt-att-1',
      status: 'NOTIFIED',
      priority: 'P0',
      eventType: 'FIRE_SMOKE_DETECTED',
      detectedAt: '2026-10-27T10:00:00.000Z',
      escalationDeadlineAt: new Date(Date.now() + 90_000).toISOString(),
      media: [],
      statusHistory: [],
    } as unknown as EventDetail;

    vi.mocked(useEventDetail).mockReturnValue({
      detail: liveDetail,
      isLoading: false,
      isSyncingEvidence: true,
      error: null,
      reload: vi.fn(),
    });

    const onInspect = vi.fn();
    const onReviewed = vi.fn();
    const onConfirmOk = vi.fn().mockResolvedValue(undefined);
    const onConfirmHelp = vi.fn().mockResolvedValue(undefined);
    const onCloseEmergency = vi.fn().mockResolvedValue(undefined);

    act(() => {
      root.render(
        <FireAttention
          event={makeFireEvent()}
          mandatory
          onReviewed={onReviewed}
          onInspect={onInspect}
          onConfirmOk={onConfirmOk}
          onConfirmHelp={onConfirmHelp}
          onCloseEmergency={onCloseEmergency}
        />,
      );
    });

    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(container.textContent).toContain('Kiểm tra & xử lý ngay');

    const inspectBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Kiểm tra & xử lý ngay'),
    );
    act(() => {
      inspectBtn?.click();
    });

    expect(onInspect).toHaveBeenCalledWith('evt-att-1');
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
  });
});
