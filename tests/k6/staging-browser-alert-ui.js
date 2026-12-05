import { browser } from 'k6/browser';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * PERF-UI-ALERT-001 — Real Chromium (k6/browser) Notification Bell, Inbox & Alert Detail UX Performance.
 *
 * Muc tieu "vach la tim sau" tren AWS Staging (https://argusai-staging.duckdns.org):
 * 1. Do thoi gian mo chuong thong bao (NotificationBell popover) va hien thi danh sach canh bao.
 * 2. Do thoi gian chuyen sang tab "Thong bao" (NotificationInbox / EventHistory), chuyen bo loc
 *    va mo EventDetailModal + tai anh bang chung S3 presigned (naturalWidth > 0).
 * 3. Kiem tra ket noi SSE /api/v1/events/stream trong trinh duyet that (khong bi rot/401/loop reconnect)
 *    va dem tan suat polling P0 (/events?notificationState=pending&priority=P0) trong 10s.
 */

const WEB_URL = (__ENV.WEB_URL || 'https://argusai-staging.duckdns.org').replace(/\/$/, '');
const PERF_ACCESS_TOKEN = __ENV.PERF_ACCESS_TOKEN || '';
const SUMMARY_FILE = __ENV.SUMMARY_FILE || '';

const bellOpenMs = new Trend('ui_alert_bell_open_ms', true);
const fireModalMs = new Trend('ui_alert_fire_modal_ms', true);
const inboxOpenMs = new Trend('ui_alert_inbox_open_ms', true);
const detailModalMs = new Trend('ui_alert_detail_modal_ms', true);
const evidenceImgMs = new Trend('ui_alert_evidence_img_ms', true);
const consoleErrorCount = new Counter('ui_alert_console_errors_total');
const httpErrorCount = new Counter('ui_alert_http_errors_total');
const uiAlertOkRate = new Rate('ui_alert_ok_rate');

export const options = {
  scenarios: {
    ui_alert_ux: {
      executor: 'shared-iterations',
      vus: 1,
      iterations: 1,
      maxDuration: '3m',
      options: {
        browser: {
          type: 'chromium',
        },
      },
    },
  },
  thresholds: {
    ui_alert_ok_rate: ['rate>=0.95'],
    ui_alert_bell_open_ms: ['p(95)<=1000'],
    ui_alert_detail_modal_ms: ['p(95)<=2500'],
    ui_alert_console_errors_total: ['count==0'],
  },
};

function sanitizeUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.searchParams.has('token')) parsed.searchParams.set('token', 'REDACTED');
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

