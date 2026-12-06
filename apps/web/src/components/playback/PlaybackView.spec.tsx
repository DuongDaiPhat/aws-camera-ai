// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import type { RecordingDay, PlaybackCamera } from '@/types';
import { PlaybackView } from './PlaybackView';
import type { ReplayCommand } from './ReplayTile';
const fixtures = vi.hoisted(() => ({
  day: '2026-11-18',
  requests: [] as string[],
  retry: vi.fn(async () => true),
  cameras: null as PlaybackCamera[] | null,
  camerasLoading: false,
  cameraError: '',
  days: null as Record<string, RecordingDay> | null,
  errors: {} as Record<string, string>,
}));
const cameras: PlaybackCamera[] = [1, 2, 3, 4].map((n) => ({
  id: `cam${n}`,
  name: `Camera ${n}`,
  timeZone: 'Asia/Ho_Chi_Minh',
  isEnabled: true,
  recordingEnabled: true,
  retentionDays: 30,
}));
function recordingDay(id: string, date: string): RecordingDay {
  return {
    cameraId: id,
    date,
    timeZone: 'Asia/Ho_Chi_Minh',
    dayStartAt: `${date}T00:00:00+07:00`,
    dayEndAt: `${date}T24:00:00+07:00`,
    recordingEnabled: true,
    retentionDays: 30,
    isFutureDate: false,
    sourceStatus: 'receiving',
    segments: [
      {
        id: 'a' + date,
        startAt: `${date}T08:00:00+07:00`,
        endAt: `${date}T12:00:00+07:00`,
        durationSeconds: 14400,
        hasMotion: false,
      },
    ],
  };
}
vi.mock('@/hooks/usePlaybackArchive', () => ({
  usePlaybackCameras: () => ({
    cameras: fixtures.cameras ?? cameras,
    camerasLoading: fixtures.camerasLoading,
    cameraError: fixtures.cameraError,
  }),
}));
vi.mock('@/hooks/useRecordingDays', () => ({
  useRecordingDays: (ids: string[], date: string) => {
    fixtures.requests.push(date);
    return {
      days: fixtures.days ?? Object.fromEntries(ids.map((id) => [id, recordingDay(id, date)])),
      errors: fixtures.errors,
      retry: fixtures.retry,
      isRefreshing: false,
    };
  },
}));
vi.mock('@/components/ui/SelectMenu', () => ({
  SelectMenu: (props: {
    label: string;
    value: string;
    options: { value: string; label: string }[];
    onChange: (value: string) => void;
  }) => (
    <select
      aria-label={props.label}
      value={props.value}
      onChange={(event) => props.onChange(event.target.value)}
    >
      {props.options.map((item) => (
        <option key={item.value} value={item.value}>
          {item.label}
        </option>
      ))}
    </select>
  ),
}));
vi.mock('./ReplayTile', () => ({
  ReplayTile: (props: {
    camera: PlaybackCamera;
    command: ReplayCommand | null;
    primary: boolean;
    playing: boolean;
    onPosition: (id: string, at: number) => void;
    onBlocked?: (message: string) => void;
    onFocus?: (id: string) => void;
  }) => (
    <>
      <button
        data-camera={props.camera.id}
        data-at={props.command?.at}
        data-nonce={props.command?.nonce}
        data-primary={props.primary}
        data-playing={props.playing}
        onClick={() => props.onPosition(props.camera.id, (props.command?.at ?? 0) + 5000)}
      >
        {props.camera.name}
      </button>
      <button data-block={props.camera.id} onClick={() => props.onBlocked?.('Blocked by player')} />
      <button data-focus={props.camera.id} onClick={() => props.onFocus?.(props.camera.id)} />
    </>
  ),
}));
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
let host: HTMLDivElement, root: ReturnType<typeof createRoot>;
beforeEach(() => {
  localStorage.clear();
  fixtures.requests.length = 0;
  fixtures.cameras = null;
  fixtures.camerasLoading = false;
  fixtures.cameraError = '';
  fixtures.days = null;
  fixtures.errors = {};
  fixtures.retry.mockReset();
  fixtures.retry.mockResolvedValue(true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
const show = (date = '2026-11-18') =>
  act(async () =>
    root.render(<PlaybackView selectedDate={new Date(date + 'T12:00:00')} userId="owner" />),
  );
const channels = () => [...host.querySelectorAll<HTMLButtonElement>('[data-camera]')];
async function layout(value: string) {
  const input = host.querySelector<HTMLSelectElement>('[aria-label="Số camera xem lại"]')!;
  await act(async () => {
    input.value = value;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
it('uses one observation time for all selected channels and supports keyboard seeking', async () => {
  await show();
  expect(channels()).toHaveLength(2);
  expect(new Set(channels().map((node) => node.dataset.at)).size).toBe(1);
  const at = Number(channels()[0].dataset.at);
  const row = host.querySelector('[aria-label="Thời điểm Camera 2"]')!;
  await act(async () =>
    row.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })),
  );
  expect(channels().every((node) => Number(node.dataset.at) === at + 10000)).toBe(true);
  expect(channels().find((node) => node.dataset.primary === 'true')?.dataset.camera).toBe('cam2');
});
it('limits layouts to authorized cameras and restores the chosen layout after remounting', async () => {
  await show();
  await layout('4');
  expect(channels()).toHaveLength(4);
  expect(host.textContent).not.toContain('thay vì');
  expect(
    [...host.querySelectorAll('[aria-label="Số camera xem lại"] option')].map(
      (option) => option.textContent,
    ),
  ).toEqual(['1 camera', '2 camera', '4 camera', 'Tùy chỉnh']);
  await act(async () => root.unmount());
  root = createRoot(host);
  await show();
  expect(host.querySelector<HTMLSelectElement>('[aria-label="Số camera xem lại"]')?.value).toBe(
    '4',
  );
  expect(channels()).toHaveLength(4);
});
it('preserves playhead and zoom when metadata refreshes, then resets media when the date changes', async () => {
  await show();
  await act(async () => channels()[0].click());
  const zoom = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
    (node) => node.textContent === '1 giờ',
  )!;
  await act(async () => zoom.click());
  const nonce = channels()[0].dataset.nonce;
  await show();
  expect(channels()[0].dataset.nonce).toBe(nonce);
  expect(
    [...host.querySelectorAll('button')]
      .find((node) => node.textContent === '1 giờ')
      ?.getAttribute('aria-pressed'),
  ).toBe('true');
  await show('2026-11-19');
  expect(Number(channels()[0].dataset.at)).toBe(Date.parse('2026-11-19T08:00:00+07:00'));
  expect(channels()[0].dataset.playing).toBe('false');
  expect(fixtures.requests.at(-1)).toBe('2026-11-19');
});
it('allows explicit empty channel selection and remembers it after reloading', async () => {
  await show();
  for (const id of ['Camera 1', 'Camera 2']) {
    const checkbox = host.querySelector<HTMLInputElement>(`[aria-label="Hiển thị ${id}"]`)!;
    await act(async () => checkbox.click());
  }
  expect(channels()).toHaveLength(0);
  expect(host.textContent).toContain('Chọn camera để xem lại');
  await act(async () => root.unmount());
  root = createRoot(host);
  await show();
  expect(channels()).toHaveLength(0);
});

it('refreshes recordings with visible feedback while preserving the playhead and zoom', async () => {
  await show();
  await act(async () => channels()[0].click());
  const nonce = channels()[0].dataset.nonce;
  const zoom = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
    (node) => node.textContent === '1 giờ',
  )!;
  await act(async () => zoom.click());
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="Cập nhật dữ liệu bản ghi"]')!.click(),
  );
  expect(fixtures.retry).toHaveBeenCalled();
  expect(host.textContent).toContain('Đã cập nhật bản ghi lúc');
  expect(channels()[0].dataset.nonce).toBe(nonce);
  expect(zoom.getAttribute('aria-pressed')).toBe('true');
  expect(host.textContent).not.toContain('đã ghi');
  expect(host.textContent).not.toContain('Lưu 30 ngày');
});

