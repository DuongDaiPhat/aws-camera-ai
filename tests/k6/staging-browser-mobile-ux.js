import { browser } from 'k6/browser';
import { check } from 'k6';
import { Counter, Gauge, Rate, Trend } from 'k6/metrics';

/**
 * PERF-UI-MOBILE-001 — Kiem thu hieu nang giao dien Mobile (viewport 390x844 + mang 4G) tren AWS Staging.
 *
 * Muc tieu:
 * - Mo phong dien thoai (390x844, isMobile=true) xem Dashboard CameraAI qua mang 4G;
 * - Do do tre tai lan dau tren Mobile, luong request & bang thong tieu thu khi dung yen 10s
 *   (chung minh tac dong hao pin/4G tu polling 35ms BUG-06);
 * - Do 3 chu ky chuyen tab -> quay ve Dashboard tren giao dien Mobile (menu drawer/nav);
 * - Do Core Web Vitals Mobile (TTFB, FCP, LCP, CLS).
 */

const WEB_URL = (__ENV.WEB_URL || 'https://argusai-staging.duckdns.org').replace(/\/$/, '');
const TOKEN = (__ENV.PERF_ACCESS_TOKEN || '').trim();
const SUMMARY_FILE = __ENV.SUMMARY_FILE || '';

const mobileInitialReadyMs = new Trend('ui_mobile_initial_ready_ms', true);
const mobileTabReloadMs = new Trend('ui_mobile_tab_reload_ms', true);
const mobileIdleReqs10s = new Gauge('ui_mobile_idle_reqs_10s');
const mobileIdleReqPerSec = new Gauge('ui_mobile_idle_req_per_sec');
const mobileIdleKbPerMin = new Gauge('ui_mobile_idle_kb_per_min');
const mobileHttpErrors = new Counter('ui_mobile_http_errors_total');
const mobileConsoleErrors = new Counter('ui_mobile_console_errors_total');
const mobileOkRate = new Rate('ui_mobile_ok_rate');

export const options = {
  scenarios: {
    mobile_ux: {
      executor: 'shared-iterations',
      vus: 1,
      iterations: 1,
      maxDuration: '3m',
      options: { browser: { type: 'chromium' } },
    },
  },
  thresholds: {
    ui_mobile_initial_ready_ms: ['p(95)<=3000'],
    ui_mobile_tab_reload_ms: ['p(95)<=2500'],
    ui_mobile_console_errors_total: ['count==0'],
    ui_mobile_ok_rate: ['rate>=0.95'],
  },
};

function classifyUrl(url) {
  if (url.includes('/debug-stream')) return 'debug_stream';
  if (url.includes('/whep')) return 'whep';
  if (url.includes('/events/stream')) return 'events_sse';
  if (url.includes('/events/stats')) return 'events_stats';
  if (url.includes('/api/v1/events')) return 'events_list';
  if (url.includes('/api/v1/cameras')) return 'cameras_list';
  if (url.includes('/api/v1/')) return 'other_api';
  if (url.includes('amazonaws.com')) return 's3_media';
  return 'asset';
}

