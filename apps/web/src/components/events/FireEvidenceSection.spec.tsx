// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FireBoxes, FireEvidenceSection } from './FireEvidenceSection';
import type { EventDetail } from '@/types';

let root: Root;
let container: HTMLDivElement;

function detailWithFireEvidence(withDetections = true): EventDetail {
  return {
    id: 'evt-fire-1',
    eventType: 'FIRE_SMOKE_DETECTED',
    status: 'NOTIFIED',
    priority: 'P0',
    detectedAt: '2026-10-27T10:00:00.000Z',
    aiResults: withDetections
      ? [
          {
            module: 'M3_FIRE',
            label: 'FIRE_SMOKE_DETECTED',
            metadata: {
              incidentConfidencePolicyVersion: 'fire-only-temporal-min-v1',
              consecutiveFrames: 3,
              windowSeconds: 5,
              detections: [
                {
                  label: 'fire',
                  confidence: 0.91,
                  boundingBox: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
                },
              ],
            },
          },
        ]
      : [],
  } as unknown as EventDetail;
}

describe('FireEvidenceSection & FireBoxes', () => {
  beforeEach(() => {
    globalThis.ResizeObserver = class {
      observe() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('renders syncing status or returns null when fireEvidence is absent', () => {
    act(() => {
      root.render(<FireEvidenceSection detail={detailWithFireEvidence(false)} isSyncing />);
    });
    expect(container.textContent).toContain('Đang nhận khung hình xác nhận từ mô hình AI');

    act(() => {
      root.render(<FireEvidenceSection detail={detailWithFireEvidence(false)} isSyncing={false} />);
    });
    expect(container.innerHTML).toBe('');
  });

  it('renders structured fire evidence summary and SVG bounding boxes', () => {
    const detail = detailWithFireEvidence(true);
    act(() => {
      root.render(
        <div>
          <FireEvidenceSection detail={detail} />
          <FireBoxes detail={detail} width={1280} height={720} />
        </div>,
      );
    });

    expect(container.textContent).toContain('3 khung hình liên tiếp');
    expect(container.textContent).toContain('91%');
    const rects = container.querySelectorAll('svg rect');
    expect(rects.length).toBeGreaterThanOrEqual(1);
    expect(container.querySelector('svg text')?.textContent).toContain('Lửa 91%');
  });
});
