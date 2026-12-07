// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  claimFireAttention,
  fireAttentionStorageKey,
  readFireReceipts,
  saveFireReceipts,
} from './fire-attention-storage';
import type { FireAttentionReceipt } from './fire-alerts';

describe('fire-attention-storage', () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('builds storage keys and handles valid, corrupt, fallback, and quota errors', () => {
    const key = fireAttentionStorageKey('op-1');
    expect(key).toBe('camerai.fire-attention.v2.op-1');

    expect(readFireReceipts('op-empty')).toEqual({ receipts: [], warning: null });

    const validReceipt: FireAttentionReceipt = {
      cameraId: 'cam-1',
      eventIds: ['evt-1'],
      firstDetectedAt: 1000,
      lastDetectedAt: 2000,
      shownAt: 2500,
    };
    expect(saveFireReceipts('op-1', [validReceipt])).toBeNull();
    // Saving identical payload is a no-op returning null
    expect(saveFireReceipts('op-1', [validReceipt])).toBeNull();
    expect(readFireReceipts('op-1')).toEqual({ receipts: [validReceipt], warning: null });

    // Corrupt JSON / wrong array entries return warning and cached fallback
    localStorage.setItem(key, '{bad-json');
    expect(readFireReceipts('op-1').warning).toContain('Không lưu được trạng thái');
    localStorage.setItem(key, JSON.stringify([null, { cameraId: 123 }]));
    expect(readFireReceipts('op-1').warning).toContain('Không lưu được trạng thái');

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceeded');
    });
    expect(saveFireReceipts('op-1', [])).toContain('Không lưu được trạng thái');
  });

  it('claims attention using navigator.locks when present or direct invocation without locks', async () => {
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: undefined,
    });
    const work = vi.fn();
    await claimFireAttention('op-1', work);
    expect(work).toHaveBeenCalledTimes(1);

    const requestSpy = vi.fn(async (_name: string, cb: () => void) => cb());
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: { request: requestSpy },
    });
    await claimFireAttention('op-2', work);
    expect(requestSpy).toHaveBeenCalledWith('camerai.fire-attention.v2.op-2', work);
  });
});