async function pollUntil(fn, timeoutMs, intervalMs = 80) {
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

let customReport = {
  suite: 'PERF-UI-ALERT-001',
  target: WEB_URL,
  executedAt: new Date().toISOString(),
  sseCheck: null,
  bellCheck: null,
  inboxCheck: null,
  detailModalCheck: null,
  errors: { consoleErrors: [], pageErrors: [], httpErrors: [] },
};

export default async function () {
  if (!PERF_ACCESS_TOKEN) {
    throw new Error('Thieu PERF_ACCESS_TOKEN cho PERF-UI-ALERT-001.');
  }

  const host = extractHost(WEB_URL);
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    ignoreHTTPSErrors: false,
  });
  const page = await context.newPage();

  const sseRequests = [];
  const p0PollRequests = [];
  const consoleErrors = [];
  const pageErrors = [];
  const httpErrors = [];

  page.on('request', (req) => {
    const url = req.url();
    if (url.includes('/api/v1/events/stream')) {
      sseRequests.push({ ts: Date.now(), url: sanitizeUrl(url) });
    } else if (url.includes('/api/v1/events?') && url.includes('priority=P0')) {
      p0PollRequests.push({ ts: Date.now(), url: sanitizeUrl(url) });
    }
  });

  page.on('response', (res) => {
    const url = res.url();
    const status = res.status();
    if (status >= 400 && (url.includes('/api/v1/') || url.includes('amazonaws.com'))) {
      httpErrorCount.add(1);
      if (httpErrors.length < 30) {
        httpErrors.push({ ts: Date.now(), status, url: sanitizeUrl(url) });
      }
    }
  });

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrorCount.add(1);
      if (consoleErrors.length < 30) consoleErrors.push(String(msg.text() || '').slice(0, 240));
    }
  });

  try {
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
    const tPageStart = Date.now();
    await pollUntil(
      async () =>
        await page.evaluate(() => {
          const btn = document.querySelector('button[aria-label="Thông báo mới nhất"]');
          const hydrated = Boolean(document.querySelector('[data-page="dashboard"]'));
          return Boolean(btn && hydrated);
        }),
      15000,
      100,
    );
    await page.waitForTimeout(1500);

    // Kiem tra co canh bao chay P0 khan cap (FireAttention alertdialog) dang khoa giao dien khong
    const fireDialogInfo = await page.evaluate(() => {
      const alertDlg = document.querySelector('[role="alertdialog"]');
      const bellBtn = document.querySelector('button[aria-label="Thông báo mới nhất"]');
      if (!alertDlg) {
        return {
          active: false,
          bellDisabled: Boolean(bellBtn && bellBtn.disabled),
        };
      }
      const title = alertDlg.querySelector('#fire-attention-title')?.textContent?.trim() || '';
      const imgs = Array.from(alertDlg.querySelectorAll('img'));
      return {
        active: true,
        bellDisabled: Boolean(bellBtn && bellBtn.disabled),
        title,
        imgCount: imgs.length,
        loadedImgCount: imgs.filter((i) => i.complete && i.naturalWidth > 0).length,
      };
    });

    if (fireDialogInfo.active) {
      const fireElapsed = Date.now() - tPageStart;
      fireModalMs.add(fireElapsed);
      uiAlertOkRate.add(true);
      customReport.bellCheck = {
        elapsedMs: 0,
        ok: true,
        skippedReason: 'MANDATORY_P0_FIRE_ATTENTION_ACTIVE',
        fireAttention: fireDialogInfo,
      };
      // Bam "Kiem tra & xu ly ngay" de mo EventDetailModal va do anh bang chung S3 (khong mutate DB)
      const tDetail = Date.now();
      const clickedInspect = await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('[role="alertdialog"] button'));
        const inspectBtn = btns.find((b) => /Kiểm tra/i.test(b.textContent || ''));
        if (inspectBtn) {
          inspectBtn.click();
          return true;
        }
        return false;
      });
      if (clickedInspect) {
        const modalReady = await pollUntil(
          async () =>
            await page.evaluate(() => {
              const dlg = document.querySelector('[role="dialog"]');
              if (!dlg) return null;
              const imgs = Array.from(dlg.querySelectorAll('img'));
              return {
                textLen: (dlg.textContent || '').trim().length,
                imgCount: imgs.length,
                loadedImgCount: imgs.filter((img) => img.complete && img.naturalWidth > 0).length,
                brokenImgCount: imgs.filter((img) => img.complete && img.naturalWidth === 0).length,
              };
            }),
          8000,
          80,
        );
        const modalElapsed = Date.now() - tDetail;
        detailModalMs.add(modalElapsed);
        uiAlertOkRate.add(modalReady.ok);
        check(modalReady, { 'Fire EventDetailModal opened': (r) => r.ok });
        const imgWait = await pollUntil(
          async () =>
            await page.evaluate(() => {
              const dlg = document.querySelector('[role="dialog"]');
              const imgs = dlg ? Array.from(dlg.querySelectorAll('img')) : [];
              if (!imgs.length) return null;
              if (!imgs.every((img) => img.complete)) return null;
              return {
                imgCount: imgs.length,
                loadedImgCount: imgs.filter((img) => img.naturalWidth > 0).length,
                brokenImgCount: imgs.filter((img) => img.naturalWidth === 0).length,
              };
            }),
          6000,
          100,
        );
        if (imgWait.ok) evidenceImgMs.add(Date.now() - tDetail);
        customReport.detailModalCheck = {
          opened: modalReady.ok,
          via: 'FireAttention.inspect',
          modalElapsedMs: modalElapsed,
          evidenceElapsedMs: imgWait.ok ? Date.now() - tDetail : null,
          imageState: imgWait.value || modalReady.value,
        };
      }
      customReport.inboxCheck = {
        elapsedMs: 0,
        ok: true,
        skippedReason: 'MANDATORY_P0_FIRE_ATTENTION_LOCKS_WORKSPACE',
      };
    } else {
      // 1. Kiem tra NotificationBell popover
      const tBell = Date.now();
      await page.evaluate(() => {
        document.querySelector('button[aria-label="Thông báo mới nhất"]')?.click();
      });
      const bellPop = await pollUntil(
        async () =>
          await page.evaluate(() => {
            const dlg = document.querySelector('[role="dialog"][aria-label="Thông báo mới nhất"]');
            if (!dlg) return null;
            const items = dlg.querySelectorAll('li button');
            const loading = (dlg.textContent || '').includes('Đang tải thông báo');
            if (loading) return null;
            return {
              itemCount: items.length,
              hasEmptyText: (dlg.textContent || '').includes('Không có thông báo mới'),
              badgeText:
                document.querySelector('button[aria-label="Thông báo mới nhất"] span')
                  ?.textContent || '',
            };
          }),
        8000,
        60,
      );
      const bellElapsed = Date.now() - tBell;
      bellOpenMs.add(bellElapsed);
      uiAlertOkRate.add(bellPop.ok);
      check(bellPop, { 'NotificationBell popover loaded': (r) => r.ok });
      customReport.bellCheck = {
        elapsedMs: bellElapsed,
        ok: bellPop.ok,
        details: bellPop.value,
      };

      // Dong popover
      await page.evaluate(() => {
        document.querySelector('button[aria-label="Đóng thông báo"]')?.click();
      });
      await page.waitForTimeout(300);

      // 2. Mo trang Thong bao (events) va do tai danh sach
      const tInbox = Date.now();
      await page.evaluate(() => {
        document.querySelector('button[data-value="events"]')?.click();
      });
      const inboxReady = await pollUntil(
        async () =>
          await page.evaluate(() => {
            const pageAttr = document.querySelector('[data-page]')?.getAttribute('data-page');
            if (pageAttr !== 'events') return null;
            const busy = document.querySelector('main [aria-busy="true"]');
            if (busy) return null;
            const rows = document.querySelectorAll('main li button [data-type]');
            const mainText = document.querySelector('main')?.textContent || '';
            const emptyToday = mainText.includes('Hôm nay chưa có thông báo');
            if (rows.length > 0 || emptyToday) {
              return {
                eventRowsToday: rows.length,
                emptyToday,
                hasHeading: mainText.includes('Thông báo'),
              };
            }
            return null;
          }),
        12000,
        80,
      );
      const inboxElapsed = Date.now() - tInbox;
      inboxOpenMs.add(inboxElapsed);
      uiAlertOkRate.add(inboxReady.ok);
      check(inboxReady, { 'Notification inbox loaded': (r) => r.ok });
      customReport.inboxCheck = {
        elapsedMs: inboxElapsed,
        ok: inboxReady.ok,
        details: inboxReady.value,
      };

      if (inboxReady.value && inboxReady.value.eventRowsToday === 0) {
        await page.evaluate(() => {
          const btns = Array.from(document.querySelectorAll('main button'));
          const histBtn = btns.find((b) => /Lịch sử|trước hôm nay/i.test(b.textContent || ''));
          histBtn?.click();
        });
        await pollUntil(
          async () =>
            await page.evaluate(
              () => document.querySelectorAll('main li button [data-type]').length > 0,
            ),
          8000,
          100,
        );
      }

      // 3. Mo chi tiet 1 su kien that dau tien va do EventDetailModal + anh S3
      const tDetail = Date.now();
      const clickedDetail = await page.evaluate(() => {
        const iconSpan = document.querySelector('main li button [data-type]');
        const rowBtn = iconSpan ? iconSpan.closest('button') : null;
        if (rowBtn) {
          rowBtn.click();
          return true;
        }
        return false;
      });

      if (clickedDetail) {
        const modalReady = await pollUntil(
          async () =>
            await page.evaluate(() => {
              const dlg = document.querySelector('[role="dialog"]');
              if (!dlg) return null;
              const imgs = Array.from(dlg.querySelectorAll('img'));
              const loadedImgs = imgs.filter((img) => img.complete && img.naturalWidth > 0);
              const brokenImgs = imgs.filter((img) => img.complete && img.naturalWidth === 0);
              return {
                textLen: (dlg.textContent || '').trim().length,
                imgCount: imgs.length,
                loadedImgCount: loadedImgs.length,
                brokenImgCount: brokenImgs.length,
              };
            }),
          8000,
          80,
        );
        const modalElapsed = Date.now() - tDetail;
        detailModalMs.add(modalElapsed);
        if (modalReady.value && modalReady.value.imgCount > 0) {
          const imgWait = await pollUntil(
            async () =>
              await page.evaluate(() => {
                const dlg = document.querySelector('[role="dialog"]');
                const imgs = dlg ? Array.from(dlg.querySelectorAll('img')) : [];
                const done = imgs.every((img) => img.complete);
                if (!done) return null;
                return {
                  imgCount: imgs.length,
                  loadedImgCount: imgs.filter((img) => img.naturalWidth > 0).length,
                  brokenImgCount: imgs.filter((img) => img.naturalWidth === 0).length,
                };
              }),
            6000,
            100,
          );
          evidenceImgMs.add(Date.now() - tDetail);
          customReport.detailModalCheck = {
            opened: true,
            via: 'NotificationInbox.row',
            modalElapsedMs: modalElapsed,
            evidenceElapsedMs: Date.now() - tDetail,
            imageState: imgWait.value,
          };
        } else {
          customReport.detailModalCheck = {
            opened: true,
            via: 'NotificationInbox.row',
            modalElapsedMs: modalElapsed,
            evidenceElapsedMs: null,
            imageState: modalReady.value,
          };
        }
      } else {
        customReport.detailModalCheck = { opened: false };
      }
    }

    // 4. Doi them 9s de dem polling P0 (FIRE_ATTENTION_POLL_MS = 3000ms) & SSE reconnect
    const p0Start = p0PollRequests.length;
    await page.waitForTimeout(9000);
    customReport.sseCheck = {
      sseConnectionsOpened: sseRequests.length,
      p0PollRequestsIn9s: p0PollRequests.length - p0Start,
      totalP0PollRequests: p0PollRequests.length,
    };
    customReport.errors = { consoleErrors, pageErrors, httpErrors };
    console.log(
      `\n===PERF_UI_ALERT_DETAILS_START===\n${JSON.stringify(customReport)}\n===PERF_UI_ALERT_DETAILS_END===\n`,
    );
  } finally {
    await page.close();
    await context.close();
  }
}

export function handleSummary(data) {
  const payload = {
    meta: {
      suite: 'PERF-UI-ALERT-001',
      target: WEB_URL,
    },
    metrics: data.metrics,
    root_group: data.root_group,
    details: customReport,
  };
  const json = JSON.stringify(payload, null, 2);
  const out = {
    stdout: `\n===PERF_UI_ALERT_SUMMARY_START===\n${json}\n===PERF_UI_ALERT_SUMMARY_END===\n`,
  };
  if (SUMMARY_FILE) {
    out[SUMMARY_FILE] = json;
  }
  return out;
}
