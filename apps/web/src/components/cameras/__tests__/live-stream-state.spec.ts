import { describe, expect, it } from 'vitest';
import { hasLiveSource } from '../live/live-stream-state';

describe('hasLiveSource', () => {
  it('returns false whenever camera is disabled even if runtimeStatus is ONLINE or localPublishing is true', () => {
    expect(hasLiveSource({ isEnabled: false, runtimeStatus: 'ONLINE' }, false)).toBe(false);
    expect(hasLiveSource({ isEnabled: false, runtimeStatus: 'ONLINE' }, true)).toBe(false);
    expect(hasLiveSource({ isEnabled: false, runtimeStatus: 'OFFLINE' }, true)).toBe(false);
  });

  it('returns true when camera is enabled and runtimeStatus is ONLINE', () => {
    expect(hasLiveSource({ isEnabled: true, runtimeStatus: 'ONLINE' })).toBe(true);
    expect(hasLiveSource({ isEnabled: true, runtimeStatus: 'ONLINE' }, false)).toBe(true);
  });

  it('requires localPublishing=true when enabled camera is OFFLINE, STARTING, or FAILED', () => {
    expect(hasLiveSource({ isEnabled: true, runtimeStatus: 'OFFLINE' })).toBe(false);
    expect(hasLiveSource({ isEnabled: true, runtimeStatus: 'STARTING' }, false)).toBe(false);
    expect(hasLiveSource({ isEnabled: true, runtimeStatus: 'FAILED' }, false)).toBe(false);
    expect(hasLiveSource({ isEnabled: true, runtimeStatus: 'OFFLINE' }, true)).toBe(true);
    expect(hasLiveSource({ isEnabled: true, runtimeStatus: 'STARTING' }, true)).toBe(true);
  });
});
