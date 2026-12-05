import { browser } from 'k6/browser';
import { check, sleep } from 'k6';
import { Counter, Gauge, Rate, Trend } from 'k6/metrics';

/**
 * PERF-UI-PB-001 — Real Chromium (k6/browser) Playback (Xem lai lich su camera) & Tab-Switch Reload Performance.
 *
 * Muc tieu "vach la tim sau" tren AWS Staging (https://argusai-staging.duckdns.org):
 * 1. Mo tab "Xem lai thoi gian", tu dong chon ngay co ban ghi (hoac PLAYBACK_DATE env), do:
 *    - Thoi gian tai danh sach camera + timeline ban ghi (/playback/cameras + /recordings).
 *    - Thoi gian tai toan bo MP4 clip (/playback/cameras/:id/clip) -> Blob -> <video> loadedmetadata/canplay.
 *    - Dung luong MP4 blob da tai (MB) de xac minh khong ho tro HTTP Range streaming.
 * 2. Chuyen khoi trang Xem lai (sang Thong bao / Tong quan / Cai dat) roi quay lai 5 chu ky:
 *    - Xac minh state (cursor, playing, timeline) bi reset khi unmount <main key={activeNav}>.
 *    - Do thoi gian tai lai timeline + re-download toan bo MP4 clip moi lan quay lai tab.
 *    - Tinh tong dung luong du thua bi tai lai chi vi chuyen tab.
 */

const WEB_URL = (__ENV.WEB_URL || 'https://argusai-staging.duckdns.org').replace(/\/$/, '');
const PERF_ACCESS_TOKEN = __ENV.PERF_ACCESS_TOKEN || '';
const PLAYBACK_DATE = __ENV.PLAYBACK_DATE || '';
const SWITCH_CYCLES = Number(__ENV.SWITCH_CYCLES || 5);
const CLIP_TIMEOUT_MS = Number(__ENV.CLIP_TIMEOUT_MS || 20000);
const SUMMARY_FILE = __ENV.SUMMARY_FILE || '';

const initialTimelineMs = new Trend('ui_pb_initial_timeline_ms', true);
const initialVideoReadyMs = new Trend('ui_pb_initial_video_ready_ms', true);
const tabReturnTimelineMs = new Trend('ui_pb_tab_return_timeline_ms', true);
const tabReturnVideoReadyMs = new Trend('ui_pb_tab_return_video_ready_ms', true);
const clipDownloadMs = new Trend('ui_pb_clip_download_ms', true);
const clipDownloadBytes = new Trend('ui_pb_clip_download_bytes', false);
const redundantClipBytes = new Counter('ui_pb_redundant_clip_bytes_total');
const clipRequestCount = new Counter('ui_pb_clip_requests_total');
const unmountResetCount = new Counter('ui_pb_unmount_reset_total');
const consoleErrorCount = new Counter('ui_pb_console_errors_total');
const httpErrorCount = new Counter('ui_pb_http_errors_total');
const playbackReloadOkRate = new Rate('ui_pb_reload_ok_rate');
const detectedClipSizeMb = new Gauge('ui_pb_clip_size_mb');

