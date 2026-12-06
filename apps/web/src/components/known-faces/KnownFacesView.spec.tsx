// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetch } from '@/lib/api-client';
import { getHousehold, type Household, type HouseholdMember } from '@/lib/household-client';
import {
  deleteKnownFace,
  listKnownFaces,
  registerKnownFace,
  type KnownFace,
} from '@/lib/known-faces-client';
import { KnownFacesView } from './KnownFacesView';

vi.mock('@/lib/api-client', () => ({
  apiFetch: vi.fn(),
}));

vi.mock('@/lib/household-client', () => ({
  getHousehold: vi.fn(),
}));

vi.mock('@/lib/known-faces-client', async (original) => {
  const actual = await original<typeof import('@/lib/known-faces-client')>();
  return {
    ...actual,
    listKnownFaces: vi.fn(),
    deleteKnownFace: vi.fn(),
    registerKnownFace: vi.fn(),
  };
});

function makeFace(index: number, overrides: Partial<KnownFace> = {}): KnownFace {
  return {
    id: `face-${index}`,
    personName: `Người ${index}`,
    relationship: index % 2 === 0 ? 'Con' : '',
    recognitionStatus: index % 2 === 0 ? 'READY' : 'SYNC_PENDING',
    provider: 'REKOGNITION',
    sourceImageCount: index,
    createdAt: '2026-03-01T10:00:00.000Z',
    ...overrides,
  } as KnownFace;
}

const viewerMember: HouseholdMember = {
  id: 'v1',
  fullName: 'Viewer',
  email: 'v@test.com',
  role: 'VIEWER',
} as HouseholdMember;

