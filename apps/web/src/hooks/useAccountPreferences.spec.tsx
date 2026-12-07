// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAccountSettings, type AccountSettings } from '@/lib/household-client';
import type { UIEventItem } from '@/types';
import { useAccountPreferences, useNewAlertSound } from './useAccountPreferences';

vi.mock('@/lib/household-client', () => ({ getAccountSettings: vi.fn() }));

const defaults = { inAppAlerts: true, soundAlerts: true, telegramAlerts: true };
const alice: AccountSettings = {
  id: 'alice',
  email: 'alice@example.test',
  fullName: 'Alice',
  phone: null,
  role: 'CAREGIVER',
  telegramLinked: false,
  inAppAlerts: false,
  soundAlerts: true,
  telegramAlerts: false,
  authProvider: 'jwt',
};
const bob: AccountSettings = {
  ...alice,
  id: 'bob',
  email: 'bob@example.test',
  fullName: 'Bob',
  inAppAlerts: true,
  soundAlerts: false,
};
const getSettings = vi.mocked(getAccountSettings);

function pendingSettings() {
  let complete!: (settings: AccountSettings) => void;
  const promise = new Promise<AccountSettings>((resolve) => {
    complete = resolve;
  });
  return { promise, complete };
}

function dispatchUpdate() {
  window.dispatchEvent(new Event('camerai-preferences-updated'));
}

function event(
  id: string,
  status: UIEventItem['status'],
  priority: UIEventItem['priority'],
): UIEventItem {
  return {
    id,
    status,
    priority,
    eventType: 'PERSON_DETECTED',
    detectedAt: '2026-12-06T08:00:00Z',
    cameraCode: 'camera-1',
    aiTag: 'Person',
    relativeTimeText: 'now',
  };
}

function mockAudio() {
  const oscillator = {
    frequency: { value: 0 },
    connect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    onended: null as (() => void) | null,
  };
  const gain = {
    gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
    connect: vi.fn(),
  };
  const destination = {};
  const createGain = vi.fn(() => gain);
  const createOscillator = vi.fn(() => oscillator);
  const close = vi.fn(async () => undefined);

  class TestAudioContext {
    currentTime = 12;
    destination = destination;
    createOscillator = createOscillator;
    createGain = createGain;
    close = close;
  }
  vi.stubGlobal('AudioContext', TestAudioContext);
  return { oscillator, gain, destination, createOscillator, close };
}

let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  getSettings.mockReset();
  root = createRoot(document.createElement('div'));
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('useAccountPreferences', () => {
  let preferences: ReturnType<typeof useAccountPreferences>;

  function Harness({ userId }: { userId?: string }) {
    preferences = useAccountPreferences(userId);
    return null;
  }

  async function render(userId?: string) {
    await act(async () => root.render(<Harness userId={userId} />));
  }

  it('uses defaults without a user and does not subscribe to account updates', async () => {
    await render();
    await act(async () => dispatchUpdate());

    expect(preferences).toEqual(defaults);
    expect(getSettings).not.toHaveBeenCalled();
  });

  it('holds defaults until a request resolves, refreshes on update, and preserves data when refresh fails', async () => {
    const initial = pendingSettings();
    getSettings
      .mockReturnValueOnce(initial.promise)
      .mockResolvedValueOnce({ ...alice, soundAlerts: false })
      .mockRejectedValueOnce(new Error('Preferences unavailable'));

    await render('alice');
    expect(preferences).toEqual(defaults);
    const signal = getSettings.mock.calls[0][0];
    expect(signal?.aborted).toBe(false);

    await act(async () => initial.complete(alice));
    expect(preferences).toMatchObject({
      inAppAlerts: false,
      soundAlerts: true,
      telegramAlerts: false,
    });

    await act(async () => dispatchUpdate());
    expect(preferences).toMatchObject({
      inAppAlerts: false,
      soundAlerts: false,
      telegramAlerts: false,
    });
    expect(getSettings).toHaveBeenNthCalledWith(2, signal);

    await act(async () => dispatchUpdate());
    expect(preferences).toMatchObject({
      inAppAlerts: false,
      soundAlerts: false,
      telegramAlerts: false,
    });

    await act(async () => root.render(null));
    expect(signal?.aborted).toBe(true);
    await act(async () => dispatchUpdate());
    expect(getSettings).toHaveBeenCalledTimes(3);
  });

  it('does not expose the previous user’s settings during a switch or overwrite the active user with stale data', async () => {
    const stale = pendingSettings();
    const newOwner = pendingSettings();
    getSettings
      .mockResolvedValueOnce(alice)
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(newOwner.promise);

    await render('alice');
    expect(preferences.inAppAlerts).toBe(false);
    const oldSignal = getSettings.mock.calls[0][0];
    await act(async () => dispatchUpdate());

    await render('bob');
    expect(oldSignal?.aborted).toBe(true);
    expect(getSettings.mock.calls[2][0]?.aborted).toBe(false);
    expect(preferences).toEqual(defaults);

    await act(async () => newOwner.complete(bob));
    expect(preferences).toMatchObject({
      inAppAlerts: true,
      soundAlerts: false,
      telegramAlerts: false,
    });
    await act(async () => stale.complete(alice));
    expect(preferences).toMatchObject({
      inAppAlerts: true,
      soundAlerts: false,
      telegramAlerts: false,
    });

    await render();
    expect(preferences).toEqual(defaults);
  });
});

