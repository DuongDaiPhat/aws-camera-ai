// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CameraControls } from './CameraControls';

describe('CameraControls', () => {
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

  it('gọi đầy đủ callback điều khiển camera khi available và khóa khi không sẵn sàng', async () => {
    const onToggleExploded = vi.fn();
    const onToggleAutoRotate = vi.fn();
    const onReset = vi.fn();
    const send = vi.fn();

    await act(async () =>
      root.render(
        <CameraControls
          exploded={false}
          autoRotate={false}
          available={true}
          reducedMotion={false}
          onToggleExploded={onToggleExploded}
          onToggleAutoRotate={onToggleAutoRotate}
          onReset={onReset}
          send={send}
        />,
      ),
    );

    expect(host.textContent).toContain('Tách linh kiện');
    expect(host.textContent).toContain('Tự xoay tắt');

    const byText = (txt: string) =>
      Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes(txt))!;
    await act(async () => byText('Tách linh kiện').click());
    await act(async () => byText('Đặt lại góc nhìn').click());
    await act(async () => byText('Tự xoay tắt').click());
    expect(onToggleExploded).toHaveBeenCalledTimes(1);
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(onToggleAutoRotate).toHaveBeenCalledTimes(1);

    for (const label of ['Xoay trái', 'Xoay phải', 'Phóng to', 'Thu nhỏ']) {
      await act(async () =>
        (host.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement).click(),
      );
    }
    expect(send).toHaveBeenCalledTimes(4);

    // State exploded=true, autoRotate=true, available=false, reducedMotion=true
    await act(async () =>
      root.render(
        <CameraControls
          exploded={true}
          autoRotate={true}
          available={false}
          reducedMotion={true}
          onToggleExploded={onToggleExploded}
          onToggleAutoRotate={onToggleAutoRotate}
          onReset={onReset}
          send={send}
        />,
      ),
    );
    expect(host.textContent).toContain('Lắp lại camera');
    expect(host.textContent).toContain('Tự xoay bật');
    const allButtons = Array.from(host.querySelectorAll('button'));
    expect(allButtons.every((b) => b.disabled)).toBe(true);
  });
});