it('uses one persistent play/pause control without issuing a seek on each toggle', async () => {
  await show();
  const first = channels()[0];
  const nonce = first.dataset.nonce;
  const play = host.querySelector<HTMLButtonElement>('[aria-label="Phát bản ghi"]')!;
  expect(host.querySelector('[aria-label="Dừng phát"]')).toBeNull();
  expect(host.querySelector('[aria-label="Đến thời điểm"]')).toBeNull();
  expect(host.querySelector('[title="Tìm con trỏ trên timeline"]')).toBeNull();
  await act(async () => play.click());
  expect(host.querySelector('[aria-label="Tạm dừng"]')).toBe(play);
  expect(first.dataset.playing).toBe('true');
  expect(first.dataset.nonce).toBe(nonce);
  await act(async () => play.click());
  expect(first.dataset.playing).toBe('false');
  expect(first.dataset.nonce).toBe(nonce);
  expect(channels()[0]).toBe(first);
});

it('applies a time window at its first recorded frame and keeps validation inside the monitor', async () => {
  await show();
  const first = channels()[0];
  async function setTime(label: string, value: string) {
    const input = host.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  const apply = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent === 'Áp dụng',
  )!;
  await setTime('Từ', '07:00:00');
  await setTime('Đến', '09:00:00');
  await act(async () => apply.click());
  expect(channels()[0]).toBe(first);
  expect(Number(first.dataset.at)).toBe(Date.parse('2026-11-18T08:00:00+07:00'));
  await setTime('Đến', '06:00:00');
  await act(async () => apply.click());
  const monitor = host.querySelector('[aria-label="Màn hình xem lại camera"]')!;
  expect(monitor.querySelector('[role="status"]')?.textContent).toContain('Giờ kết thúc phải sau');
  expect(channels()[0]).toBe(first);
});

