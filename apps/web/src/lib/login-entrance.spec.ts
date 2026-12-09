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

describe('mốc hiệu ứng vào trang đăng nhập', () => {
  it('chỉ lưu timestamp và ID mốc, đồng thời tiêu thụ mỗi dấu hiệu đúng một lần', () => {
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

  it('dùng dấu hiệu trong bộ nhớ một lần khi đọc và ghi storage bị chặn', () => {
    const denied = () => {
      throw new DOMException('Storage access denied', 'SecurityError');
    };
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(denied);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(denied);

    expect(() => markLoginEntrance()).not.toThrow();
    expect(consumeLoginEntrance()).toMatch(new RegExp(`^${loginTime}-`));
    expect(consumeLoginEntrance()).toBeNull();
  });

  it('dùng dấu hiệu trong bộ nhớ khi mục đã lưu bị thiếu', () => {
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
  ])('xác thực dấu hiệu từ storage ở độ tuổi %i ms', (age, expected) => {
    sessionStorage.setItem(cueKey, JSON.stringify({ at: loginTime - age, id: 'cue-id' }));

    expect(consumeLoginEntrance()).toBe(expected);
    expect(sessionStorage.getItem(cueKey)).toBeNull();
  });

  it.each([
    ['JSON không hợp lệ', 'broken'],
    ['JSON dạng vô hướng', '"cue-id"'],
    ['timestamp không phải số', JSON.stringify({ at: String(loginTime), id: 'cue-id' })],
    ['định danh không phải chuỗi', JSON.stringify({ at: loginTime, id: 42 })],
  ])('xóa bỏ dấu hiệu sai định dạng với %s', (_, stored) => {
    sessionStorage.setItem(cueKey, stored);

    expect(consumeLoginEntrance()).toBeNull();
    expect(sessionStorage.getItem(cueKey)).toBeNull();
  });
});