export const options = {
  scenarios: {
    ui_playback_reload: {
      executor: 'shared-iterations',
      vus: 1,
      iterations: 1,
      maxDuration: '5m',
      options: {
        browser: {
          type: 'chromium',
        },
      },
    },
  },
  thresholds: {
    ui_pb_reload_ok_rate: ['rate>=0.95'],
    ui_pb_tab_return_timeline_ms: ['p(95)<=1500'],
    ui_pb_console_errors_total: ['count==0'],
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

function classifyPlaybackEndpoint(urlStr) {
  if (/\/api\/v1\/playback\/cameras\/[^/]+\/clip/i.test(urlStr)) return 'playback_clip';
  if (/\/api\/v1\/playback\/cameras\/[^/]+\/recordings/i.test(urlStr)) return 'playback_recordings';
  if (/\/api\/v1\/playback\/cameras\/[^/]+\/metadata/i.test(urlStr)) return 'playback_metadata';
  if (/\/api\/v1\/playback\/cameras(\?|$)/i.test(urlStr)) return 'playback_cameras';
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

async function readPlaybackState(page) {
  return await page.evaluate(() => {
    const pageAttr = document.querySelector('[data-page]')?.getAttribute('data-page') || '';
    const monitor = document.querySelector('[aria-label="Màn hình xem lại camera"]');
    const videos = Array.from(document.querySelectorAll('[aria-label^="Bản ghi "] video'));
    const videoStates = videos.map((v) => ({
      src: v.src ? (v.src.startsWith('blob:') ? 'blob:...' : 'other') : '',
      readyState: v.readyState,
      videoWidth: v.videoWidth,
      videoHeight: v.videoHeight,
      duration: Number.isFinite(v.duration) ? Number(v.duration.toFixed(2)) : 0,
      currentTime: Number((v.currentTime || 0).toFixed(2)),
      paused: v.paused,
    }));
    const clockEl = monitor ? monitor.querySelector('time') : null;
    const emptyText = monitor ? monitor.textContent || '' : '';
    const hasNoData =
      emptyText.includes('Không có dữ liệu trong ngày này') ||
      emptyText.includes('Chưa có camera được cấp quyền xem lại');
    const isLoadingDay = emptyText.includes('Đang tải dữ liệu trong ngày');
    const isLoadingClip =
      emptyText.includes('Đang tải hình') || emptyText.includes('Đang tải bản ghi');
    const videoReady = videoStates.some((v) => v.readyState >= 2 && v.videoWidth > 0);
    return {
      pageAttr,
      hasMonitor: Boolean(monitor),
      clockText: clockEl ? (clockEl.textContent || '').trim() : '',
      hasNoData,
      isLoadingDay,
      isLoadingClip,
      videoCount: videos.length,
      videoStates,
      videoReady,
    };
  });
}

async function readClipResourceEntries(page, sinceCount) {
  return await page.evaluate((offset) => {
    const entries = performance
      .getEntriesByType('resource')
      .filter((e) => e.name.includes('/playback/cameras/') && e.name.includes('/clip'));
    return entries.slice(offset).map((e) => ({
      durationMs: Math.round(e.duration),
      ttfbMs: Math.round(Math.max(0, e.responseStart - e.requestStart)),
      transferSize: e.transferSize || 0,
      decodedBodySize: e.decodedBodySize || 0,
      encodedBodySize: e.encodedBodySize || 0,
    }));
  }, sinceCount);
}

let customReport = {
  suite: 'PERF-UI-PB-001',
  target: WEB_URL,
  executedAt: new Date().toISOString(),
  selectedDate: null,
  initialLoad: null,
  tabSwitchCycles: [],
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
  const clipResponses = [];
  const consoleErrors = [];
  const pageErrors = [];
  const httpErrors = [];

  page.on('request', (req) => {
    const url = req.url();
    const kind = classifyPlaybackEndpoint(url);
    if (kind === 'static') return;
    if (kind === 'playback_clip') clipRequestCount.add(1);
    requests.push({ ts: Date.now(), method: req.method(), kind, url: sanitizeUrl(url) });
  });

  page.on('response', (res) => {
    const url = res.url();
    const kind = classifyPlaybackEndpoint(url);
    if (kind === 'static') return;
    const status = res.status();
    if (kind === 'playback_clip') {
      const headers = res.headers() || {};
      const cl = Number(headers['content-length'] || headers['Content-Length'] || 0);
      clipResponses.push({
        ts: Date.now(),
        status,
        contentLength: cl,
        acceptRanges: headers['accept-ranges'] || headers['Accept-Ranges'] || 'none',
        cacheControl: headers['cache-control'] || headers['Cache-Control'] || '',
      });
    }
    if (status >= 400) {
      httpErrorCount.add(1);
      if (httpErrors.length < 40) {
        httpErrors.push({ ts: Date.now(), kind, status, url: sanitizeUrl(url) });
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
    // Buoc 0: Gan session auth tren origin tinh (khong bi LoginForm xoa token)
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

    await page.goto(`${WEB_URL}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await pollUntil(
      async () =>
        await page.evaluate(() => Boolean(document.querySelector('button[data-value="playback"]'))),
      15000,
      100,
    );

    // Buoc 1: Mo trang Xem lai thoi gian & chon ngay co ban ghi
    const reqIdxBeforePb = requests.length;
    const clipEntriesBefore = (await readClipResourceEntries(page, 0)).length;
    const tPbStart = Date.now();
    await page.evaluate(() => {
      document.querySelector('button[data-value="playback"]')?.click();
    });

    await pollUntil(
      async () => {
        const st = await readPlaybackState(page);
        return st.pageAttr === 'playback' && st.hasMonitor && !st.isLoadingDay ? st : null;
      },
      12000,
      100,
    );

    // Neu ngay hom nay chua co ban ghi, quet cac ngay trong tuan hien tai (hoac PLAYBACK_DATE)
    const candidateDates = PLAYBACK_DATE
      ? [PLAYBACK_DATE]
      : ['2026-12-05', '2026-12-02', '2026-12-01', '2026-11-30'];

    let chosenDate = candidateDates[0];
    let currentSt = await readPlaybackState(page);
    if (PLAYBACK_DATE || currentSt.hasNoData) {
      for (const dateKey of candidateDates) {
        const clicked = await page.evaluate((dk) => {
          const t = document.querySelector(`time[datetime="${dk}"]`);
          const btn = t ? t.closest('button') : null;
          if (!btn) return false;
          btn.click();
          return true;
        }, dateKey);
        if (!clicked) continue;
        chosenDate = dateKey;
        const waitDay = await pollUntil(
          async () => {
            const st = await readPlaybackState(page);
            if (st.videoReady || (st.clockText && st.clockText !== '—:—:—')) return st;
            if (!st.isLoadingDay && st.hasNoData) return st;
            return null;
          },
          6000,
          120,
        );
        currentSt = waitDay.value || (await readPlaybackState(page));
        if (!currentSt.hasNoData) break;
      }
    }
    customReport.selectedDate = chosenDate;

    // Do thoi gian initial timeline + initial video clip ready (tai lai sach tren chosenDate)
    const tInitReadyStart = Date.now();
    const initWait = await pollUntil(
      async () => {
        const st = await readPlaybackState(page);
        if (st.videoReady) return { ready: true, state: st };
        if (!st.isLoadingDay && !st.isLoadingClip && st.hasNoData) {
          return { ready: false, state: st };
        }
        return null;
      },
      CLIP_TIMEOUT_MS,
      120,
    );
    const initialTimelineElapsed = Date.now() - tPbStart;
    initialTimelineMs.add(initialTimelineElapsed);
    if (initWait.value && initWait.value.ready) {
      initialVideoReadyMs.add(Date.now() - tPbStart);
    }

    const initClipEntries = await readClipResourceEntries(page, clipEntriesBefore);
    let lastClipBytes = 0;
    for (const ce of initClipEntries) {
      const sz = ce.decodedBodySize || ce.transferSize || 0;
      if (ce.durationMs > 0) clipDownloadMs.add(ce.durationMs);
      if (sz > 0) {
        clipDownloadBytes.add(sz);
        lastClipBytes = sz;
      }
    }
    if (lastClipBytes === 0 && clipResponses.length > 0) {
      lastClipBytes = clipResponses[clipResponses.length - 1].contentLength || 0;
    }
    if (lastClipBytes > 0) {
      detectedClipSizeMb.add(Number((lastClipBytes / (1024 * 1024)).toFixed(2)));
    }

    const initReqs = requests.slice(reqIdxBeforePb);
    customReport.initialLoad = {
      totalElapsedMs: Date.now() - tPbStart,
      waitAfterDatePickMs: Date.now() - tInitReadyStart,
      hasVideoReady: Boolean(initWait.value && initWait.value.ready),
      state: initWait.value ? initWait.value.state : await readPlaybackState(page),
      clipEntries: initClipEntries,
      clipResponses: clipResponses.slice(0),
      apiRequestCount: initReqs.length,
    };

    check(initWait, {
      'Playback workspace mounted': (r) => r.value !== null,
    });

    // Buoc 2: 5 chu ky chuyen tab khoi Xem lai -> quay lai Xem lai
    const awayTabs = ['events', 'dashboard', 'settings', 'cameras', 'zones'];
    for (let i = 0; i < SWITCH_CYCLES; i++) {
      const awayTab = awayTabs[i % awayTabs.length];
      const hasTab = await page.evaluate(
        (sel) => Boolean(document.querySelector(sel)),
        `button[data-value="${awayTab}"]`,
      );
      if (!hasTab) continue;

      const stateBeforeLeave = await readPlaybackState(page);
      await page.evaluate((sel) => {
        document.querySelector(sel)?.click();
      }, `button[data-value="${awayTab}"]`);
      await page.waitForTimeout(1200);

      const stateWhileAway = await readPlaybackState(page);
      const unmountedOnLeave = !stateWhileAway.hasMonitor;
      if (unmountedOnLeave) unmountResetCount.add(1);

      const reqIdxBeforeReturn = requests.length;
      const clipRespBeforeReturn = clipResponses.length;
      const clipPerfBeforeReturn = (await readClipResourceEntries(page, 0)).length;
      const tReturn = Date.now();

      await page.evaluate(() => {
        document.querySelector('button[data-value="playback"]')?.click();
      });

      const timelineReturn = await pollUntil(
        async () => {
          const st = await readPlaybackState(page);
          if (st.pageAttr === 'playback' && st.hasMonitor && !st.isLoadingDay) {
            if (st.hasNoData || (st.clockText && st.clockText !== '—:—:—')) return st;
          }
          return null;
        },
        10000,
        60,
      );
      const returnTimelineElapsed = Date.now() - tReturn;
      tabReturnTimelineMs.add(returnTimelineElapsed);

      const videoReturn = await pollUntil(
        async () => {
          const st = await readPlaybackState(page);
          if (st.videoReady) return { ready: true, state: st };
          if (!st.isLoadingDay && !st.isLoadingClip && st.hasNoData) {
            return { ready: false, state: st };
          }
          return null;
        },
        CLIP_TIMEOUT_MS,
        100,
      );
      const returnVideoElapsed = Date.now() - tReturn;
      if (videoReturn.value && videoReturn.value.ready) {
        tabReturnVideoReadyMs.add(returnVideoElapsed);
      }

      const newClipEntries = await readClipResourceEntries(page, clipPerfBeforeReturn);
      const newClipResps = clipResponses.slice(clipRespBeforeReturn);
      let cycleClipBytes = 0;
      for (const ce of newClipEntries) {
        const sz = ce.decodedBodySize || ce.transferSize || 0;
        if (ce.durationMs > 0) clipDownloadMs.add(ce.durationMs);
        if (sz > 0) {
          clipDownloadBytes.add(sz);
          cycleClipBytes += sz;
        }
      }
      if (cycleClipBytes === 0) {
        for (const cr of newClipResps) cycleClipBytes += cr.contentLength || 0;
      }
      if (cycleClipBytes > 0) redundantClipBytes.add(cycleClipBytes);

      const returnReqs = requests.slice(reqIdxBeforeReturn);
      const breakdown = {};
      for (const r of returnReqs) breakdown[r.kind] = (breakdown[r.kind] || 0) + 1;

      const cycleOk =
        timelineReturn.ok &&
        (stateBeforeLeave.hasNoData || Boolean(videoReturn.value && videoReturn.value.ready));
      playbackReloadOkRate.add(cycleOk);
      check(timelineReturn, {
        [`Return from ${awayTab} -> Playback reloaded`]: (r) => r.ok,
      });

      customReport.tabSwitchCycles.push({
        cycle: i + 1,
        awayTab,
        unmountedOnLeave,
        returnTimelineMs: returnTimelineElapsed,
        returnVideoReadyMs: returnVideoElapsed,
        videoReady: Boolean(videoReturn.value && videoReturn.value.ready),
        clockBeforeLeave: stateBeforeLeave.clockText,
        clockAfterReturn: videoReturn.value ? videoReturn.value.state.clockText : '',
        clipDownloadsTriggered: newClipResps.length,
        clipBytesRedownloaded: cycleClipBytes,
        clipEntries: newClipEntries,
        acceptRangesHeader: newClipResps[0] ? newClipResps[0].acceptRanges : 'n/a',
        apiBreakdown: breakdown,
      });
    }

    const allBreakdown = {};
    for (const r of requests) allBreakdown[r.kind] = (allBreakdown[r.kind] || 0) + 1;
    customReport.networkSummary = {
      totalPlaybackRequests: requests.length,
      breakdownByKind: allBreakdown,
      totalClipResponses: clipResponses.length,
      httpErrorCount: httpErrors.length,
      consoleErrorCount: consoleErrors.length,
      pageErrorCount: pageErrors.length,
    };
    customReport.errors = { consoleErrors, pageErrors, httpErrors };
    console.log(
      `\n===PERF_UI_PB_DETAILS_START===\n${JSON.stringify(customReport)}\n===PERF_UI_PB_DETAILS_END===\n`,
    );
  } finally {
    await page.close();
    await context.close();
  }
}

export function handleSummary(data) {
  const payload = {
    meta: {
      suite: 'PERF-UI-PB-001',
      target: WEB_URL,
      switchCycles: SWITCH_CYCLES,
      selectedDate: customReport.selectedDate,
    },
    metrics: data.metrics,
    root_group: data.root_group,
    details: customReport,
  };
  const json = JSON.stringify(payload, null, 2);
  const out = {
    stdout: `\n===PERF_UI_PB_SUMMARY_START===\n${json}\n===PERF_UI_PB_SUMMARY_END===\n`,
  };
  if (SUMMARY_FILE) {
    out[SUMMARY_FILE] = json;
  }
  return out;
}
