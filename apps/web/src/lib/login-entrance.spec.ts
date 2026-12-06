// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { consumeLoginEntrance, markLoginEntrance } from './login-entrance';

const cueKey = 'cameraai.login-entrance';
const loginTime = Date.parse('2026-12-06T08:00:00Z');

beforeEach(() => {
  sessionStorage.clear();
  consumeLoginEntrance();
  vi.useFakeTimers();
  vi.setSystemTime(loginTime);
});

afterEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
  consumeLoginEntrance();
  vi.useRealTimers();
});

describe('login entrance cue', () => {
  it('stores only the timestamp and cue ID, and consumes each marker once', () => {
    markLoginEntrance();

    const stored = JSON.parse(sessionStorage.getItem(cueKey) ?? 'null') as unknown;
    expect(stored).toEqual({
      at: loginTime,
      id: expect.stringMatching(new RegExp(`^${loginTime}-[a-z0-9]*$`)),
    });
    const { id } = stored as { id: string };

    expect(consumeLoginEntrance()).toBe(id);
    expect(sessionStorage.getItem(cueKey)).toBeNull();
    expect(consumeLoginEntrance()).toBeNull();
  });

  it('uses the in-memory marker once when storage reads and writes are blocked', () => {
    const denied = () => {
      throw new DOMException('Storage access denied', 'SecurityError');
    };
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(denied);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(denied);

    expect(() => markLoginEntrance()).not.toThrow();
    expect(consumeLoginEntrance()).toMatch(new RegExp(`^${loginTime}-`));
    expect(consumeLoginEntrance()).toBeNull();
  });

  it('uses the in-memory marker when the stored entry is missing', () => {
    markLoginEntrance();
    sessionStorage.removeItem(cueKey);

    expect(consumeLoginEntrance()).toMatch(new RegExp(`^${loginTime}-`));
    expect(consumeLoginEntrance()).toBeNull();
  });

  it.each([
    [0, 'cue-id'],
    [120_000, 'cue-id'],
    [120_001, null],
    [-1, null],
  ])('validates a marker from storage at age %i ms', (age, expected) => {
    sessionStorage.setItem(cueKey, JSON.stringify({ at: loginTime - age, id: 'cue-id' }));

    expect(consumeLoginEntrance()).toBe(expected);
    expect(sessionStorage.getItem(cueKey)).toBeNull();
  });

  it.each([
    ['invalid JSON', 'broken'],
    ['scalar JSON', '"cue-id"'],
    ['non-numeric timestamp', JSON.stringify({ at: String(loginTime), id: 'cue-id' })],
    ['non-string identifier', JSON.stringify({ at: loginTime, id: 42 })],
  ])('removes a malformed marker with %s', (_, stored) => {
    sessionStorage.setItem(cueKey, stored);

    expect(consumeLoginEntrance()).toBeNull();
    expect(sessionStorage.getItem(cueKey)).toBeNull();
  });
});
