import { afterEach, expect, it, vi } from 'vitest';
import { clearBrowserSession, markBrowserSession } from './auth-session';

afterEach(() => vi.unstubAllGlobals());

it('is safe to call without a browser document', () => {
  expect(() => {
    markBrowserSession();
    clearBrowserSession();
  }).not.toThrow();
});

it('marks an HTTPS session with Secure and clears the same cookie at the root path', () => {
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
