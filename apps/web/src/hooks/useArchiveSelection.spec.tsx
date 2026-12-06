// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useArchiveSelection } from './useArchiveSelection';

describe('useArchiveSelection', () => {
  let host: HTMLDivElement;
  let root: Root;
  let latest: ReturnType<typeof useArchiveSelection>;

  function Harness({
    cameraIds,
    capacity,
    userId,
  }: {
    cameraIds: string[];
    capacity: number;
    userId?: string;
  }) {
    latest = useArchiveSelection(cameraIds, capacity, userId);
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

  it('defaults to sliced cameraIds without userId or stored value, and filters invalid stored entries', async () => {
    await act(async () => {
      root.render(<Harness cameraIds={['c1', 'c2', 'c3']} capacity={2} />);
    });
    expect(latest.ready).toBe(true);
    expect(latest.selected).toEqual(['c1', 'c2']);

    localStorage.setItem(
      'cameraai.playback.channels.u1',
      JSON.stringify(['c3', 'missing', 'c3', 'c1']),
    );
    await act(async () => {
      root.render(<Harness cameraIds={['c1', 'c2', 'c3']} capacity={2} userId="u1" />);
    });
    expect(latest.selected).toEqual(['c3', 'c1']);
    expect(latest.saveError).toBe('');
  });

  it('handles malformed storage JSON, updates localStorage, and sets saveError when storage fails', async () => {
    localStorage.setItem('cameraai.playback.channels.u2', '{broken-json');
    await act(async () => {
      root.render(<Harness cameraIds={['c1', 'c2']} capacity={2} userId="u2" />);
    });
    expect(latest.selected).toEqual(['c1', 'c2']);

    await act(async () => {
      latest.setSelected(['c2', 'unknown', 'c2']);
    });
    expect(latest.selected).toEqual(['c2']);
    expect(localStorage.getItem('cameraai.playback.channels.u2')).toBe('["c2"]');
    expect(latest.saveError).toBe('');

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    await act(async () => {
      latest.setSelected(['c1']);
    });
    expect(latest.selected).toEqual(['c1']);
    expect(latest.saveError).toContain('Không thể lưu lựa chọn camera');
  });
});
