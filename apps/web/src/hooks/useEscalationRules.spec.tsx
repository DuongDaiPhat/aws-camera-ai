// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api-client';
import {
  fetchEscalationRules,
  updateEscalationThresholds,
  type EscalationRule,
} from '@/lib/escalation-rules-client';
import { toRuleDraft, useEscalationRules } from './useEscalationRules';

vi.mock('@/lib/escalation-rules-client', () => ({
  fetchEscalationRules: vi.fn(),
  updateEscalationThresholds: vi.fn(),
}));

const fetchMock = vi.mocked(fetchEscalationRules);
const updateMock = vi.mocked(updateEscalationThresholds);

const FALL_RULE: EscalationRule = {
  id: 'r-1',
  eventType: 'FALL_DETECTED',
  tLow: 0.6,
  tHigh: 0.85,
  tWaitSeconds: 60,
  highWaitSeconds: 20,
  priority: 'P0',
  version: 2,
  isEnabled: true,
} as EscalationRule;

const PERSON_RULE: EscalationRule = {
  ...FALL_RULE,
  id: 'r-2',
  eventType: 'PERSON_DETECTED',
} as EscalationRule;

describe('useEscalationRules', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let latest: ReturnType<typeof useEscalationRules>;

  function Harness({ household = false }: { household?: boolean }) {
    latest = useEscalationRules(household);
    return null;
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('toRuleDraft normalizes nullable fields', () => {
    expect(
      toRuleDraft({
        ...FALL_RULE,
        tLow: undefined as unknown as null,
        tHigh: undefined as unknown as null,
        highWaitSeconds: undefined,
      }),
    ).toEqual({
      tLow: null,
      tHigh: null,
      tWaitSeconds: 60,
      highWaitSeconds: null,
    });
  });

  it('loads rules, filters PERSON_DETECTED, tracks dirty drafts, cancels and saves', async () => {
    fetchMock.mockResolvedValueOnce([FALL_RULE, PERSON_RULE]);
    await act(async () => {
      root.render(React.createElement(Harness, { household: true }));
    });

    expect(fetchMock).toHaveBeenCalledWith(true);
    expect(latest.isLoading).toBe(false);
    expect(latest.rules).toHaveLength(1);
    expect(latest.isDirty('FALL_DETECTED')).toBe(false);
    expect(latest.isDirty('UNKNOWN')).toBe(false);

    await act(async () => {
      latest.updateDraft('FALL_DETECTED', 'tWaitSeconds', 90);
    });
    expect(latest.isDirty('FALL_DETECTED')).toBe(true);

    await act(async () => {
      latest.cancelDraft('FALL_DETECTED');
      latest.cancelDraft('MISSING');
    });
    expect(latest.isDirty('FALL_DETECTED')).toBe(false);

    await act(async () => {
      latest.updateDraft('FALL_DETECTED', 'tWaitSeconds', 75);
    });
    const updated = { ...FALL_RULE, tWaitSeconds: 75, version: 3 };
    updateMock.mockResolvedValueOnce(updated);

    await act(async () => {
      await latest.saveRule('FALL_DETECTED');
      await latest.saveRule('MISSING');
    });
    expect(latest.rules[0].version).toBe(3);
    expect(latest.successMap.FALL_DETECTED).toContain('v3');
    expect(latest.isDirty('FALL_DETECTED')).toBe(false);
  });

  it('handles ApiError (409 conflict & generic) and network errors on load and save', async () => {
    fetchMock.mockRejectedValueOnce(new ApiError(403, 'FORBIDDEN', 'Forbidden'));
    await act(async () => {
      root.render(React.createElement(Harness));
    });
    expect(latest.error).toBe('Forbidden');

    fetchMock.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      await latest.reload();
    });
    expect(latest.error).toContain('Lỗi kết nối');

    fetchMock.mockResolvedValueOnce([FALL_RULE]);
    await act(async () => {
      await latest.reload();
    });

    // 409 conflict
    updateMock.mockRejectedValueOnce(new ApiError(409, 'CONFLICT', 'Conflict'));
    await act(async () => {
      await latest.saveRule('FALL_DETECTED');
    });
    expect(latest.errorMap.FALL_DETECTED).toContain('thay đổi bởi người khác');

    // 400 ApiError
    updateMock.mockRejectedValueOnce(new ApiError(400, 'BAD_REQUEST', 'Invalid tLow'));
    await act(async () => {
      await latest.saveRule('FALL_DETECTED');
    });
    expect(latest.errorMap.FALL_DETECTED).toBe('Invalid tLow');

    // Non-ApiError
    updateMock.mockRejectedValueOnce(new Error('network'));
    await act(async () => {
      await latest.saveRule('FALL_DETECTED');
    });
    expect(latest.errorMap.FALL_DETECTED).toContain('Lỗi kết nối máy chủ');
  });
});
