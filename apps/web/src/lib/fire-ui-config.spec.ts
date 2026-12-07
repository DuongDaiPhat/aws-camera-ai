import { afterEach, describe, expect, it, vi } from 'vitest';

describe('fire-ui-config', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('uses default timing constants when env vars are missing or invalid (< 1000ms)', async () => {
    vi.stubEnv('NEXT_PUBLIC_FIRE_DETAIL_REFRESH_MS', '500');
    vi.stubEnv('NEXT_PUBLIC_EVENTS_REFRESH_MS', 'not-a-number');
    const mod = await import('./fire-ui-config');
    expect(mod.FIRE_DETAIL_REFRESH_MS).toBe(30_000);
    expect(mod.FIRE_DETAIL_FAST_POLL_MS).toBe(2000);
    expect(mod.FIRE_DETAIL_RETRY_MS).toBe(3000);
    expect(mod.FIRE_ATTENTION_POLL_MS).toBe(3000);
    expect(mod.FIRE_ATTENTION_SSE_RECONCILE_MS).toBe(30_000);
    expect(mod.FIRE_CLIP_WAIT_WINDOW_MS).toBe(120_000);
    expect(mod.EVENTS_REFRESH_MS).toBe(60_000);
    expect(mod.FIRE_ATTENTION_MAX_AGE_MS).toBe(3 * 60 * 60 * 1000);
    expect(mod.FIRE_ATTENTION_EPISODE_GAP_MS).toBe(5 * 60 * 1000);
    expect(mod.FIRE_EMERGENCY_PHONE).toBe('114');
  });

  it('parses valid safe-integer >= 1000ms NEXT_PUBLIC_* env overrides', async () => {
    vi.stubEnv('NEXT_PUBLIC_FIRE_DETAIL_REFRESH_MS', '45000');
    vi.stubEnv('NEXT_PUBLIC_EVENTS_REFRESH_MS', '15000');
    const mod = await import('./fire-ui-config');
    expect(mod.FIRE_DETAIL_REFRESH_MS).toBe(45_000);
    expect(mod.EVENTS_REFRESH_MS).toBe(15_000);
  });
});
