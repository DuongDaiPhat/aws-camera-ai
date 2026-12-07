// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEscalationRules } from '@/hooks/useEscalationRules';
import type { EscalationRule } from '@/lib/escalation-rules-client';
import { EscalationRulesSection } from './EscalationRulesSection';
import * as settingsBarrel from './index';

vi.mock('@/hooks/useEscalationRules', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useEscalationRules')>();
  return {
    ...actual,
    useEscalationRules: vi.fn(),
  };
});

const useRulesMock = vi.mocked(useEscalationRules);

const SAMPLE_RULE: EscalationRule = {
  id: 'r-1',
  eventType: 'FALL_DETECTED',
  tLow: 0.6,
  tHigh: 0.85,
  tWaitSeconds: 60,
  highWaitSeconds: 20,
  priority: 'P0',
  version: 1,
  isEnabled: true,
} as EscalationRule;

describe('EscalationRulesSection & settings barrel', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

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

  it('re-exports settings components from index.ts', () => {
    expect(settingsBarrel.SettingsView).toBeDefined();
    expect(settingsBarrel.EscalationRuleCard).toBeDefined();
    expect(settingsBarrel.EscalationRulesSection).toBe(EscalationRulesSection);
  });

  it('renders loading state', async () => {
    useRulesMock.mockReturnValue({
      rules: [],
      drafts: {},
      isLoading: true,
      error: null,
      reload: vi.fn(),
      updateDraft: vi.fn(),
      cancelDraft: vi.fn(),
      isDirty: () => false,
      saveRule: vi.fn(),
      savingMap: {},
      errorMap: {},
      successMap: {},
    });

    await act(async () => {
      root.render(React.createElement(EscalationRulesSection, { isAdmin: true }));
    });
    expect(host.textContent).toContain('Đang tải cấu hình quy tắc cảnh báo');
  });

  it('renders error state and triggers reload on retry click', async () => {
    const reload = vi.fn();
    useRulesMock.mockReturnValue({
      rules: [],
      drafts: {},
      isLoading: false,
      error: 'Không thể kết nối',
      reload,
      updateDraft: vi.fn(),
      cancelDraft: vi.fn(),
      isDirty: () => false,
      saveRule: vi.fn(),
      savingMap: {},
      errorMap: {},
      successMap: {},
    });

    await act(async () => {
      root.render(React.createElement(EscalationRulesSection, { isAdmin: true }));
    });
    expect(host.textContent).toContain('Không thể kết nối');
    const btn = host.querySelector('button');
    expect(btn).not.toBeNull();
    await act(async () => {
      btn!.click();
    });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('renders read-only banner for non-admin and renders rule cards', async () => {
    useRulesMock.mockReturnValue({
      rules: [SAMPLE_RULE],
      drafts: {},
      isLoading: false,
      error: null,
      reload: vi.fn(),
      updateDraft: vi.fn(),
      cancelDraft: vi.fn(),
      isDirty: () => false,
      saveRule: vi.fn(),
      savingMap: {},
      errorMap: {},
      successMap: {},
    });

    await act(async () => {
      root.render(
        React.createElement(EscalationRulesSection, {
          isAdmin: false,
          household: true,
          compact: false,
        }),
      );
    });
    expect(host.textContent).toContain('chế độ chỉ đọc');
    expect(host.textContent).toContain('Hệ thống xử lý cảnh báo như thế nào?');
  });
});
