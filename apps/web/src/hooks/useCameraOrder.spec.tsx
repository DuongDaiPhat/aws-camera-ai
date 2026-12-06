// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Camera } from '@/types';
import { useCameraOrder } from './useCameraOrder';

const cameras = [
  { id: 'c1', name: 'Cam 1' },
  { id: 'c2', name: 'Cam 2' },
  { id: 'c3', name: 'Cam 3' },
] as Camera[];

describe('useCameraOrder', () => {
  let host: HTMLDivElement;
  let root: Root;
  let latest: ReturnType<typeof useCameraOrder>;

  function Harness({ userId }: { userId?: string }) {
    latest = useCameraOrder(cameras, userId);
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

  it('loads stored order, handles malformed JSON and session-only mode without userId', async () => {
    await act(async () => {
      root.render(<Harness />);
    });
    expect(latest.ordered.map((c) => c.id)).toEqual(['c1', 'c2', 'c3']);
    let msg = '';
    await act(async () => {
      msg = latest.save(['c3', 'c1', 'c2']);
    });
    expect(msg).toBe('Đã áp dụng thứ tự cho phiên hiện tại.');
    expect(latest.ordered.map((c) => c.id)).toEqual(['c3', 'c1', 'c2']);

    localStorage.setItem('cameraai.dashboard.camera-order.u1', '{broken-json');
    await act(async () => {
      root.render(<Harness userId="u1" />);
    });
    expect(latest.ordered.map((c) => c.id)).toEqual(['c1', 'c2', 'c3']);
  });

  it('persists stored order to localStorage and falls back gracefully on write errors', async () => {
    const key = 'cameraai.dashboard.camera-order.u2';
    localStorage.setItem(key, JSON.stringify(['c2', 123, 'c3']));
    await act(async () => {
      root.render(<Harness userId="u2" />);
    });
    expect(latest.ordered.map((c) => c.id)).toEqual(['c2', 'c3', 'c1']);

    let msg = '';
    await act(async () => {
      msg = latest.save(['c3', 'c2', 'c1']);
    });
    expect(msg).toBe('Đã lưu thứ tự trên trình duyệt này.');
    expect(localStorage.getItem(key)).toBe('["c3","c2","c1"]');

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('Quota');
    });
    await act(async () => {
      msg = latest.save(['c1', 'c2', 'c3']);
    });
    expect(msg).toBe('Đã áp dụng thứ tự cho phiên hiện tại.');
    expect(latest.ordered.map((c) => c.id)).toEqual(['c1', 'c2', 'c3']);
  });
});
