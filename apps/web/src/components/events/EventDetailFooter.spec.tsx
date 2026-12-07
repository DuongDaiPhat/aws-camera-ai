// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventDetailFooter } from './EventDetailFooter';
import { toUIEventItem } from '@/lib/events-client';
import type { UIEventItem } from '@/types';

let root: Root;
let container: HTMLDivElement;

function makeEvent(overrides: Partial<UIEventItem> = {}): UIEventItem {
  return {
    ...toUIEventItem({
      id: 'evt-footer-1',
      status: 'NOTIFIED',
      priority: 'P0',
      eventType: 'FIRE_SMOKE_DETECTED',
      detectedAt: '2026-10-27T10:00:00.000Z',
      camera: { id: 'cam-1', name: 'Cam 1' },
    }),
    ...overrides,
  };
}

describe('EventDetailFooter', () => {
  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('returns null when readOnly=true and renders status-specific controls otherwise', () => {
    const onAction = vi.fn().mockResolvedValue(undefined);
    const onNote = vi.fn();
    const onToggleFalseAlarm = vi.fn();
    const onReview = vi.fn();

    act(() => {
      root.render(
        <EventDetailFooter
          event={makeEvent()}
          note=""
          onNote={onNote}
          submitting={false}
          onAction={onAction}
          requireReview={false}
          canReview
          readOnly
        />,
      );
    });
    expect(container.innerHTML).toBe('');

    // DETECTED state shows pending indicator & mandatory hint
    act(() => {
      root.render(
        <EventDetailFooter
          event={makeEvent({ status: 'DETECTED' })}
          note=""
          onNote={onNote}
          submitting={false}
          onAction={onAction}
          requireReview
          mandatory
          canReview
        />,
      );
    });
    expect(container.textContent).toContain('Đang kích hoạt trạng thái xử lý');
    expect(container.textContent).toContain('Cảnh báo lửa yêu cầu xác nhận');

    // NOTIFIED state shows OK, HELP, false alarm, and review dismiss button
    act(() => {
      root.render(
        <EventDetailFooter
          event={makeEvent({ status: 'NOTIFIED', isFalseAlarm: false })}
          note=""
          onNote={onNote}
          submitting={false}
          onAction={onAction}
          onToggleFalseAlarm={onToggleFalseAlarm}
          requireReview
          mandatory={false}
          canReview
          onReview={onReview}
        />,
      );
    });
    const buttons = Array.from(container.querySelectorAll('button'));
    act(() => {
      buttons.find((b) => b.textContent?.includes('Tôi ổn'))?.click();
      buttons.find((b) => b.textContent?.includes('Cần giúp đỡ'))?.click();
      buttons.find((b) => b.textContent?.includes('Đánh dấu báo động giả'))?.click();
      buttons.find((b) => b.textContent?.includes('Đã xem cảnh báo'))?.click();
    });
    expect(onAction).toHaveBeenCalledWith('OK');
    expect(onAction).toHaveBeenCalledWith('HELP');
    expect(onToggleFalseAlarm).toHaveBeenCalledWith('evt-footer-1');
    expect(onReview).toHaveBeenCalledTimes(1);

    // ESCALATED with vs without canCloseEmergency & RESOLVED/CLOSED badges
    act(() => {
      root.render(
        <EventDetailFooter
          event={makeEvent({ status: 'ESCALATED' })}
          note=""
          onNote={onNote}
          submitting={false}
          onAction={onAction}
          requireReview={false}
          canReview
          canCloseEmergency={false}
        />,
      );
    });
    expect(container.textContent).toContain('Đang leo thang khẩn cấp');

    act(() => {
      root.render(
        <EventDetailFooter
          event={makeEvent({ status: 'ESCALATED' })}
          note=""
          onNote={onNote}
          submitting={false}
          onAction={onAction}
          requireReview={false}
          canReview
          canCloseEmergency
        />,
      );
    });
    act(() => {
      Array.from(container.querySelectorAll('button'))
        .find((b) => b.textContent?.includes('Đóng sự kiện khẩn cấp'))
        ?.click();
    });
    expect(onAction).toHaveBeenCalledWith('CLOSE');

    act(() => {
      root.render(
        <EventDetailFooter
          event={makeEvent({ status: 'RESOLVED' })}
          note=""
          onNote={onNote}
          submitting={false}
          onAction={onAction}
          requireReview={false}
          canReview
        />,
      );
    });
    expect(container.textContent).toContain('Đã xác nhận an toàn');
  });
});
