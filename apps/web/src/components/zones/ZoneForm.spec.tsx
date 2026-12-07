// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ZoneDraft } from './zone-editor.types';
import { ZoneForm } from './ZoneForm';

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function setSelectValue(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  setter?.call(select, value);
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

const baseDraft: ZoneDraft = {
  id: null,
  name: 'Cửa sổ',
  slug: 'cua_so',
  zoneType: 'RESTRICTED',
  polygon: [
    [0.1, 0.1],
    [0.8, 0.1],
    [0.5, 0.8],
  ],
  minDwellSeconds: 5,
  activeFrom: null,
  activeTo: null,
  isEnabled: true,
};

describe('ZoneForm', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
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

  it('handles field updates and all-day toggle for new draft, then submits', async () => {
    const onChange = vi.fn();
    const onSave = vi.fn();

    await act(async () => {
      root.render(
        <ZoneForm
          draft={baseDraft}
          isSaving={false}
          polygonError={null}
          onChange={onChange}
          onSave={onSave}
        />,
      );
    });

    const inputs = Array.from(host.querySelectorAll('input'));
    const select = host.querySelector('select') as HTMLSelectElement;
    // inputs: 0 name, 1 slug, 2 minDwellSeconds, 3 all-day checkbox
    expect(inputs[1]?.readOnly).toBe(false);

    await act(async () => {
      setInputValue(inputs[0]!, 'Cửa mới');
      setInputValue(inputs[1]!, 'cua_moi');
      setSelectValue(select, 'REST_AREA');
      setInputValue(inputs[2]!, '12');
      inputs[3]?.click();
    });

    expect(onChange).toHaveBeenCalledWith({ name: 'Cửa mới' });
    expect(onChange).toHaveBeenCalledWith({ slug: 'cua_moi' });
    expect(onChange).toHaveBeenCalledWith({ zoneType: 'REST_AREA' });
    expect(onChange).toHaveBeenCalledWith({ minDwellSeconds: 12 });
    expect(onChange).toHaveBeenCalledWith({ activeFrom: '06:00', activeTo: '22:00' });

    const form = host.querySelector('form') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('handles scheduled inputs, edit-only fields, polygonError, isSaving, and onDelete', async () => {
    const onChange = vi.fn();
    const onDelete = vi.fn();

    await act(async () => {
      root.render(
        <ZoneForm
          draft={{
            ...baseDraft,
            id: 'zone-1',
            activeFrom: '07:00',
            activeTo: '19:00',
            isEnabled: true,
          }}
          isSaving={false}
          polygonError="Polygon lỗi"
          onChange={onChange}
          onSave={vi.fn()}
          onDelete={onDelete}
        />,
      );
    });

    const inputs = Array.from(host.querySelectorAll('input'));
    expect(inputs[1]?.readOnly).toBe(true);
    // inputs: 0 name, 1 slug, 2 dwell, 3 all-day, 4 time from, 5 time to, 6 isEnabled
    expect(host.querySelectorAll('input[type="time"]')).toHaveLength(2);
    expect(host.textContent).toContain('Polygon lỗi');

    const buttons = Array.from(host.querySelectorAll('button'));
    const deleteBtn = buttons.find((btn) => btn.textContent?.includes('Xóa vùng'));
    const submitBtn = buttons.find((btn) => btn.type === 'submit');
    expect(submitBtn?.disabled).toBe(true);

    await act(async () => {
      setInputValue(inputs[4]!, '08:00');
      setInputValue(inputs[5]!, '20:00');
      inputs[3]?.click(); // toggle all-day ON
      inputs[6]?.click(); // toggle isEnabled
      deleteBtn?.click();
    });

    expect(onChange).toHaveBeenCalledWith({ activeFrom: '08:00' });
    expect(onChange).toHaveBeenCalledWith({ activeTo: '20:00' });
    expect(onChange).toHaveBeenCalledWith({ activeFrom: null, activeTo: null });
    expect(onChange).toHaveBeenCalledWith({ isEnabled: false });
    expect(onDelete).toHaveBeenCalledTimes(1);

    // Null fallback for scheduled activeFrom / activeTo and isSaving state
    await act(async () => {
      root.render(
        <ZoneForm
          draft={{
            ...baseDraft,
            id: 'zone-1',
            activeFrom: null,
            activeTo: '19:00',
          }}
          isSaving={true}
          polygonError={null}
          onChange={onChange}
          onSave={vi.fn()}
        />,
      );
    });
    const busySubmit = host.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(busySubmit.disabled).toBe(true);
    expect(busySubmit.textContent).toContain('Đang lưu…');
  });
});
