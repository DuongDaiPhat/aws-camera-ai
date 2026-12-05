import { browser } from 'k6/browser';
import { check, sleep } from 'k6';
import { Counter, Gauge, Rate, Trend } from 'k6/metrics';

/**
 * PERF-UI-CAM-001 — Real Chromium (k6/browser) Live Camera & Tab-Switch Reload Performance.
 *
 * Muc tieu "vach la tim sau" tren AWS Staging (https://argusai-staging.duckdns.org):
 * 1. Do thoi gian tai camera lan dau tren Dashboard (cold load -> GET /cameras -> debug-stream -> WHEP / <video>).
 * 2. Do luu luong HTTP polling nen trong 10s dung yen tren Dashboard (debug-stream 35ms, /cameras 2s, /events P0 3s, WHEP retries).
 * 3. Do thoi gian reload camera khi chuyen trang (Dashboard -> Thong bao / Camera / Cai dat / Xem lai / Khu vuc -> Dashboard):
 *    - Xac minh <main key={activeNav}> unmount toan bo DashboardOverview & goi reader.stop() + DELETE /whep.
 *    - Do thoi gian DOM mount lai, API /cameras reload, debug-stream + WebRTC WHEP reconnect / <video> playing.
 * 4. Do chuyen doi List <-> Grid trong trang Camera va dem so loi Console / PageError / HTTP 4xx-5xx.
 */

const WEB_URL = (__ENV.WEB_URL || 'https://argusai-staging.duckdns.org').replace(/\/$/, '');
const PERF_ACCESS_TOKEN = __ENV.PERF_ACCESS_TOKEN || '';
const SWITCH_CYCLES = Number(__ENV.SWITCH_CYCLES || 5);
const IDLE_AUDIT_SECONDS = Number(__ENV.IDLE_AUDIT_SECONDS || 10);
const CAMERA_SETTLE_TIMEOUT_MS = Number(__ENV.CAMERA_SETTLE_TIMEOUT_MS || 8000);
const SUMMARY_FILE = __ENV.SUMMARY_FILE || '';

const initialDashboardReadyMs = new Trend('ui_cam_initial_dashboard_ready_ms', true);
const initialCameraSettleMs = new Trend('ui_cam_initial_camera_settle_ms', true);
const tabReturnDomMs = new Trend('ui_cam_tab_return_dom_ms', true);
const tabReturnCameraReloadMs = new Trend('ui_cam_tab_return_reload_ms', true);
const tabReturnApiReqs = new Trend('ui_cam_tab_return_api_reqs', false);
const idleDebugStreamReqs = new Gauge('ui_cam_idle_debug_stream_reqs_10s');
const idleTotalApiReqs = new Gauge('ui_cam_idle_total_api_reqs_10s');
const idleReqPerSec = new Gauge('ui_cam_idle_api_req_per_sec');
const unmountDetectedCount = new Counter('ui_cam_unmount_detected_total');
const whepPostCount = new Counter('ui_cam_whep_post_total');
const whepDeleteCount = new Counter('ui_cam_whep_delete_total');
const whepErrorCount = new Counter('ui_cam_whep_error_total');
const consoleErrorCount = new Counter('ui_cam_console_errors_total');
const httpErrorCount = new Counter('ui_cam_http_errors_total');
const cameraReloadOkRate = new Rate('ui_cam_reload_ok_rate');

export const options = {
  scenarios: {
    ui_camera_reload: {
      executor: 'shared-iterations',
      vus: 1,
      iterations: 1,
      maxDuration: '4m',
      options: {
        browser: {
          type: 'chromium',
        },
      },
    },
  },
  thresholds: {
    ui_cam_reload_ok_rate: ['rate>=0.95'],
    ui_cam_tab_return_reload_ms: ['p(95)<=2000'],
    ui_cam_console_errors_total: ['count==0'],
  },
};

function sanitizeUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.searchParams.has('token')) {
      parsed.searchParams.set('token', 'REDACTED');
    }
    if (parsed.searchParams.has('X-Amz-Signature')) {
      return `${parsed.origin}${parsed.pathname}?presigned=REDACTED`;
    }
    return `${parsed.origin}${parsed.pathname}${parsed.search}`;
  } catch {
    return String(rawUrl || '').replace(/token=[^&]+/gi, 'token=REDACTED');
  }
}

