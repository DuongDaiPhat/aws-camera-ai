// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TelegramQrPanel } from './TelegramQrPanel';

describe('TelegramQrPanel', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'));
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it('hiển thị mã QR, deep link, bộ đếm ngược và kích hoạt hành động làm mới/đóng', async () => {
    const onRefresh = vi.fn();
    const onClose = vi.fn();

    await act(async () =>
      root.render(
        <TelegramQrPanel
          title="Quét QR để liên kết"
          hint="Mở camera quét mã"
          commandPrefix="join_"
          payload={{
            linkToken: 'tok-abc',
            deepLink: 'https://t.me/CameraAiBot?start=join_tok-abc',
            expiresAt: '2026-12-01T10:02:05.000Z',
          }}
          onRefresh={onRefresh}
          onClose={onClose}
        />,
      ),
    );

    expect(host.textContent).toContain('Quét QR để liên kết');
    expect(host.textContent).toContain('Còn 02:05');
    expect(host.querySelector('svg[width="184"]')).not.toBeNull();
    const link = host.querySelector<HTMLAnchorElement>('a');
    expect(link?.getAttribute('href')).toBe('https://t.me/CameraAiBot?start=join_tok-abc');
    expect(host.querySelector('code')?.textContent).toBe('/start join_tok-abc');

    const buttons = Array.from(host.querySelectorAll('button'));
    await act(async () => {
      buttons.find((b) => b.textContent?.includes('Tạo mã mới'))?.click();
      buttons.find((b) => b.textContent?.includes('Đóng'))?.click();
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('mở sẵn lệnh dự phòng khi deepLink là null và đánh dấu hết hạn khi đếm ngược kết thúc', async () => {
    await act(async () =>
      root.render(
        <TelegramQrPanel
          title="Gắn nhóm gia đình"
          hint="Nhập lệnh trong nhóm"
          commandPrefix="grp_"
          busy
          payload={{
            linkToken: 'grp-tok',
            deepLink: null,
            expiresAt: '2026-12-01T10:00:02.000Z',
          }}
          onRefresh={vi.fn()}
          onClose={vi.fn()}
        />,
      ),
    );

    expect(host.querySelector('svg[width="184"]')).toBeNull();
    expect(host.querySelector('a')).toBeNull();
    expect(host.querySelector('details')?.hasAttribute('open')).toBe(true);
    expect(host.querySelector('code')?.textContent).toBe('/start grp_grp-tok');
    for (const btn of Array.from(host.querySelectorAll('button'))) {
      expect(btn.disabled).toBe(true);
    }

    await act(async () => {
      vi.advanceTimersByTime(3000);
    });

    expect(host.textContent).toContain('Đã hết hạn');
    expect(host.querySelector('details')).toBeNull();
  });
});
