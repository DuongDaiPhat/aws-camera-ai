import type { Page, Route } from '@playwright/test';

export interface MockRequestContext {
  route: Route;
  url: URL;
  path: string;
  method: string;
}

/**
 * Return `true` when the handler fulfilled the route; return `false` to pass
 * control to the next handler in the chain.
 */
export type MockRouteHandler = (ctx: MockRequestContext) => Promise<boolean> | boolean;

export async function fulfillJson(route: Route, body: unknown, status = 200): Promise<true> {
  await route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
  return true;
}

/**
 * Installs a composable API mock router on `/api/v1/**`.
 *
 * Person 1 and Person 2 can each register their own domain handlers from
 * `e2e/fixtures/mocks/*.mocks.ts` without modifying this shared file.
 */
export async function installApiMocks(
  page: Page,
  handlers: MockRouteHandler[],
  options?: { fallbackStatus?: number },
): Promise<void> {
  await page.route('**/api/v1/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method().toUpperCase();
    const path = url.pathname.split('/api/v1')[1] ?? '';

    if (method === 'OPTIONS') {
      await route.fulfill({
        status: 204,
        headers: {
          'access-control-allow-origin': url.origin,
          'access-control-allow-credentials': 'true',
          'access-control-allow-headers': 'authorization,content-type',
          'access-control-allow-methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS',
        },
      });
      return;
    }

    if (path === '/events/stream') {
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: ': ready\n\n',
      });
      return;
    }

    const ctx: MockRequestContext = { route, url, path, method };
    for (const handler of handlers) {
      if (await handler(ctx)) {
        return;
      }
    }

    await fulfillJson(route, { data: [] }, options?.fallbackStatus ?? 200);
  });
}
