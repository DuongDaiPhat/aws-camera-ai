// @vitest-environment jsdom
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDialogFocus } from './useDialogFocus';

function Detail() {
  const ref = useDialogFocus(true);
  return (
    <div ref={ref} tabIndex={-1}>
      Detail
    </div>
  );
}

function Flow() {
  const [opened, setOpened] = useState(false);
  const ref = useDialogFocus(!opened);
  return opened ? (
    <Detail />
  ) : (
    <div ref={ref} tabIndex={-1}>
      <button onClick={() => setOpened(true)}>Open</button>
    </div>
  );
}

describe('dialog handoff', () => {
  it('keeps the document locked when attention is replaced by details and restores it on exit', async () => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
      writable: true,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Flow />));
      await act(async () => container.querySelector('button')?.click());
      expect(document.body.style.overflow).toBe('hidden');
      expect(document.documentElement.style.overflow).toBe('hidden');
      expect(document.activeElement?.textContent).toBe('Detail');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
    expect(document.body.style.overflow).toBe('');
    expect(document.documentElement.style.overflow).toBe('');
  });
});

function DialogHarness({
  active,
  dismiss,
  withButtons = true,
}: {
  active: boolean;
  dismiss?: () => void;
  withButtons?: boolean;
}) {
  const ref = useDialogFocus(active, dismiss);
  return (
    <div ref={ref} tabIndex={-1} data-testid="dialog">
      {withButtons ? (
        <>
          <button type="button" data-testid="first">
            First
          </button>
          <button type="button" data-testid="last">
            Last
          </button>
        </>
      ) : (
        <span>Empty dialog</span>
      )}
    </div>
  );
}

describe('useDialogFocus', () => {
  let host: HTMLDivElement;
  let opener: HTMLButtonElement;
  let root: Root;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
      writable: true,
    });
    host = document.createElement('div');
    opener = document.createElement('button');
    opener.textContent = 'Open';
    document.body.appendChild(opener);
    document.body.appendChild(host);
    opener.focus();
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    opener.remove();
    document.body.style.overflow = '';
    document.documentElement.style.overflow = '';
  });

  it('khóa cuộn trang, bẫy Tab/Shift+Tab, đóng bằng Escape và trả focus khi tắt', async () => {
    const dismiss = vi.fn();
    await act(async () => root.render(<DialogHarness active={true} dismiss={dismiss} />));

    const dialog = host.querySelector('[data-testid="dialog"]') as HTMLDivElement;
    const first = host.querySelector('[data-testid="first"]') as HTMLButtonElement;
    const last = host.querySelector('[data-testid="last"]') as HTMLButtonElement;
    // JSDOM returns empty getClientRects by default; mock non-empty rect on focusable buttons
    first.getClientRects = () => [{ width: 10, height: 10 }] as unknown as DOMRectList;
    last.getClientRects = () => [{ width: 10, height: 10 }] as unknown as DOMRectList;

    expect(document.body.style.overflow).toBe('hidden');
    expect(document.activeElement).toBe(dialog);

    // Tab from dialog focuses first button
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    });
    expect(document.activeElement).toBe(first);

    // Shift+Tab from first wraps to last
    await act(async () => {
      dialog.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(last);

    // Tab from last wraps back to first
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    });
    expect(document.activeElement).toBe(first);

    // Escape invokes dismiss
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(dismiss).toHaveBeenCalledTimes(1);

    // Close dialog -> unlocks scroll and restores focus to opener
    await act(async () => root.render(<DialogHarness active={false} dismiss={dismiss} />));
    expect(document.body.style.overflow).toBe('');
    expect(document.activeElement).toBe(opener);
  });

  it('xử lý hộp thoại rỗng không có nút focus và chồng nhiều lock cuộn', async () => {
    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    const root2 = createRoot(host2);

    await act(async () => root.render(<DialogHarness active={true} withButtons={false} />));
    await act(async () => root2.render(<DialogHarness active={true} withButtons={false} />));
    const dialog = host.querySelector('[data-testid="dialog"]') as HTMLDivElement;

    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    });
    expect(document.activeElement).toBe(dialog);

    await act(async () => root2.unmount());
    host2.remove();
    // First lock still active -> overflow remains hidden until first closes
    expect(document.body.style.overflow).toBe('hidden');
  });
});
