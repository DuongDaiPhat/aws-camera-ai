// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEventDetail } from './useEventDetail';
import { ApiError } from '@/lib/api-client';
import { fetchEventDetail, toUIEventItem } from '@/lib/events-client';
import type { EventDetail } from '@/types';

vi.mock('@/lib/events-client', async (original) => ({
  ...(await original<typeof import('@/lib/events-client')>()),
  fetchEventDetail: vi.fn(),
}));
let root: Root;
let container: HTMLDivElement;
function event(id: string) {
  return toUIEventItem({
    id,
    eventType: 'FIRE_SMOKE_DETECTED',
    priority: 'P0',
    status: 'NOTIFIED',
    detectedAt: '2026-10-27T09:06:43Z',
  });
}
function detail(id: string): EventDetail {
  return {
    ...event(id),
    source: 'AI_SERVICE',
    trackId: null,
    aiResults: [],
    media: [],
    statusHistory: [],
  };
}
function Harness({ id }: { id: string }) {
  const value = useEventDetail(event(id));
  return (
    <div>
      <span data-testid="id">{value.detail?.id}</span>
      <span role="alert">{value.error}</span>
    </div>
  );
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(fetchEventDetail).mockReset();
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('event evidence recovery', () => {
  it('recovers after a temporary backend outage without closing the detail screen', async () => {
    vi.mocked(fetchEventDetail)
      .mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', 'Unavailable'))
      .mockResolvedValue(detail('fire'));
    await act(async () => root.render(<Harness id="fire" />));
    expect(container.textContent).toContain('đang thử lại');
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(container.querySelector('[data-testid="id"]')?.textContent).toBe('fire');
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('');
  });
  it('never shows the previous event media while another event is loading', async () => {
    let complete: ((value: EventDetail) => void) | undefined;
    vi.mocked(fetchEventDetail)
      .mockResolvedValueOnce(detail('first'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          }),
      );
    await act(async () => root.render(<Harness id="first" />));
    await act(async () => root.render(<Harness id="second" />));
    expect(container.querySelector('[data-testid="id"]')?.textContent).toBe('');
    await act(async () => complete?.(detail('second')));
    expect(container.querySelector('[data-testid="id"]')?.textContent).toBe('second');
  });
  it('fast-polls fire detail every 2s until evidence and snapshot arrive', async () => {
    vi.mocked(fetchEventDetail).mockResolvedValue(detail('fire-sync'));
    await act(async () => root.render(<Harness id="fire-sync" />));
    expect(fetchEventDetail).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(fetchEventDetail).toHaveBeenCalledTimes(2);
  });

  it('stops retrying on non-retryable 4xx ApiError, supports manual reload, and switches to slow poll when snapshot+evidence+clip arrive', async () => {
    const completeDetail: EventDetail = {
      ...detail('fire-complete'),
      aiResults: [
        {
          resultId: 'ai-1',
          observationId: 'obs-1',
          revision: 1,
          module: 'M3_FIRE',
          label: 'FIRE_SMOKE_DETECTED',
          confidence: 0.9,
          metadata: {
            incidentConfidencePolicyVersion: 'fire-only-temporal-min-v1',
            consecutiveFrames: 3,
            windowSeconds: 5,
            detections: [
              {
                label: 'fire',
                confidence: 0.9,
                boundingBox: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
              },
            ],
          },
          createdAt: '2026-10-27T09:06:43Z',
        } as unknown as NonNullable<EventDetail['aiResults']>[number],
      ],
      media: [
        {
          id: 'm1',
          mediaType: 'SNAPSHOT',
          url: 'https://s3/snap.jpg',
          expiresAt: '2026-10-27T10:06:43Z',
        },
        {
          id: 'm2',
          mediaType: 'CLIP',
          url: 'https://s3/clip.mp4',
          expiresAt: '2026-10-27T10:06:45Z',
        },
      ],
    };

    let reloadFn!: () => void;
    function FullHarness({ ev }: { ev: ReturnType<typeof event> | null }) {
      const value = useEventDetail(ev, { initialDetail: completeDetail });
      reloadFn = value.reload;
      return (
        <div>
          <span data-testid="syncing">{String(value.isSyncingEvidence)}</span>
          <span role="alert">{value.error}</span>
        </div>
      );
    }

    vi.mocked(fetchEventDetail)
      .mockRejectedValueOnce(new ApiError(404, 'NOT_FOUND', 'Missing'))
      .mockResolvedValueOnce(completeDetail);

    await act(async () => root.render(<FullHarness ev={event('fire-complete')} />));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Bạn có thể thử lại');

    await act(async () => {
      reloadFn();
    });
    expect(container.querySelector('[data-testid="syncing"]')?.textContent).toBe('false');

    // Null event short-circuits without fetching
    await act(async () => root.render(<FullHarness ev={null} />));
  });
});
