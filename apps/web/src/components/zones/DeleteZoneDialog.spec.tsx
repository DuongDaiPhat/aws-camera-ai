// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeleteZoneDialog } from './DeleteZoneDialog';

describe('DeleteZoneDialog', () => {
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

  it('focuses cancel button, handles backdrop vs inner dialog mousedown, and triggers callbacks', async () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();

    await act(async () => {
      root.render(
        <DeleteZoneDialog
          zoneName="Ban công"
          cameraName="Cam Sân"
          isBusy={false}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />,
      );
    });

    expect(host.textContent).toContain('Xóa vùng “Ban công”?');
    expect(host.textContent).toContain('camera “Cam Sân”');

    const buttons = Array.from(host.querySelectorAll('button'));
    expect(document.activeElement).toBe(buttons[0]);

    const dialog = host.querySelector('[role="dialog"]') as HTMLElement;
    await act(async () => {
      dialog.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onCancel).not.toHaveBeenCalled();

    const backdrop = host.querySelector('[role="presentation"]') as HTMLElement;
    await act(async () => {
      backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onCancel).toHaveBeenCalledTimes(1);

    await act(async () => {
      buttons[0]?.click();
    });
    expect(onCancel).toHaveBeenCalledTimes(2);

    await act(async () => {
      buttons[1]?.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('disables confirm button and shows busy text while deleting', async () => {
    await act(async () => {
      root.render(
        <DeleteZoneDialog
          zoneName="Ban công"
          cameraName="Cam Sân"
          isBusy={true}
          onCancel={vi.fn()}
          onConfirm={vi.fn()}
        />,
      );
    });

    const buttons = Array.from(host.querySelectorAll('button'));
    expect(buttons[1]?.disabled).toBe(true);
    expect(buttons[1]?.textContent).toContain('Đang xóa…');
  });
});