describe('useNewAlertSound', () => {
  const existing = event('existing', 'NOTIFIED', 'P1');
  const urgent = event('new', 'ESCALATED', 'P2');

  function Harness(props: { events: UIEventItem[]; enabled: boolean; userId?: string }) {
    useNewAlertSound(props.events, props.enabled, props.userId);
    return null;
  }

  async function render(events: UIEventItem[], enabled = true, userId = 'alice') {
    await act(async () =>
      root.render(<Harness events={events} enabled={enabled} userId={userId} />),
    );
  }

  it('uses the first snapshot and the first non-empty list after an empty snapshot as baselines', async () => {
    const { createOscillator } = mockAudio();
    await render([existing]);
    await render([]);
    await render([urgent]);

    expect(createOscillator).not.toHaveBeenCalled();
  });

  it('ignores repeated IDs, ineligible statuses and P3 alerts', async () => {
    const { createOscillator } = mockAudio();
    await render([existing]);
    await render([
      { ...existing, status: 'ESCALATED' },
      event('not-yet-notified', 'DETECTED', 'P0'),
      event('low-priority', 'NOTIFIED', 'P3'),
    ]);

    expect(createOscillator).not.toHaveBeenCalled();
  });

  it('tracks baseline changes when disabled and when the signed-in user changes', async () => {
    const { createOscillator } = mockAudio();
    await render([existing]);
    await render([existing, urgent], false);
    await render([existing, urgent], true);
    await render([event('bob-existing', 'NOTIFIED', 'P1')], true, 'bob');

    expect(createOscillator).not.toHaveBeenCalled();
  });

  it('keeps rendering if Web Audio is unavailable', async () => {
    vi.stubGlobal('AudioContext', undefined);
    await render([existing]);

    await expect(render([existing, urgent])).resolves.toBeUndefined();
  });

  it.each(['NOTIFIED', 'ESCALATED'] as const)(
    'plays a single 660 Hz beep for new %s events with priority P0–P2',
    async (status) => {
      const { oscillator, gain, destination, createOscillator, close } = mockAudio();
      await render([existing]);
      await render([existing, event('first', status, 'P0'), event('second', status, 'P2')]);

      expect(createOscillator).toHaveBeenCalledOnce();
      expect(oscillator.frequency.value).toBe(660);
      expect(gain.gain.setValueAtTime).toHaveBeenCalledWith(0.06, 12);
      expect(gain.gain.exponentialRampToValueAtTime).toHaveBeenCalledWith(0.001, 12.2);
      expect(oscillator.connect).toHaveBeenCalledWith(gain);
      expect(gain.connect).toHaveBeenCalledWith(destination);
      expect(oscillator.start).toHaveBeenCalledOnce();
      expect(oscillator.stop).toHaveBeenCalledWith(12.2);
      expect(oscillator.onended).toBeTypeOf('function');
      oscillator.onended?.();
      expect(close).toHaveBeenCalledOnce();
    },
  );

  it('closes active audio on cleanup and handles a rejected close', async () => {
    const { close } = mockAudio();
    close.mockRejectedValueOnce(new Error('Audio context is already closed'));
    await render([existing]);
    await render([existing, urgent]);

    await act(async () => root.render(null));

    expect(close).toHaveBeenCalledOnce();
  });
});
