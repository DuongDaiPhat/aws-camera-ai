// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HouseholdMember } from '@/lib/household-client';
import type { KnownFace } from '@/lib/known-faces-client';
import { apiFetch } from '@/lib/api-client';
import { KnownFaceEditor } from './KnownFaceEditor';

vi.mock('@/lib/api-client', () => ({
  apiFetch: vi.fn(),
}));

const sampleFace = {
  id: 'face-1',
  personName: 'Bà Nội',
  relationship: 'Bà',
  linkedUserId: 'viewer-1',
  recognitionStatus: 'READY',
  provider: 'REKOGNITION',
  sourceImageCount: 2,
  createdAt: '2026-03-01T10:00:00.000Z',
} as KnownFace;

const sampleMembers: HouseholdMember[] = [
  {
    id: 'admin-1',
    fullName: 'Quản trị',
    email: 'admin@example.com',
    role: 'ADMIN',
  } as HouseholdMember,
  {
    id: 'viewer-1',
    fullName: 'Người xem 1',
    email: 'v1@example.com',
    role: 'VIEWER',
  } as HouseholdMember,
  {
    id: 'viewer-2',
    fullName: 'Người xem 2',
    email: 'v2@example.com',
    role: 'VIEWER',
  } as HouseholdMember,
];

describe('KnownFaceEditor', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    vi.clearAllMocks();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('pre-fills face values, filters members to VIEWER only, and handles cancel actions', async () => {
    const onCancel = vi.fn();
    await act(async () => {
      root.render(
        <KnownFaceEditor
          face={sampleFace}
          members={sampleMembers}
          onSaved={vi.fn()}
          onCancel={onCancel}
        />,
      );
    });

    const form = host.querySelector('form')!;
    expect(form.getAttribute('aria-label')).toBe('Sửa người quen Bà Nội');
    expect((host.querySelector('input[name="name"]') as HTMLInputElement).value).toBe('Bà Nội');
    expect((host.querySelector('input[name="relationship"]') as HTMLInputElement).value).toBe('Bà');

    const select = host.querySelector('select[name="linkedUserId"]') as HTMLSelectElement;
    expect(select.value).toBe('viewer-1');
    const optionTexts = Array.from(select.options).map((o) => o.textContent);
    expect(optionTexts).toEqual([
      'Chưa liên kết',
      'Người xem 1 · v1@example.com',
      'Người xem 2 · v2@example.com',
    ]);

    await act(async () => {
      (host.querySelector('button[aria-label="Đóng"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      Array.from(host.querySelectorAll('button'))
        .find((b) => b.textContent === 'Hủy')!
        .click();
    });
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it('submits PATCH payload with null linkedUserId when cleared and shows busy state', async () => {
    let resolvePatch!: () => void;
    vi.mocked(apiFetch).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePatch = () => resolve(undefined);
        }),
    );
    const onSaved = vi.fn();
    const faceWithoutOptionals = {
      ...sampleFace,
      relationship: undefined,
      linkedUserId: undefined,
    } as KnownFace;

    await act(async () => {
      root.render(
        <KnownFaceEditor
          face={faceWithoutOptionals}
          members={sampleMembers}
          onSaved={onSaved}
          onCancel={vi.fn()}
        />,
      );
    });

    const nameInput = host.querySelector('input[name="name"]') as HTMLInputElement;
    const relInput = host.querySelector('input[name="relationship"]') as HTMLInputElement;
    nameInput.value = 'Bà Ngoại';
    relInput.value = 'Ngoại';

    const form = host.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect((host.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
    expect(nameInput.disabled).toBe(true);
    expect(apiFetch).toHaveBeenCalledWith('/known-faces/face-1', {
      method: 'PATCH',
      body: JSON.stringify({
        personName: 'Bà Ngoại',
        relationship: 'Ngoại',
        linkedUserId: null,
      }),
    });

    await act(async () => {
      resolvePatch();
    });
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect((host.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(false);
  });

  it('displays Error message and fallback error message when save fails', async () => {
    vi.mocked(apiFetch)
      .mockRejectedValueOnce(new Error('Tên bị trùng'))
      .mockRejectedValueOnce('unknown-failure');

    await act(async () => {
      root.render(
        <KnownFaceEditor
          face={sampleFace}
          members={sampleMembers}
          onSaved={vi.fn()}
          onCancel={vi.fn()}
        />,
      );
    });

    const form = host.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Tên bị trùng');

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Không lưu được người quen.');
  });
});
