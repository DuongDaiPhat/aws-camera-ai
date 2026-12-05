'use client';

import { useEffect, useRef, useState } from 'react';
import type { UIEventItem } from '@/types';
import { fetchPendingCriticalEvents } from '@/lib/events-client';
import {
  canInterruptCriticalAlert,
  criticalAlertDeadline,
  isMandatoryFireAlert,
  nextMandatoryFire,
  nextUnreviewedFire,
  reconcileFireReceipts,
  rememberFireAttention,
} from '@/lib/fire-alerts';
import {
  claimFireAttention,
  fireAttentionStorageKey,
  readFireReceipts,
  saveFireReceipts,
} from '@/lib/fire-attention-storage';
import { FIRE_ATTENTION_POLL_MS, FIRE_ATTENTION_SSE_RECONCILE_MS } from '@/lib/fire-ui-config';

function usePendingFireEvents(userId: string | undefined, token: string, streamConnected: boolean) {
  const [data, setData] = useState<{ userId: string; events: UIEventItem[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const streamConnectedRef = useRef(streamConnected);
  const rescheduleRef = useRef<(() => void) | null>(null);
  streamConnectedRef.current = streamConnected;

  useEffect(() => {
    if (!userId) return;
    const owner = userId;
    let mounted = true;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function clearTimer(): void {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    }

    function scheduleNext(): void {
      clearTimer();
      if (!mounted || document.hidden) return;
      const delayMs = streamConnectedRef.current
        ? FIRE_ATTENTION_SSE_RECONCILE_MS
        : FIRE_ATTENTION_POLL_MS;
      timer = setTimeout(() => void load(), delayMs);
    }

    async function load(): Promise<void> {
      clearTimer();
      if (!mounted || inFlight || document.hidden) return;
      inFlight = true;
      try {
        const events = await fetchPendingCriticalEvents();
        if (mounted) {
          setData({ userId: owner, events });
          setError(null);
        }
      } catch {
        if (mounted) setError('Chưa đồng bộ được danh sách cảnh báo khẩn cấp.');
      } finally {
        inFlight = false;
        if (mounted) scheduleNext();
      }
    }

    const onVisibilityChange = () => {
      if (document.hidden) {
        clearTimer();
      } else {
        void load();
      }
    };

    rescheduleRef.current = () => {
      if (!mounted || inFlight || document.hidden) return;
      scheduleNext();
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    void load();

    return () => {
      mounted = false;
      rescheduleRef.current = null;
      clearTimer();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [userId, token]);

  useEffect(() => {
    rescheduleRef.current?.();
  }, [streamConnected]);

  return { events: data?.userId === userId ? data?.events : null, error };
}

const CLOCK_SKEW_WAKE_WINDOW_MS = 10000;

const EVENT_STATUS_RANK: Record<UIEventItem['status'], number> = {
  DETECTED: 0,
  AI_FAILED: 1,
  LOGGED_ONLY: 2,
  NOTIFIED: 3,
  ESCALATED: 4,
  RESOLVED: 5,
  CLOSED: 5,
};

function eventProgressRank(event: UIEventItem): number {
  if (event.isFalseAlarm) return 6;
  return EVENT_STATUS_RANK[event.status] ?? 0;
}

function mergeEventSnapshot(polled: UIEventItem, live: UIEventItem): UIEventItem {
  const polledRank = eventProgressRank(polled);
  const liveRank = eventProgressRank(live);
  if (liveRank < polledRank) {
    return {
      ...live,
      ...polled,
      thumbnailUrl: polled.thumbnailUrl ?? live.thumbnailUrl,
      confidence: polled.confidence ?? live.confidence,
      escalationDeadlineAt: polled.escalationDeadlineAt ?? live.escalationDeadlineAt,
    };
  }
  return {
    ...polled,
    ...live,
    thumbnailUrl: live.thumbnailUrl ?? polled.thumbnailUrl,
    confidence: live.confidence ?? polled.confidence,
    escalationDeadlineAt: live.escalationDeadlineAt ?? polled.escalationDeadlineAt,
  };
}

function mergeCriticalSources(
  liveEvents: UIEventItem[],
  pendingEvents: UIEventItem[] | null | undefined,
  hasPendingError: boolean,
): UIEventItem[] {
  if (hasPendingError || !pendingEvents) return [...liveEvents];
  const merged = new Map<string, UIEventItem>();
  for (const item of pendingEvents) merged.set(item.id, item);
  for (const item of liveEvents) {
    const existing = merged.get(item.id);
    merged.set(item.id, existing ? mergeEventSnapshot(existing, item) : item);
  }
  return Array.from(merged.values());
}

function nextWakeTime(event: UIEventItem | null, source: UIEventItem[], now: number): number {
  let wakeAt = event ? (criticalAlertDeadline(event) ?? Infinity) : Infinity;
  for (const item of source) {
    if (item.priority !== 'P0') continue;
    const detectedAt = Date.parse(item.detectedAt);
    if (
      Number.isFinite(detectedAt) &&
      detectedAt > now &&
      detectedAt <= now + CLOCK_SKEW_WAKE_WINDOW_MS
    ) {
      wakeAt = Math.min(wakeAt, detectedAt);
    }
  }
  return wakeAt;
}

function useAttentionClock(event: UIEventItem | null, source: UIEventItem[]) {
  const [now, setNow] = useState(Date.now);
  const wakeAt = nextWakeTime(event, source, now);
  useEffect(() => {
    if (!Number.isFinite(wakeAt)) return;
    const delay = Math.min(FIRE_ATTENTION_POLL_MS, Math.max(1, wakeAt - Date.now()));
    const timer = setTimeout(() => setNow(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [wakeAt, now]);
  return now;
}

function useReceiptSync(
  userId: string | undefined,
  setRevision: (update: (value: number) => number) => void,
) {
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (userId && event.key === fireAttentionStorageKey(userId))
        setRevision((value) => value + 1);
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [userId, setRevision]);
}

export function useFireAttention(
  events: UIEventItem[],
  userId: string | undefined,
  canCloseEmergency = true,
  streamConnected = false,
) {
  const [revision, setRevision] = useState(0);
  useReceiptSync(userId, setRevision);
  const token = `${revision}:${events.map((item) => `${item.id}:${item.status}:${Number(Boolean(item.isFalseAlarm))}`).join('|')}`;
  const pending = usePendingFireEvents(userId, token, streamConnected);
  const [current, setCurrent] = useState<{ userId: string; event: UIEventItem } | null>(null);
  const currentRef = useRef(current);
  const [storageError, setStorageError] = useState<string | null>(null);
  const active = current?.userId === userId ? (current?.event ?? null) : null;
  const source = mergeCriticalSources(events, pending.events, Boolean(pending.error));
  const now = useAttentionClock(active, source);
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    const claim = () => {
      if (cancelled) return;
      const at = Date.now();
      const stored = readFireReceipts(userId);
      let receipts = reconcileFireReceipts(source, stored.receipts, at);
      const previous = currentRef.current?.userId === userId ? currentRef.current.event : null;
      const latest = source.find((item) => item.id === previous?.id);
      const keepMandatory =
        latest &&
        isMandatoryFireAlert(latest, canCloseEmergency) &&
        canInterruptCriticalAlert(latest, at)
          ? latest
          : null;
      const mandatory = keepMandatory ?? nextMandatoryFire(source, at, canCloseEmergency);
      const event =
        mandatory ??
        (latest && canInterruptCriticalAlert(latest, at)
          ? latest
          : nextUnreviewedFire(source, receipts, at));
      if (event && !isMandatoryFireAlert(event, canCloseEmergency)) {
        receipts = rememberFireAttention(source, event, receipts, at);
      }
      setStorageError(saveFireReceipts(userId, receipts) ?? stored.warning);
      currentRef.current = event ? { userId, event } : null;
      setCurrent(currentRef.current);
    };
    void claimFireAttention(userId, claim).catch(() => {
      claim();
      setStorageError('Chưa đồng bộ được trạng thái cảnh báo giữa các thẻ trình duyệt.');
    });
    return () => {
      cancelled = true;
    };
  }, [events, pending.events, pending.error, userId, now, revision, canCloseEmergency]);
  const visibleEvent = active && canInterruptCriticalAlert(active) ? active : null;
  return {
    event: visibleEvent,
    isMandatory: Boolean(visibleEvent && isMandatoryFireAlert(visibleEvent, canCloseEmergency)),
    error: pending.error ?? storageError,
    retry: () => setRevision((value) => value + 1),
    review: (eventId: string) => {
      if (currentRef.current?.event.id !== eventId) return;
      if (isMandatoryFireAlert(currentRef.current.event, canCloseEmergency)) {
        setRevision((value) => value + 1);
        return;
      }
      currentRef.current = null;
      setCurrent(null);
      setRevision((value) => value + 1);
    },
  };
}