describe('KnownFacesView', () => {
  let host: HTMLDivElement;
  let root: Root;
  let resizeCallbacks: ResizeObserverCallback[];
  let origShowModal: (() => void) | undefined;
  let origClose: (() => void) | undefined;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    vi.clearAllMocks();
    resizeCallbacks = [];
    origShowModal = HTMLDialogElement.prototype.showModal;
    origClose = HTMLDialogElement.prototype.close;
    HTMLDialogElement.prototype.showModal = function showModal() {
      this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function close() {
      this.removeAttribute('open');
    };
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: ResizeObserverCallback) {
          resizeCallbacks.push(cb);
        }
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => 'blob:preview'),
      revokeObjectURL: vi.fn(),
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    HTMLDialogElement.prototype.showModal = origShowModal!;
    HTMLDialogElement.prototype.close = origClose!;
    vi.unstubAllGlobals();
  });

  it('loads faces for viewer without fetching household or showing admin controls', async () => {
    vi.mocked(listKnownFaces).mockResolvedValue({
      data: [
        makeFace(1, { personName: 'An', relationship: undefined, sourceImageCount: undefined }),
        makeFace(2, { personName: 'Bình', relationship: 'Anh', recognitionStatus: 'READY' }),
      ],
    });

    await act(async () => {
      root.render(<KnownFacesView isAdmin={false} />);
    });

    const gridArea = host.querySelector('[style*="--face-card-height"]') as HTMLDivElement;
    Object.defineProperty(gridArea, 'clientWidth', { value: 700, configurable: true });
    Object.defineProperty(gridArea, 'clientHeight', { value: 380, configurable: true });
    await act(async () => {
      for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
    });

    expect(getHousehold).not.toHaveBeenCalled();
    expect(host.textContent).toContain('2 hồ sơ');
    expect(host.textContent).toContain('An');
    expect(host.textContent).toContain('Chưa ghi quan hệ');
    expect(host.textContent).toContain('0 ảnh');
    expect(host.textContent).toContain('Đang chờ đồng bộ');
    expect(host.textContent).toContain('Sẵn sàng nhận diện');
    expect(host.textContent).not.toContain('Thêm mới');
    expect(host.querySelector('button[aria-label^="Xóa "]')).toBeNull();
  });

  it('shows loading, empty state, and error states for listKnownFaces and getHousehold', async () => {
    let resolveFaces!: (val: { data: KnownFace[] }) => void;
    vi.mocked(listKnownFaces)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFaces = resolve;
          }),
      )
      .mockRejectedValueOnce(new Error('Mất kết nối'))
      .mockRejectedValueOnce('string-failure')
      .mockResolvedValueOnce({ data: [] });

    vi.mocked(getHousehold)
      .mockRejectedValueOnce(new Error('Không tải được household'))
      .mockRejectedValueOnce('household-non-error');

    await act(async () => {
      root.render(<KnownFacesView isAdmin={true} />);
    });

    expect(host.textContent).toContain('Đang tải danh sách…');
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Không tải được household');

    await act(async () => {
      resolveFaces({ data: [] });
    });
    expect(host.textContent).toContain('Hãy tải lại để thử lại.');

    const reloadBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Tải lại'),
    )!;
    await act(async () => {
      reloadBtn.click();
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Mất kết nối');

    await act(async () => {
      reloadBtn.click();
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Không tải được danh sách.');

    await act(async () => {
      reloadBtn.click();
    });
    expect(host.textContent).toContain('Chưa có hồ sơ nào.');
  });

  it('computes grid pagination from ResizeObserver dimensions and navigates pages', async () => {
    const manyFaces = Array.from({ length: 10 }, (_, i) => makeFace(i + 1));
    vi.mocked(listKnownFaces).mockResolvedValue({ data: manyFaces });
    vi.mocked(getHousehold).mockResolvedValue({ members: [viewerMember] } as Household);

    await act(async () => {
      root.render(<KnownFacesView isAdmin={true} />);
    });

    // Simulate desktop grid size (width 700 -> 3 cols, height 380 -> 2 rows => pageSize 6)
    const gridArea = host.querySelector('[style*="--face-card-height"]') as HTMLDivElement;
    Object.defineProperty(gridArea, 'clientWidth', { value: 700, configurable: true });
    Object.defineProperty(gridArea, 'clientHeight', { value: 380, configurable: true });
    await act(async () => {
      for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
    });

    expect(host.textContent).toContain('Trang 1/2');
    expect(host.querySelectorAll('li')).toHaveLength(6);

    const prevBtn = host.querySelector('button[aria-label="Trang trước"]') as HTMLButtonElement;
    const nextBtn = host.querySelector('button[aria-label="Trang sau"]') as HTMLButtonElement;
    expect(prevBtn.disabled).toBe(true);
    expect(nextBtn.disabled).toBe(false);

    await act(async () => {
      nextBtn.click();
    });
    expect(host.textContent).toContain('Trang 2/2');
    expect(host.querySelectorAll('li')).toHaveLength(4);
    expect(nextBtn.disabled).toBe(true);

    await act(async () => {
      prevBtn.click();
    });
    expect(host.textContent).toContain('Trang 1/2');
  });

  it('supports adding and editing faces via dialogs and sets appropriate notices', async () => {
    const face1 = makeFace(1, { personName: 'Cúc' });
    vi.mocked(listKnownFaces).mockResolvedValue({ data: [face1] });
    vi.mocked(getHousehold).mockResolvedValue({ members: [viewerMember] } as Household);
    vi.mocked(registerKnownFace)
      .mockResolvedValueOnce(makeFace(2, { recognitionStatus: 'READY' }))
      .mockResolvedValueOnce(makeFace(3, { recognitionStatus: 'SYNC_PENDING' }));
    vi.mocked(apiFetch).mockResolvedValue(undefined);

    await act(async () => {
      root.render(<KnownFacesView isAdmin={true} />);
    });

    // Open Add dialog and create READY face
    await act(async () => {
      Array.from(host.querySelectorAll('button'))
        .find((b) => b.textContent?.includes('Thêm mới'))!
        .click();
    });
    const formDialog = host.querySelectorAll('dialog')[0] as HTMLDialogElement;
    expect(formDialog.hasAttribute('open')).toBe(true);

    const addForm = formDialog.querySelector('form')!;
    const nameInput = addForm.querySelector('input:not([type="file"])') as HTMLInputElement;
    const fileInput = addForm.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        nameInput,
        'Lan',
      );
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      Object.defineProperty(fileInput, 'files', {
        value: [new File(['1'], 'lan.jpg', { type: 'image/jpeg' })],
        configurable: true,
      });
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      addForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('[role="status"]')?.textContent).toBe(
      'Đã đăng ký, sẵn sàng nhận diện.',
    );

    // Open Add dialog and create SYNC_PENDING face
    await act(async () => {
      Array.from(host.querySelectorAll('button'))
        .find((b) => b.textContent?.includes('Thêm mới'))!
        .click();
    });
    const addForm2 = formDialog.querySelector('form')!;
    const nameInput2 = addForm2.querySelector('input:not([type="file"])') as HTMLInputElement;
    const fileInput2 = addForm2.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        nameInput2,
        'Mai',
      );
      nameInput2.dispatchEvent(new Event('input', { bubbles: true }));
      Object.defineProperty(fileInput2, 'files', {
        value: [new File(['1'], 'mai.jpg', { type: 'image/jpeg' })],
        configurable: true,
      });
      fileInput2.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      addForm2.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('[role="status"]')?.textContent).toBe(
      'Đã đăng ký, đang chờ đồng bộ nhận diện.',
    );

    // Open Edit dialog and save
    await act(async () => {
      (
        host.querySelector(
          'button[aria-label="Sửa / Liên kết Viewer cho Cúc"]',
        ) as HTMLButtonElement
      ).click();
    });
    const editForm = formDialog.querySelector('form')!;
    await act(async () => {
      editForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('[role="status"]')?.textContent).toBe('Đã cập nhật thông tin.');
  });

  it('supports delete confirmation dialog: permanent delete, sync pending, error, and cancel guard', async () => {
    const face = makeFace(1, { personName: 'Hùng' });
    vi.mocked(listKnownFaces).mockResolvedValue({ data: [face] });
    vi.mocked(getHousehold).mockResolvedValue({ members: [] } as unknown as Household);

    let rejectPending!: (err: unknown) => void;
    vi.mocked(deleteKnownFace)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ recognitionStatus: 'SYNC_PENDING' })
      .mockRejectedValueOnce(new Error('Xóa thất bại'))
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectPending = reject;
          }),
      );

    await act(async () => {
      root.render(<KnownFacesView isAdmin={true} />);
    });

    const deleteDialog = host.querySelectorAll('dialog')[1] as HTMLDialogElement;
    const openDelete = () =>
      (host.querySelector('button[aria-label="Xóa Hùng"]') as HTMLButtonElement).click();

    // 1. Permanent delete (204 -> undefined)
    await act(async () => openDelete());
    expect(deleteDialog.hasAttribute('open')).toBe(true);
    await act(async () => {
      Array.from(deleteDialog.querySelectorAll('button'))
        .find((b) => b.textContent === 'Xóa vĩnh viễn')!
        .click();
    });
    expect(host.querySelector('[role="status"]')?.textContent).toBe(
      'Đã xóa vĩnh viễn dữ liệu khuôn mặt.',
    );

    // 2. Sync pending delete (202)
    await act(async () => openDelete());
    await act(async () => {
      Array.from(deleteDialog.querySelectorAll('button'))
        .find((b) => b.textContent === 'Xóa vĩnh viễn')!
        .click();
    });
    expect(host.querySelector('[role="status"]')?.textContent).toBe(
      'Đã xóa khỏi danh sách. Dữ liệu nhận diện đang chờ đồng bộ.',
    );

    // 3. Delete error + cancel while idle
    await act(async () => openDelete());
    await act(async () => {
      Array.from(deleteDialog.querySelectorAll('button'))
        .find((b) => b.textContent === 'Xóa vĩnh viễn')!
        .click();
    });
    expect(deleteDialog.querySelector('[role="alert"]')?.textContent).toBe('Xóa thất bại');
    await act(async () => {
      deleteDialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    });
    expect(deleteDialog.hasAttribute('open')).toBe(false);

    // 4. Prevent cancel event while busy and fallback error on non-Error rejection
    await act(async () => openDelete());
    await act(async () => {
      Array.from(deleteDialog.querySelectorAll('button'))
        .find((b) => b.textContent === 'Xóa vĩnh viễn')!
        .click();
    });
    const busyCancel = new Event('cancel', { cancelable: true });
    await act(async () => {
      deleteDialog.dispatchEvent(busyCancel);
    });
    expect(busyCancel.defaultPrevented).toBe(true);

    await act(async () => {
      rejectPending('non-error');
    });
    expect(deleteDialog.querySelector('[role="alert"]')?.textContent).toBe('Không xóa được.');
    await act(async () => {
      Array.from(deleteDialog.querySelectorAll('button'))
        .find((b) => b.textContent === 'Hủy')!
        .click();
    });
    expect(deleteDialog.hasAttribute('open')).toBe(false);
  });

  it('aborts pending listKnownFaces and getHousehold requests on unmount', async () => {
    let listSignal!: AbortSignal;
    let householdSignal!: AbortSignal;
    vi.mocked(listKnownFaces).mockImplementation((signal) => {
      listSignal = signal!;
      return new Promise(() => {});
    });
    vi.mocked(getHousehold).mockImplementation((signal) => {
      householdSignal = signal!;
      return new Promise(() => {});
    });

    await act(async () => {
      root.render(<KnownFacesView isAdmin={true} />);
    });
    expect(listSignal.aborted).toBe(false);
    expect(householdSignal.aborted).toBe(false);

    await act(async () => root.unmount());
    expect(listSignal.aborted).toBe(true);
    expect(householdSignal.aborted).toBe(true);
  });
});