it('covers custom layout count, focus/toggle limits, transport steps, window reset, refresh fail, fullscreen, and empty/error states', async () => {
  await show();

  // Custom layout count updates selected channels
  await layout('custom');
  const customInput = host.querySelector<HTMLInputElement>(
    '[aria-label="Số camera xem lại tùy chỉnh"]',
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
      customInput,
      '3',
    );
    customInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(channels()).toHaveLength(3);

  // Toggling a 4th channel beyond capacity shows capacity notice
  const checkbox4 = host.querySelector<HTMLInputElement>('[aria-label="Hiển thị Camera 4"]')!;
  await act(async () => checkbox4.click());
  expect(host.textContent).toContain('Bố cục đang giới hạn 3 camera.');

  // Focusing unselected channel swaps it into view and sets focused
  const channel4Btn = Array.from(host.querySelectorAll<HTMLButtonElement>('aside button')).find(
    (b) => b.textContent?.includes('Camera 4'),
  );
  await act(async () => channel4Btn?.click());
  expect(channels().some((c) => c.dataset.camera === 'cam4')).toBe(true);

  // Blocked & focus callbacks from ReplayTile + transport step/coverage + Cả ngày reset
  await act(async () => {
    (host.querySelector('[data-block="cam4"]') as HTMLButtonElement).click();
  });
  expect(host.textContent).toContain('Blocked by player');

  await act(async () => {
    (host.querySelector('[data-focus="cam4"]') as HTMLButtonElement).click();
    (host.querySelector('[aria-label="Tiến 10 giây"]') as HTMLButtonElement).click();
    (host.querySelector('[aria-label="Lùi 10 giây"]') as HTMLButtonElement).click();
    (host.querySelector('[aria-label="Khoảng có dữ liệu tiếp theo"]') as HTMLButtonElement).click();
    (host.querySelector('[aria-label="Khoảng có dữ liệu trước"]') as HTMLButtonElement).click();
    const rateSelect = host.querySelector('[aria-label="Tốc độ xem lại"]') as HTMLSelectElement;
    rateSelect.value = '2';
    rateSelect.dispatchEvent(new Event('change', { bubbles: true }));
    const resetBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent === 'Cả ngày',
    );
    resetBtn?.click();
  });

  // Fullscreen missing -> notice; fullscreen enter & inactive exit
  const monitor = host.querySelector('[aria-label="Màn hình xem lại camera"]') as HTMLDivElement;
  const fsBtn = host.querySelector('[aria-label="Toàn màn hình xem lại"]') as HTMLButtonElement;
  Object.defineProperty(monitor, 'requestFullscreen', { value: undefined, configurable: true });
  await act(async () => fsBtn.click());
  expect(host.textContent).toContain('chưa hỗ trợ chế độ toàn màn hình');

  const reqFs = vi.fn().mockRejectedValueOnce(new Error('denied')).mockResolvedValue(undefined);
  Object.defineProperty(monitor, 'requestFullscreen', { value: reqFs, configurable: true });
  await act(async () => fsBtn.click());
  expect(host.textContent).toContain('Không thể mở toàn màn hình.');

  const exitFs = vi.fn(async () => {});
  document.exitFullscreen = exitFs;
  Object.defineProperty(document, 'fullscreenElement', { value: monitor, configurable: true });
  await act(async () => {
    root.render(
      <PlaybackView selectedDate={new Date('2026-11-18T12:00:00')} userId="owner" active={false} />,
    );
  });
  expect(exitFs).toHaveBeenCalled();
  Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true });

  // Clear notice via seek, then verify refresh failure message
  await act(async () => {
    (host.querySelector('[aria-label="Lùi 10 giây"]') as HTMLButtonElement).click();
  });
  fixtures.retry.mockResolvedValueOnce(false);
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="Cập nhật dữ liệu bản ghi"]')!.click(),
  );
  expect(host.textContent).toContain('Không cập nhật được bản ghi.');

  fixtures.days = {};
  await show();
  const apply = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
    (b) => b.textContent === 'Áp dụng',
  );
  await act(async () => apply?.click());
  expect(host.textContent).toContain('Chờ tải dữ liệu camera trước khi chọn khoảng thời gian.');

  // Empty cameras + cameraError + retry button + loading state
  fixtures.cameras = [];
  fixtures.camerasLoading = true;
  await show();
  expect(host.textContent).toContain('Đang tải camera…');

  fixtures.camerasLoading = false;
  fixtures.cameraError = 'Catalog fail';
  await show();
  expect(host.textContent).toContain('Chưa có camera được cấp quyền xem lại');
  expect(host.textContent).toContain('Catalog fail');
  const retryCatalog = Array.from(host.querySelectorAll('button')).find(
    (b) => b.textContent === 'Thử lại',
  );
  await act(async () => retryCatalog?.click());
});
