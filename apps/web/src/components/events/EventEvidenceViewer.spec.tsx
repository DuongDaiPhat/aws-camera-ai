// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEvidenceViewer, EventSnapshot } from './EventEvidenceViewer';
import { toUIEventItem } from '@/lib/events-client';
import type { EventDetail, UIEventItem } from '@/types';

vi.mock('motion/react', async (original) => {
  const actual = await original<typeof import('motion/react')>();
  return {
    ...actual,
    useReducedMotion: () => true,
    AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  };
});

let root: Root;
let container: HTMLDivElement;

function makeFireEvent(): UIEventItem {
  return toUIEventItem({
    id: 'evt-fire-view',
    status: 'NOTIFIED',
    priority: 'P0',
    eventType: 'FIRE_SMOKE_DETECTED',
    detectedAt: '2026-10-27T10:00:00.000Z',
    thumbnailUrl: 'https://s3.local/snap.jpg',
    camera: { id: 'cam-1', name: 'Bếp tầng 1' },
  });
}

function makeDetail(withClip = true): EventDetail {
  return {
    id: 'evt-fire-view',
    eventType: 'FIRE_SMOKE_DETECTED',
    status: 'NOTIFIED',
    priority: 'P0',
    detectedAt: '2026-10-27T10:00:00.000Z',
    media: [
      { id: 'm1', mediaType: 'SNAPSHOT', url: 'https://s3.local/snap.jpg' },
      ...(withClip ? [{ id: 'm2', mediaType: 'CLIP', url: 'https://s3.local/clip.mp4' }] : []),
    ],
  } as unknown as EventDetail;
}

describe('EventEvidenceViewer & EventSnapshot', () => {
  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('handles snapshot loading, image error fallback in compact vs full mode', () => {
    const ev = makeFireEvent();
    act(() => {
      root.render(<EventSnapshot event={ev} detail={makeDetail()} compact isLoading />);
    });
    const img = container.querySelector('img') as HTMLImageElement;
    expect(img).not.toBeNull();

    Object.defineProperty(img, 'naturalWidth', { value: 640 });
    Object.defineProperty(img, 'naturalHeight', { value: 360 });
    act(() => {
      img.dispatchEvent(new Event('load'));
    });

    act(() => {
      img.dispatchEvent(new Event('error'));
    });
    expect(container.textContent).toContain(
      'Ảnh chưa sẵn sàng. Mở chi tiết để kiểm tra bằng chứng.',
    );

    act(() => {
      root.render(
        <EventSnapshot
          event={{ ...ev, thumbnailUrl: null }}
          detail={{ ...makeDetail(), media: [] }}
          isLoading
        />,
      );
    });
    expect(container.textContent).toContain('Đang tải ảnh bằng chứng từ camera');
  });

  it('switches between snapshot and video tabs and calls onReload for fire evidence', () => {
    const onReload = vi.fn();
    const ev = makeFireEvent();
    act(() => {
      root.render(
        <EventEvidenceViewer event={ev} detail={makeDetail(true)} onReload={onReload} isSyncing />,
      );
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    const videoBtn = buttons.find((b) => b.textContent?.includes('Xem video'));
    const reloadBtn = container.querySelector('button[aria-label="Tải lại bằng chứng"]');
    expect(videoBtn).toBeDefined();
    expect(reloadBtn).not.toBeNull();

    act(() => {
      videoBtn?.click();
    });
    expect(container.querySelector('video')).not.toBeNull();

    act(() => {
      (reloadBtn as HTMLButtonElement | null)?.click();
    });
    expect(onReload).toHaveBeenCalledTimes(1);
  });
});