function extractHost(urlStr) {
  const m = /^https?:\/\/([^/:]+)/i.exec(urlStr);
  return m ? m[1] : 'argusai-staging.duckdns.org';
}

function classifyEndpoint(urlStr) {
  if (/amazonaws\.com/i.test(urlStr)) return 's3_media';
  if (/\/api\/v1\/cameras\/[^/]+\/debug-stream/i.test(urlStr)) return 'debug_stream';
  if (/\/api\/v1\/cameras(\?|$)/i.test(urlStr)) return 'cameras_list';
  if (/\/api\/v1\/events\/stream/i.test(urlStr)) return 'events_sse';
  if (/\/api\/v1\/events\/stats/i.test(urlStr)) return 'events_stats';
  if (/\/api\/v1\/events(\?|$)/i.test(urlStr)) return 'events_list';
  if (/\/whep(\?|$|\/)/i.test(urlStr)) return 'whep';
  if (/\/api\/v1\//i.test(urlStr)) return 'other_api';
  return 'static';
}

async function pollUntil(fn, timeoutMs, intervalMs = 100) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fn();
      if (res) return { ok: true, elapsedMs: Date.now() - start, value: res };
    } catch {
      // Transient context reset during navigation
    }
    sleep(intervalMs / 1000);
  }
  try {
    const finalVal = await fn();
    return { ok: Boolean(finalVal), elapsedMs: Date.now() - start, value: finalVal };
  } catch {
    return { ok: false, elapsedMs: Date.now() - start, value: null };
  }
}

async function readCameraState(page) {
  return await page.evaluate(() => {
    const pageAttr = document.querySelector('[data-page]')?.getAttribute('data-page') || '';
    const loadingPlaceholder = Array.from(document.querySelectorAll('[role="status"]')).some((el) =>
      (el.textContent || '').includes('Đang tải camera'),
    );
    const liveContainers = Array.from(document.querySelectorAll('[data-live-camera]'));
    const streamNodes = Array.from(document.querySelectorAll('[data-stream-status]'));
    const videos = Array.from(document.querySelectorAll('[data-live-camera] video'));
    const streamStatuses = streamNodes.map((n) => n.getAttribute('data-stream-status') || '');
    const videoStates = videos.map((v) => ({
      readyState: v.readyState,
      videoWidth: v.videoWidth,
      videoHeight: v.videoHeight,
      paused: v.paused,
      currentTime: Number((v.currentTime || 0).toFixed(3)),
    }));
    const placeholders = Array.from(document.querySelectorAll('[data-live-camera] strong')).map(
      (el) => (el.textContent || '').trim(),
    );
    return {
      pageAttr,
      loadingPlaceholder,
      liveContainerCount: liveContainers.length,
      streamNodeCount: streamNodes.length,
      streamStatuses,
      videoCount: videos.length,
      videoStates,
      livePlayingCount: videoStates.filter(
        (v) => v.readyState >= 2 && v.videoWidth > 0 && !v.paused,
      ).length,
      placeholders,
    };
  });
}

let customReport = {
  suite: 'PERF-UI-CAM-001',
  target: WEB_URL,
  executedAt: new Date().toISOString(),
  initialLoad: null,
  idleAudit: null,
  tabSwitchCycles: [],
  cameraViewModeSwitch: null,
  networkSummary: null,
  errors: {
    consoleErrors: [],
    pageErrors: [],
    httpErrors: [],
  },
};

