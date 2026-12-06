// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCameraLayout } from './useCameraLayout';

describe('useCameraLayout', () => {
  let host: HTMLDivElement;
  let root: Root;
  let latest: ReturnType<typeof useCameraLayout>;

  function Harness({ userId, scope }: { userId?: string; scope?: 'dashboard' | 'playback' }) {
    latest = useCameraLayout(userId, scope);
    return null;
  }

  beforeEach(() => {
    localStorage.clear();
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
    vi.restoreAllMocks();
  });

  it('loads valid preference, falls back on malformed JSON/version/custom, and persists updates', async () => {
    await act(async () => {
      root.render(<Harness />);
    });
    expect(latest.ready).toBe(true);
    expect(latest.layout).toBe('2');
    expect(latest.custom).toBe(3);

    const storageKey = 'cameraai.playback.camera-layout.u1';
    localStorage.setItem(storageKey, JSON.stringify({ version: 1, layout: 'custom', custom: 5 }));
    await act(async () => {
      root.render(<Harness userId="u1" scope="playback" />);
    });
    expect(latest.layout).toBe('custom');
    expect(latest.custom).toBe(5);

    // Invalid custom in storage falls back to default 3, while wrong version/JSON resets completely
    localStorage.setItem(storageKey, JSON.stringify({ version: 1, layout: '4', custom: -2 }));
    await act(async () => {
      root.render(<Harness userId="u2" scope="dashboard" />);
    });
    await act(async () => {
      root.render(<Harness userId="u1" scope="playback" />);
    });
    expect(latest.layout).toBe('4');
    expect(latest.custom).toBe(3);

    localStorage.setItem(storageKey, '{bad-json');
    await act(async () => {
      root.render(<Harness userId="u2" scope="dashboard" />);
    });
    await act(async () => {
      root.render(<Harness userId="u1" scope="playback" />);
    });
    expect(latest.layout).toBe('2');

    // Valid setLayout and setCustom persist to localStorage; invalid values ignored
    await act(async () => {
      latest.setLayout('custom');
    });
    await act(async () => {
      latest.setLayout('invalid-layout');
      latest.setCustom(6);
    });
    await act(async () => {
      latest.setCustom(0);
    });
    expect(latest.layout).toBe('custom');
    expect(latest.custom).toBe(6);
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual({
      version: 1,
      layout: 'custom',
      custom: 6,
    });
  });

  it('syncs on cross-tab StorageEvent and handles storage errors gracefully', async () => {
    const key = 'cameraai.dashboard.camera-layout.u3';
    await act(async () => {
      root.render(<Harness userId="u3" scope="dashboard" />);
    });

    await act(async () => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key,
          newValue: JSON.stringify({ version: 1, layout: '6', custom: 4 }),
          storageArea: localStorage,
        }),
      );
    });
    expect(latest.layout).toBe('6');
    expect(latest.custom).toBe(4);

    // Storage clear (key === null) resets to defaults
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: null,
          newValue: null,
          storageArea: localStorage,
        }),
      );
    });
    expect(latest.layout).toBe('2');

    // Storage getItem/setItem errors do not crash
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceeded');
    });
    await act(async () => {
      latest.setLayout('4');
    });
    expect(latest.layout).toBe('4');
    expect(latest.saveError).toContain('Không thể lưu bố cục trên trình duyệt');

    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    await act(async () => {
      root.render(<Harness userId="u4" scope="dashboard" />);
    });
    expect(latest.layout).toBe('2');
  });
});
