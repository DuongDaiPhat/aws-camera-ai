import { afterEach, expect, it, vi } from 'vitest';
import { clearBrowserSession, markBrowserSession } from './auth-session';

afterEach(() => vi.unstubAllGlobals());

it('an toàn khi gọi mà không có document trình duyệt', () => {
  expect(() => {
    markBrowserSession();
    clearBrowserSession();
  }).not.toThrow();
});

it('đánh dấu phiên HTTPS bằng Secure và xóa cùng cookie đó tại đường dẫn gốc', () => {
  const document = { cookie: '' };
  vi.stubGlobal('document', document);
  vi.stubGlobal('window', { location: { protocol: 'https:' } });
  markBrowserSession();
  expect(document.cookie).toBe(
    'camerai_session=active; Path=/; Max-Age=604800; SameSite=Lax; Secure',
  );
  clearBrowserSession();
  expect(document.cookie).toBe('camerai_session=; Path=/; Max-Age=0; SameSite=Lax');
});
