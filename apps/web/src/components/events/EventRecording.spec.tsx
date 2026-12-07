// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventRecording } from './EventRecording';
import type { EventDetail } from '@/types';

let root: Root;
let container: HTMLDivElement;

function makeDetail(clipUrl?: string): EventDetail {
  return {
    id: 'evt-rec-1',
    eventType: 'FIRE_SMOKE_DETECTED',
    status: 'NOTIFIED',
    priority: 'P0',
    detectedAt: '2026-10-27T10:00:00.000Z',
    media: clipUrl ? [{ id: 'm1', mediaType: 'CLIP', url: clipUrl }] : [],
  } as unknown as EventDetail;
}

describe('EventRecording', () => {
  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('returns null when neither clip nor fire hazard is present', () => {
    act(() => {
      root.render(<EventRecording detail={makeDetail()} isFire={false} onReload={vi.fn()} />);
    });
    expect(container.innerHTML).toBe('');
  });

  it('renders syncing vs pending notice when clip is missing for fire event', () => {
    act(() => {
      root.render(<EventRecording detail={makeDetail()} isFire isSyncing onReload={vi.fn()} />);
    });
    expect(container.textContent).toContain('Camera đang tổng hợp clip diễn biến');

    act(() => {
      root.render(
        <EventRecording detail={makeDetail()} isFire isSyncing={false} onReload={vi.fn()} />,
      );
    });
    expect(container.textContent).toContain('Chưa có clip để phát');
  });

  it('renders video clip and falls back to reload button on playback error', () => {
    const onReload = vi.fn();
    act(() => {
      root.render(
        <EventRecording
          detail={makeDetail('https://s3.local/clip-1.mp4')}
          isFire={false}
          onReload={onReload}
        />,
      );
    });

    const video = container.querySelector('video');
    expect(video?.getAttribute('src')).toBe('https://s3.local/clip-1.mp4');

    act(() => {
      video?.dispatchEvent(new Event('error'));
    });
    expect(container.textContent).toContain('Chưa phát được clip. Hãy tải lại liên kết video.');
    const retryBtn = container.querySelector('button');
    act(() => {
      retryBtn?.click();
    });
    expect(onReload).toHaveBeenCalledTimes(1);
  });
});