export default async function () {
  if (!PERF_ACCESS_TOKEN) {
    throw new Error(
      'Thieu PERF_ACCESS_TOKEN. Hay truyen Cognito Access Token tu https://argusai-staging.duckdns.org.',
    );
  }

  const host = extractHost(WEB_URL);
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    ignoreHTTPSErrors: false,
  });

  const page = await context.newPage();

  const requests = [];
  const consoleErrors = [];
  const pageErrors = [];
  const httpErrors = [];

  page.on('request', (req) => {
    const url = req.url();
    const kind = classifyEndpoint(url);
    if (kind === 'static') return;
    const method = req.method();
    if (kind === 'whep' && method === 'POST') whepPostCount.add(1);
    if (kind === 'whep' && method === 'DELETE') whepDeleteCount.add(1);
    requests.push({
      ts: Date.now(),
      method,
      kind,
      url: sanitizeUrl(url),
    });
  });

  page.on('response', (res) => {
    const url = res.url();
    const kind = classifyEndpoint(url);
    if (kind === 'static') return;
    const status = res.status();
    if (status >= 400) {
      httpErrorCount.add(1);
      if (kind === 'whep') whepErrorCount.add(1);
      if (httpErrors.length < 40) {
        httpErrors.push({
          ts: Date.now(),
          kind,
          status,
          url: sanitizeUrl(url),
        });
      }
    }
  });

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrorCount.add(1);
      if (consoleErrors.length < 30) {
        consoleErrors.push(String(msg.text() || '').slice(0, 240));
      }
    }
  });

  try {
    // Buoc 0: Mo 1 trang tinh cung origin (khong chay LoginForm useEffect xoa sessionStorage)
    await page.goto(`${WEB_URL}/favicon.ico`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await context.addCookies([
      {
        name: 'camerai_session',
        value: 'active',
        domain: host,
        path: '/',
        secure: WEB_URL.startsWith('https://'),
        sameSite: 'Lax',
      },
    ]);
    await page.evaluate((token) => {
      window.sessionStorage.setItem('camerai_access_token', token);
    }, PERF_ACCESS_TOKEN);

    // Buoc 1: Cold load Dashboard "/"
    const reqIndexBeforeLoad = requests.length;
    const tNavStart = Date.now();
    await page.goto(`${WEB_URL}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });

    const domReady = await pollUntil(
      async () => {
        const st = await readCameraState(page);
        if (st.pageAttr === 'dashboard' && !st.loadingPlaceholder && st.liveContainerCount > 0) {
          return st;
        }
        return null;
      },
      15000,
      100,
    );
    const dashboardReadyElapsed = Date.now() - tNavStart;
    initialDashboardReadyMs.add(dashboardReadyElapsed);

    // Cho trang thai stream on dinh (live video playing hoac settled unavailable/placeholder)
    const settleStart = Date.now();
    const initialSettle = await pollUntil(
      async () => {
        const st = await readCameraState(page);
        if (st.livePlayingCount > 0) return { settledAs: 'LIVE_VIDEO', state: st };
        if (
          st.streamStatuses.length > 0 &&
          st.streamStatuses.every((s) => s === 'live' || s === 'unavailable' || s === 'unsupported')
        ) {
          return { settledAs: 'STREAM_SETTLED', state: st };
        }
        if (
          st.liveContainerCount > 0 &&
          st.streamNodeCount === 0 &&
          st.placeholders.some(
            (p) =>
              p.includes('Chưa kết nối') ||
              p.includes('Camera đang tắt') ||
              p.includes('Chưa nhận được'),
          )
        ) {
          return { settledAs: 'OFFLINE_PLACEHOLDER', state: st };
        }
        return null;
      },
      CAMERA_SETTLE_TIMEOUT_MS,
      150,
    );
    const initialSettleTotal = Date.now() - tNavStart;
    initialCameraSettleMs.add(initialSettleTotal);

    const initialState = initialSettle.value
      ? initialSettle.value.state
      : await readCameraState(page);
    const initialReqs = requests.slice(reqIndexBeforeLoad);
    customReport.initialLoad = {
      dashboardReadyMs: dashboardReadyElapsed,
      cameraSettleTotalMs: initialSettleTotal,
      cameraSettleAfterDomMs: Date.now() - settleStart,
      settledAs: initialSettle.value ? initialSettle.value.settledAs : 'TIMEOUT_CONNECTING',
      liveContainerCount: initialState.liveContainerCount,
      streamStatuses: initialState.streamStatuses,
      livePlayingCount: initialState.livePlayingCount,
      placeholders: initialState.placeholders,
      apiRequestCount: initialReqs.length,
    };

    check(domReady, {
      'Dashboard initial camera DOM mounted': (r) => r.ok,
    });

    // Buoc 2: Idle Dashboard Polling Storm Audit (dung waitForTimeout de event listener van chay)
    const idleStartIdx = requests.length;
    const idleStartMs = Date.now();
    await page.waitForTimeout(IDLE_AUDIT_SECONDS * 1000);
    const idleElapsedSec = Math.max(1, (Date.now() - idleStartMs) / 1000);
    const idleReqs = requests.slice(idleStartIdx);
    const idleBreakdown = {};
    for (const r of idleReqs) {
      idleBreakdown[r.kind] = (idleBreakdown[r.kind] || 0) + 1;
    }
    const debugReqs10s = idleBreakdown.debug_stream || 0;
    const totalIdleApi = idleReqs.length;
    idleDebugStreamReqs.add(debugReqs10s);
    idleTotalApiReqs.add(totalIdleApi);
    idleReqPerSec.add(Number((totalIdleApi / idleElapsedSec).toFixed(2)));

    customReport.idleAudit = {
      durationSeconds: Number(idleElapsedSec.toFixed(2)),
      totalRequests: totalIdleApi,
      requestsPerSecond: Number((totalIdleApi / idleElapsedSec).toFixed(2)),
      breakdownByKind: idleBreakdown,
    };

    // Buoc 3: Chuyen tab khoi Dashboard va quay lai (5 chu ky)
    const targetTabs = ['events', 'cameras', 'settings', 'playback', 'zones'];
    for (let i = 0; i < SWITCH_CYCLES; i++) {
      const targetTab = targetTabs[i % targetTabs.length];
      const beforeLeaveIdx = requests.length;

      // Click sang tab khac
      const tabSelector = `button[data-value="${targetTab}"]`;
      const hasTab = await page.evaluate(
        (sel) => Boolean(document.querySelector(sel)),
        tabSelector,
      );
      if (!hasTab) continue;

      await page.evaluate((sel) => {
        document.querySelector(sel)?.click();
      }, tabSelector);
      await page.waitForTimeout(1500);

      // Kiem tra camera DOM co bi unmount hoan toan khi roi Dashboard khong
      const stateWhileAway = await readCameraState(page);
      const leaveReqs = requests.slice(beforeLeaveIdx);
      const whepDeletesOnLeave = leaveReqs.filter(
        (r) => r.kind === 'whep' && r.method === 'DELETE',
      ).length;
      const unmountedOnLeave = targetTab !== 'cameras' && stateWhileAway.liveContainerCount === 0;
      if (unmountedOnLeave) unmountDetectedCount.add(1);

      // Quay lai Dashboard & bam gio reload
      const beforeReturnIdx = requests.length;
      const tReturnStart = Date.now();
      await page.evaluate(() => {
        document.querySelector('button[data-value="dashboard"]')?.click();
      });

      let sawLoadingFlash = false;
      const domReturn = await pollUntil(
        async () => {
          const st = await readCameraState(page);
          if (st.loadingPlaceholder) sawLoadingFlash = true;
          if (st.pageAttr === 'dashboard' && !st.loadingPlaceholder && st.liveContainerCount > 0) {
            return st;
          }
          return null;
        },
        10000,
        50,
      );
      const returnDomElapsed = Date.now() - tReturnStart;
      tabReturnDomMs.add(returnDomElapsed);

      const settleReturn = await pollUntil(
        async () => {
          const st = await readCameraState(page);
          if (st.livePlayingCount > 0) return { settledAs: 'LIVE_VIDEO', state: st };
          if (
            st.streamStatuses.length > 0 &&
            st.streamStatuses.every(
              (s) => s === 'live' || s === 'unavailable' || s === 'unsupported',
            )
          ) {
            return { settledAs: 'STREAM_SETTLED', state: st };
          }
          if (
            st.liveContainerCount > 0 &&
            st.streamNodeCount === 0 &&
            st.placeholders.some(
              (p) =>
                p.includes('Chưa kết nối') ||
                p.includes('Camera đang tắt') ||
                p.includes('Chưa nhận được'),
            )
          ) {
            return { settledAs: 'OFFLINE_PLACEHOLDER', state: st };
          }
          return null;
        },
        CAMERA_SETTLE_TIMEOUT_MS,
        100,
      );
      const returnTotalElapsed = Date.now() - tReturnStart;
      tabReturnCameraReloadMs.add(returnTotalElapsed);

      const returnReqs = requests.slice(beforeReturnIdx);
      tabReturnApiReqs.add(returnReqs.length);
      const returnBreakdown = {};
      for (const r of returnReqs) {
        returnBreakdown[r.kind] = (returnBreakdown[r.kind] || 0) + 1;
      }

      const cycleOk = domReturn.ok;
      cameraReloadOkRate.add(cycleOk);
      check(domReturn, {
        [`Return from ${targetTab} -> Dashboard mounted`]: (r) => r.ok,
      });

      customReport.tabSwitchCycles.push({
        cycle: i + 1,
        awayTab: targetTab,
        unmountedOnLeave,
        whepDeletesOnLeave,
        sawLoadingFlash,
        returnDomMs: returnDomElapsed,
        returnCameraReloadMs: returnTotalElapsed,
        settledAs: settleReturn.value ? settleReturn.value.settledAs : 'TIMEOUT_CONNECTING',
        livePlayingCount: settleReturn.value ? settleReturn.value.state.livePlayingCount : 0,
        returnApiRequestCount: returnReqs.length,
        returnApiBreakdown: returnBreakdown,
      });
    }

    // Buoc 4: Kiem tra chuyen List <-> Grid trong trang Camera
    const hasCamerasTab = await page.evaluate(() =>
      Boolean(document.querySelector('button[data-value="cameras"]')),
    );
    if (hasCamerasTab) {
      await page.evaluate(() => {
        document.querySelector('button[data-value="cameras"]')?.click();
      });
      await page.waitForTimeout(1200);
      const hasGridBtn = await page.evaluate(() =>
        Boolean(document.querySelector('button[title*="Lưới"], button[title*="lưới"]')),
      );
      if (hasGridBtn) {
        const idxBefore = requests.length;
        const tGrid = Date.now();
        await page.evaluate(() => {
          document.querySelector('button[title*="Lưới"], button[title*="lưới"]')?.click();
        });
        await page.waitForTimeout(1500);
        const gridReqs = requests.slice(idxBefore);
        const camerasRefetched = gridReqs.filter((r) => r.kind === 'cameras_list').length;
        customReport.cameraViewModeSwitch = {
          tested: true,
          elapsedMs: Date.now() - tGrid,
          camerasApiRefetchedOnModeToggle: camerasRefetched,
          totalRequestsOnToggle: gridReqs.length,
        };
      }
    }

    // Tong hop network toan phien
    const allBreakdown = {};
    for (const r of requests) {
      allBreakdown[r.kind] = (allBreakdown[r.kind] || 0) + 1;
    }
    customReport.networkSummary = {
      totalApiAndMediaRequests: requests.length,
      breakdownByKind: allBreakdown,
      whepPosts: requests.filter((r) => r.kind === 'whep' && r.method === 'POST').length,
      whepDeletes: requests.filter((r) => r.kind === 'whep' && r.method === 'DELETE').length,
      httpErrorCount: httpErrors.length,
      consoleErrorCount: consoleErrors.length,
      pageErrorCount: pageErrors.length,
    };
    customReport.errors = {
      consoleErrors,
      pageErrors,
      httpErrors,
    };
    console.log(
      `\n===PERF_UI_CAM_DETAILS_START===\n${JSON.stringify(customReport)}\n===PERF_UI_CAM_DETAILS_END===\n`,
    );
  } finally {
    await page.close();
    await context.close();
  }
}

export function handleSummary(data) {
  const payload = {
    meta: {
      suite: 'PERF-UI-CAM-001',
      target: WEB_URL,
      switchCycles: SWITCH_CYCLES,
      idleAuditSeconds: IDLE_AUDIT_SECONDS,
    },
    metrics: data.metrics,
    root_group: data.root_group,
    details: customReport,
  };
  const json = JSON.stringify(payload, null, 2);
  const out = {
    stdout: `\n===PERF_UI_CAM_SUMMARY_START===\n${json}\n===PERF_UI_CAM_SUMMARY_END===\n`,
  };
  if (SUMMARY_FILE) {
    out[SUMMARY_FILE] = json;
  }
  return out;
}
