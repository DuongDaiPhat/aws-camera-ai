// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UIEventItem } from '@/types';
import { OverviewPanel, SystemOverview } from './OverviewPanel';

vi.mock('next/dynamic', () => ({
  default: (_loader: () => Promise<unknown>, options?: { loading?: () => React.ReactNode }) => {
    return function MockDynamicShowcase(props: { onNavigate: (page: string) => void }) {
      return (
        <div data-testid="mock-showcase">
          {options?.loading ? options.loading() : null}
          <button type="button" onClick={() => props.onNavigate('zones')}>
            go-zones
          </button>
        </div>
      );
    };
  },
}));

vi.mock('./MetricCards', () => ({
  MetricCards: ({ stats, compact }: { stats: unknown; compact?: boolean }) => (
    <div data-testid="metric-cards" data-compact={String(Boolean(compact))}>
      {stats ? 'has-stats' : 'no-stats'}
    </div>
  ),
}));

function makeEvent(overrides: Partial<UIEventItem> = {}): UIEventItem {
  return {
    id: 'e-1',
    camera: { id: 'c-1', name: 'Cổng' },
    cameraCode: 'CAM-01',
    aiTag: 'Té ngã',
    eventType: 'FALL_DETECTED',
    priority: 'P1',
    status: 'NOTIFIED',
    confidence: 0.9,
    detectedAt: '2026-10-14T08:00:00Z',
    relativeTimeText: '1 phút trước',
    ...overrides,
  };
}

describe('OverviewPanel & SystemOverview', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('render OverviewPanel voi showcase va metric cards', async () => {
    const onNavigate = vi.fn();
    await act(async () =>
      root.render(
        <OverviewPanel
          metrics={{
            stats: null,
            isLoading: false,
            error: null,
            reload: vi.fn(),
          }}
          onNavigate={onNavigate}
        />,
      ),
    );

    expect(host.textContent).toContain('Đang chuẩn bị không gian giám sát');
    expect(host.textContent).toContain('no-stats');
    const btn = host.querySelector('button')!;
    await act(async () => btn.click());
    expect(onNavigate).toHaveBeenCalledWith('zones');
  });

  it('render SystemOverview dung ty le su kien va xu ly rong / dieu huong', async () => {
    const onNavigate = vi.fn();
    const events: UIEventItem[] = [
      makeEvent({ id: '1', status: 'NOTIFIED', priority: 'P1' }),
      makeEvent({ id: '2', status: 'RESOLVED', priority: 'P1' }),
      makeEvent({ id: '3', status: 'CLOSED', priority: 'P2' }),
      makeEvent({ id: '4', status: 'LOGGED_ONLY', priority: 'P3' }),
    ];

    await act(async () => root.render(<SystemOverview events={events} onNavigate={onNavigate} />));
    const img = host.querySelector('[role="img"]')!;
    expect(img.getAttribute('aria-label')).toContain(
      '4 sự kiện đã tải: 1 cần kiểm tra, 2 đã xử lý, 1 thông tin',
    );

    const navBtn = host.querySelector('button')!;
    await act(async () => navBtn.click());
    expect(onNavigate).toHaveBeenCalledWith('events');

    await act(async () => root.render(<SystemOverview events={[]} onNavigate={onNavigate} />));
    expect(host.querySelector('[role="img"]')!.getAttribute('aria-label')).toContain(
      '0 sự kiện đã tải',
    );
  });
});
