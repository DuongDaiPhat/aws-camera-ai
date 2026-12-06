// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Camera } from '@/types';
import { CameraAreas } from './CameraAreas';
import { useCameraOrder } from '@/hooks/useCameraOrder';
import type { LiveStreamStatus } from '@/components/cameras/live/camera-reader';

let playbackStatus: LiveStreamStatus = 'connecting';

vi.mock('@/lib/cameras-client', () => ({
  fetchCameraSnapshot: vi.fn(async (cameraId) => ({ cameraId, url: '/snapshot.jpg' })),
}));

vi.mock('@/components/cameras/LiveCameraViewport', () => ({
  LiveCameraViewport: ({
    camera,
    onStatusChange,
  }: {
    camera: Camera;
    onStatusChange?: (status: LiveStreamStatus) => void;
  }) => {
    React.useEffect(() => {
      onStatusChange?.(playbackStatus);
    }, [onStatusChange, playbackStatus]);
    return <span data-live-camera={camera.id} />;
  },
}));
const cameras = Array.from(
  { length: 6 },
  (_, i) =>
    ({
      id: `cam-${i + 1}`,
      name: `Camera ${i + 1}`,
      isEnabled: true,
      runtimeStatus: 'ONLINE',
    }) as Camera,
);
const toggle = vi.fn(async () => true);
let root: Root;
let host: HTMLDivElement;
function Harness({
  userId = 'a',
  admin = true,
  blocked = false,
}: {
  userId?: string;
  admin?: boolean;
  blocked?: boolean;
}) {
  const { ordered, save } = useCameraOrder(cameras, userId);
  return (
    <CameraAreas
      cameras={ordered}
      onSaveOrder={save}
      onSelect={() => {}}
      isLoading={false}
      isAdmin={admin}
      blocked={blocked}
      toggleLoadingMap={{}}
      onToggle={toggle}
    />
  );
}
beforeEach(() => {
  playbackStatus = 'connecting';
  localStorage.clear();
  toggle.mockClear();
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

it('shows lightweight snapshots in the panel and verifies playback in the dialog', async () => {
  await act(async () => root.render(<Harness />));
  expect(host.querySelectorAll('[data-online=true]')).toHaveLength(0);
  expect(host.querySelectorAll('img[src="/snapshot.jpg"]')).toHaveLength(4);
  expect(host.querySelectorAll('[data-live-camera]')).toHaveLength(0);
  await click('Xem tất cả');
  expect(dialog().textContent).not.toContain('Trực tuyến');
  playbackStatus = 'live';
  await act(async () => root.render(<Harness />));
  expect(dialog().querySelectorAll('[data-online=true]')).toHaveLength(6);
  playbackStatus = 'unavailable';
  await act(async () => root.render(<Harness />));
  expect(dialog().querySelectorAll('[data-online=true]')).toHaveLength(0);
  expect(dialog().textContent).toContain('Chưa có tín hiệu');
  playbackStatus = 'unsupported';
  await act(async () => root.render(<Harness />));
  expect(dialog().textContent).toContain('Chưa hỗ trợ xem trực tiếp');
  expect(dialog().querySelectorAll('[data-online=true]')).toHaveLength(0);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
const dialog = () => document.querySelector('[role="dialog"]')!;
const button = (name: string, scope: ParentNode = document) =>
  Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find(
    (b) => b.getAttribute('aria-label') === name || b.textContent === name,
  )!;
const click = async (name: string, scope: ParentNode = document) => {
  await act(async () => button(name, scope).click());
};
const names = (scope: ParentNode) =>
  Array.from(scope.querySelectorAll('[aria-label^="Xem Camera"]')).map((e) =>
    e.getAttribute('aria-label'),
  );
describe('camera area manager', () => {
  it('limits the outer panel to four, pages and opens all cameras in a separate dialog', async () => {
    await act(async () => root.render(<Harness />));
    expect(names(host)).toHaveLength(4);
    expect(button('Chỉnh sửa thứ tự', host)).toBeUndefined();
    await click('Trang camera sau');
    expect(names(host)).toEqual(['Xem Camera 5', 'Xem Camera 6']);
    await click('Xem tất cả');
    expect(names(dialog())).toHaveLength(6);
    expect(dialog().querySelectorAll('[role="switch"]')).toHaveLength(6);
    await click('Bật tắt Camera 1', dialog());
    expect(toggle).toHaveBeenCalledWith('cam-1', false);
    await click('Đóng tất cả camera');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
  it('moves numeric priorities, persists per account and cancels drafts', async () => {
    await act(async () => root.render(<Harness />));
    await click('Xem tất cả');
    await click('Chỉnh sửa thứ tự', dialog());
    const input = dialog().querySelector<HTMLInputElement>('[aria-label="Ưu tiên Camera 6"]')!;
    await act(async () => {
      input.value = '1';
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(names(dialog())[0]).toBe('Xem Camera 6');
    await click('Lưu thứ tự', dialog());
    await click('Đóng tất cả camera');
    expect(names(host)[0]).toBe('Xem Camera 6');
    expect(JSON.parse(localStorage.getItem('cameraai.dashboard.camera-order.a')!)[0]).toBe('cam-6');
    await act(async () => root.render(<Harness userId="b" />));
    expect(names(host)[0]).toBe('Xem Camera 1');
    await act(async () => root.render(<Harness />));
    expect(names(host)[0]).toBe('Xem Camera 6');
    await click('Xem tất cả');
    await click('Chỉnh sửa thứ tự', dialog());
    await click('Đưa Camera 5 lên trước', dialog());
    await click('Hủy', dialog());
    expect(names(dialog())[0]).toBe('Xem Camera 6');
  });
  it('allows personal drag ordering but hides Viewer power controls and closes during a critical alert', async () => {
    await act(async () => root.render(<Harness admin={false} />));
    await click('Xem tất cả');
    expect(dialog().querySelectorAll('[role="switch"]')).toHaveLength(0);
    expect(dialog().textContent).toContain('Đang bật');
    expect(dialog().textContent).not.toContain('Bật / tắt nguồn phát');
    expect(toggle).not.toHaveBeenCalled();
    await click('Chỉnh sửa thứ tự', dialog());
    const cards = dialog().querySelectorAll('[draggable="true"]');
    const data = { effectAllowed: '', dropEffect: '', setData: vi.fn(), getData: () => 'cam-6' };
    const drag = (type: string) => {
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(e, 'dataTransfer', { value: data });
      return e;
    };
    await act(async () => cards[5]!.dispatchEvent(drag('dragstart')));
    await act(async () => cards[0]!.dispatchEvent(drag('drop')));
    expect(names(dialog())[0]).toBe('Xem Camera 6');
    await click('Lưu thứ tự', dialog());
    await act(async () => root.render(<Harness admin={false} blocked />));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('covers empty states, error banner, snapshot fallback, backdrop close, and Move Down / invalid priority', async () => {
    const onSelect = vi.fn();

    await act(async () =>
      root.render(
        <CameraAreas
          cameras={[]}
          onSaveOrder={() => ''}
          onSelect={onSelect}
          isLoading={true}
          isAdmin={true}
          toggleLoadingMap={{}}
          onToggle={toggle}
        />,
      ),
    );
    expect(host.textContent).toContain('Đang tải camera…');

    await act(async () =>
      root.render(
        <CameraAreas
          cameras={[]}
          onSaveOrder={() => ''}
          onSelect={onSelect}
          isLoading={false}
          isAdmin={true}
          toggleLoadingMap={{}}
          onToggle={toggle}
        />,
      ),
    );
    expect(host.textContent).toContain('Chưa có camera khu vực.');

    // Render with disabled/loading/error props and trigger snapshot image onError
    const mixedCams = [
      { ...cameras[0]!, isEnabled: false, runtimeStatus: 'DISABLED' },
      { ...cameras[1]!, runtimeStatus: 'FAILED' },
    ] as Camera[];
    await act(async () =>
      root.render(
        <CameraAreas
          cameras={mixedCams}
          selectedId="cam-1"
          onSaveOrder={() => 'Saved'}
          onSelect={onSelect}
          isLoading={false}
          isAdmin={true}
          toggleLoadingMap={{ 'cam-2': true }}
          onToggle={toggle}
          error="Camera sync error"
        />,
      ),
    );

    const img = host.querySelector('img');
    if (img) {
      await act(async () => {
        img.dispatchEvent(new Event('error'));
      });
    }

    await click('Xem tất cả');
    expect(dialog().textContent).toContain('Camera sync error');
    expect(dialog().textContent).toContain('Đang cập nhật…');
    expect(dialog().textContent).toContain('Đã tắt');

    await click('Chỉnh sửa thứ tự', dialog());
    const input = dialog().querySelector<HTMLInputElement>('[aria-label="Ưu tiên Camera 1"]')!;
    await act(async () => {
      input.value = '99';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(dialog().textContent).toContain('Nhập thứ tự từ 1 đến 2.');

    await click('Đưa Camera 1 ra sau', dialog());
    expect(names(dialog())[0]).toBe('Xem Camera 2');

    // DragOver and DragEnd callbacks
    const card = dialog().querySelector('[draggable="true"]')!;
    const data = { effectAllowed: '', dropEffect: '', setData: vi.fn(), getData: () => 'cam-1' };
    const mkEvt = (type: string) => {
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(e, 'dataTransfer', { value: data });
      return e;
    };
    await act(async () => {
      card.dispatchEvent(mkEvt('dragstart'));
      card.dispatchEvent(mkEvt('dragover'));
      card.dispatchEvent(mkEvt('dragend'));
    });

    // Save order, then click card inside dialog to select and close
    await click('Lưu thứ tự', dialog());
    await click('Xem Camera 2', dialog());
    expect(onSelect).toHaveBeenCalledWith('cam-2');
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // Backdrop click closes dialog
    await click('Xem tất cả');
    const backdrop = dialog().parentElement!;
    await act(async () => {
      backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});
