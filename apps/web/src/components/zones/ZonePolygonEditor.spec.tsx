// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ZonePoint } from '@/lib/zone-geometry';
import { ZonePolygonEditor } from './ZonePolygonEditor';

describe('ZonePolygonEditor', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('shows initial prompt and disables undo/delete/complete when 0 points and error set', async () => {
    await act(async () => {
      root.render(
        <ZonePolygonEditor
          points={[]}
          error="Cần ít nhất 3 đỉnh."
          onChange={vi.fn()}
          onComplete={vi.fn()}
          onCancel={vi.fn()}
        />,
      );
    });

    expect(host.textContent).toContain('Chạm lên ảnh để đặt đỉnh đầu tiên.');
    expect(host.textContent).toContain('Cần ít nhất 3 đỉnh.');
    const buttons = Array.from(host.querySelectorAll('button'));
    expect(buttons[0]?.disabled).toBe(true);
    expect(buttons[1]?.disabled).toBe(true);
    expect(buttons[2]?.disabled).toBe(true);
    expect(buttons[3]?.disabled).toBe(false);
  });

  it('handles undo at 3 vertices and delete-last at 4+ vertices, plus complete and cancel', async () => {
    const onChange = vi.fn();
    const onComplete = vi.fn();
    const onCancel = vi.fn();
    const threePoints: ZonePoint[] = [
      [0.1, 0.1],
      [0.8, 0.1],
      [0.5, 0.9],
    ];

    await act(async () => {
      root.render(
        <ZonePolygonEditor
          points={threePoints}
          error={null}
          onChange={onChange}
          onComplete={onComplete}
          onCancel={onCancel}
        />,
      );
    });

    expect(host.textContent).toContain('3 đỉnh');
    let buttons = Array.from(host.querySelectorAll('button'));
    expect(buttons[0]?.disabled).toBe(false);
    expect(buttons[1]?.disabled).toBe(true);
    expect(buttons[2]?.disabled).toBe(false);

    await act(async () => {
      buttons[0]?.click();
      buttons[2]?.click();
      buttons[3]?.click();
    });
    expect(onChange).toHaveBeenCalledWith(threePoints.slice(0, 2));
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);

    const fourPoints: ZonePoint[] = [...threePoints, [0.2, 0.8]];
    await act(async () => {
      root.render(
        <ZonePolygonEditor
          points={fourPoints}
          error={null}
          onChange={onChange}
          onComplete={onComplete}
          onCancel={onCancel}
        />,
      );
    });
    buttons = Array.from(host.querySelectorAll('button'));
    expect(buttons[1]?.disabled).toBe(false);
    await act(async () => {
      buttons[1]?.click();
    });
    expect(onChange).toHaveBeenCalledWith(fourPoints.slice(0, 3));
  });
});