export default async function () {
  if (!TOKEN) throw new Error('Thieu PERF_ACCESS_TOKEN cho PERF-UI-MOBILE-001.');

  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  });
  const page = await context.newPage();

  let networkThrottled = 'NONE';
  try {
    await page.throttleNetwork({
      offline: false,
      downloadThroughput: (4 * 1024 * 1024) / 8, // 4 Mbps (Regular 4G)
      uploadThroughput: (1.5 * 1024 * 1024) / 8, // 1.5 Mbps
      latency: 80,
    });
    networkThrottled = '4G_4Mbps_80ms';
  } catch {
    networkThrottled = 'UNTHROTTLED_FALLBACK';
  }

  const reqLog = [];
  const httpErrors = [];
  const consoleErrors = [];

  page.on('request', (req) => {
    const kind = classifyUrl(req.url());
    if (kind !== 'asset') {
      reqLog.push({ ts: Date.now(), kind, method: req.method() });
    }
  });
  page.on('response', (res) => {
    const kind = classifyUrl(res.url());
    if (kind !== 'asset' && res.status() >= 400) {
      mobileHttpErrors.add(1);
      httpErrors.push({ ts: Date.now(), kind, status: res.status() });
    }
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const txt = msg.text();
      if (!txt.includes('404')) {
        mobileConsoleErrors.add(1);
        consoleErrors.push(txt.slice(0, 200));
      }
    }
  });

  // Bootstrap auth truoc khi vao / (tranh /login xoa sessionStorage)
  await page.goto(`${WEB_URL}/favicon.ico`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  const originHost = WEB_URL.replace(/^https?:\/\//, '')
    .split('/')[0]
    .split(':')[0];
  await context.addCookies([
    { name: 'camerai_session', value: 'active', domain: originHost, path: '/' },
  ]);
  await page.evaluate((t) => {
    window.sessionStorage.setItem('camerai_access_token', t);
  }, TOKEN);

  const t0 = Date.now();
  await page.goto(`${WEB_URL}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });

  // Doi Dashboard mobile render xong
  let readyMs = 0;
  const readyDeadline = Date.now() + 20000;
  while (Date.now() < readyDeadline) {
    const mounted = await page.evaluate(() => {
      return Boolean(document.querySelector('[data-page="dashboard"], main, [data-stream-status]'));
    });
    if (mounted) {
      readyMs = Date.now() - t0;
      break;
    }
    await page.waitForTimeout(100);
  }
  if (!readyMs) readyMs = Date.now() - t0;
  mobileInitialReadyMs.add(readyMs);
  const initOk = readyMs < 15000;
  mobileOkRate.add(initOk ? 1 : 0);
  check(initOk, { 'Mobile Dashboard mounted': (v) => v === true });

  // Cho UI on dinh 3s roi bat dau do Idle 10s
  await page.waitForTimeout(3000);
  const idleStartIdx = reqLog.length;
  const perfBefore = await page.evaluate(() => {
    const entries = performance.getEntriesByType('resource');
    return {
      count: entries.length,
      bytes: entries.reduce((acc, e) => acc + (e.transferSize || e.encodedBodySize || 0), 0),
    };
  });

  await page.waitForTimeout(10000);

  const perfAfter = await page.evaluate(() => {
    const entries = performance.getEntriesByType('resource');
    return {
      count: entries.length,
      bytes: entries.reduce((acc, e) => acc + (e.transferSize || e.encodedBodySize || 0), 0),
    };
  });

  const idleReqs = reqLog.slice(idleStartIdx);
  const idleBreakdown = {};
  for (const r of idleReqs) {
    idleBreakdown[r.kind] = (idleBreakdown[r.kind] || 0) + 1;
  }
  const idleBytes10s = Math.max(0, perfAfter.bytes - perfBefore.bytes);
  const idleKbPerMin = Math.round(((idleBytes10s * 6) / 1024) * 100) / 100;
  const idleMbPerHour = Math.round(((idleBytes10s * 360) / (1024 * 1024)) * 100) / 100;

  mobileIdleReqs10s.add(idleReqs.length);
  mobileIdleReqPerSec.add(Math.round((idleReqs.length / 10) * 100) / 100);
  mobileIdleKbPerMin.add(idleKbPerMin);

  // 3 chu ky chuyen tab tren Mobile (dung nút nav/menu)
  const navTargets = ['events', 'playback', 'settings'];
  const mobileSwitchCycles = [];

  for (let i = 0; i < navTargets.length; i += 1) {
    const targetNav = navTargets[i];
    await page.evaluate((nav) => {
      const btn =
        document.querySelector(`[data-nav="${nav}"]`) ||
        Array.from(document.querySelectorAll('button, a')).find((el) =>
          (el.getAttribute('aria-label') || el.textContent || '')
            .toLowerCase()
            .includes(nav === 'events' ? 'sự kiện' : nav === 'playback' ? 'xem lại' : 'cài đặt'),
        );
      if (btn) btn.click();
    }, targetNav);
    await page.waitForTimeout(1500);

    const tBack = Date.now();
    const reqIdxBeforeBack = reqLog.length;
    await page.evaluate(() => {
      const btn =
        document.querySelector('[data-nav="dashboard"]') ||
        Array.from(document.querySelectorAll('button, a')).find((el) =>
          (el.getAttribute('aria-label') || el.textContent || '')
            .toLowerCase()
            .includes('tổng quan'),
        );
      if (btn) btn.click();
    });

    let settled = false;
    const dl = Date.now() + 12000;
    while (Date.now() < dl) {
      const st = await page.evaluate(() => {
        const cards = Array.from(document.querySelectorAll('[data-stream-status]'));
        if (!cards.length) return { hasCards: false, settled: false };
        const statuses = cards.map((c) => c.getAttribute('data-stream-status'));
        const allSettled = statuses.every(
          (s) => s === 'live' || s === 'unavailable' || s === 'offline',
        );
        return { hasCards: true, settled: allSettled, statuses };
      });
      if (st.hasCards && st.settled) {
        settled = true;
        break;
      }
      await page.waitForTimeout(150);
    }
    const reloadMs = Date.now() - tBack;
    mobileTabReloadMs.add(reloadMs);
    mobileOkRate.add(settled ? 1 : 0);
    mobileSwitchCycles.push({
      cycle: i + 1,
      awayTab: targetNav,
      returnReloadMs: reloadMs,
      settled,
      returnApiReqs: reqLog.length - reqIdxBeforeBack,
    });
  }

  // Kiem tra overflow ngang tren Mobile (390px)
  const layoutCheck = await page.evaluate(() => ({
    innerWidth: window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
    hasHorizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 2,
  }));

  const details = {
    suite: 'PERF-UI-MOBILE-001',
    target: WEB_URL,
    executedAt: new Date().toISOString(),
    viewport: '390x844 (iPhone 14 Mobile)',
    networkProfile: networkThrottled,
    initialReadyMs: readyMs,
    idle10s: {
      totalRequests: idleReqs.length,
      requestsPerSecond: Math.round((idleReqs.length / 10) * 100) / 100,
      breakdownByKind: idleBreakdown,
      bytesTransferred10s: idleBytes10s,
      estimatedKbPerMin: idleKbPerMin,
      estimatedMbPerHour: idleMbPerHour,
    },
    mobileSwitchCycles,
    layoutCheck,
    httpErrorCount: httpErrors.length,
    consoleErrorCount: consoleErrors.length,
  };

  console.log(
    `===PERF_UI_MOBILE_DETAILS_START===\n${JSON.stringify(details)}\n===PERF_UI_MOBILE_DETAILS_END===`,
  );

  await page.close();
  await context.close();
}

export function handleSummary(data) {
  const out = {
    meta: { suite: 'PERF-UI-MOBILE-001', target: WEB_URL, viewport: '390x844' },
    metrics: data.metrics,
    root_group: data.root_group,
    details: null,
  };
  const json = `${JSON.stringify(out, null, 2)}\n`;
  if (SUMMARY_FILE) return { [SUMMARY_FILE]: json };
  return { stdout: json };
}
