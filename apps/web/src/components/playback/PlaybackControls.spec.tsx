// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlaybackCamera, PlaybackMetadata, RecordingSegment } from '@/types';
import { usePlaybackMetadata } from '@/hooks/usePlaybackMetadata';
import { PlaybackFilters } from './PlaybackFilters';
import { PlaybackPlayerTools } from './PlaybackPlayerTools';
import { PlaybackPlayerState } from './PlaybackPlayerState';
import { ArchiveTransport } from './ArchiveTransport';
import { ArchiveChannels } from './ArchiveChannels';
import { PlaybackAnnotations } from './PlaybackAnnotations';

vi.mock('@/components/ui/SelectMenu', () => ({
  SelectMenu: (props: {
    label: string;
    value: string;
    disabled?: boolean;
    options: { value: string; label: string }[];
    onChange: (value: string) => void;
  }) => (
    <select
      aria-label={props.label}
      value={props.value}
      disabled={props.disabled}
      onChange={(e) => props.onChange(e.target.value)}
    >
      {props.options.map((opt) => (
        <option key={opt.value} value={opt.value}>
          {opt.label}
        </option>
      ))}
    </select>
  ),
}));

vi.mock('@/hooks/usePlaybackMetadata', () => ({
  usePlaybackMetadata: vi.fn(),
}));

vi.mock('@/components/cameras/debug/PersonBoxLayer', () => ({
  PersonBoxLayer: ({ kind }: { kind: string }) => <g data-kind={kind} />,
}));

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

const cameras: PlaybackCamera[] = [
  {
    id: 'cam-1',
    name: 'Phòng khách',
    timeZone: 'Asia/Ho_Chi_Minh',
    isEnabled: true,
    recordingEnabled: true,
    retentionDays: 30,
  },
  {
    id: 'cam-2',
    name: 'Cổng sau',
    timeZone: 'Asia/Ho_Chi_Minh',
    isEnabled: true,
    recordingEnabled: false,
    retentionDays: 30,
  },
];

describe('Playback small UI components', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    vi.mocked(usePlaybackMetadata).mockReturnValue({
      key: '',
      metadata: null,
      error: '',
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('PlaybackFilters handles camera/layout selection, custom numeric validation, and empty cameras', async () => {
    const onCamera = vi.fn();
    const onLayout = vi.fn();
    const onCustom = vi.fn();

    await act(async () => {
      root.render(
        <PlaybackFilters
          cameras={cameras}
          cameraId="cam-1"
          onCamera={onCamera}
          layout="custom"
          custom={3}
          onLayout={onLayout}
          onCustom={onCustom}
        />,
      );
    });

    const camSelect = host.querySelector('[aria-label="Camera xem lại"]') as HTMLSelectElement;
    const layoutSelect = host.querySelector(
      '[aria-label="Số camera xem lại"]',
    ) as HTMLSelectElement;
    const customInput = host.querySelector(
      '[aria-label="Số camera xem lại tùy chỉnh"]',
    ) as HTMLInputElement;

    await act(async () => {
      setSelectValue(camSelect, 'cam-2');
      setSelectValue(layoutSelect, '4');
      setInputValue(customInput, '12');
      setInputValue(customInput, '99');
    });

    expect(onCamera).toHaveBeenCalledWith('cam-2');
    expect(onLayout).toHaveBeenCalledWith('4');
    expect(onCustom).toHaveBeenCalledTimes(1);
    expect(onCustom).toHaveBeenCalledWith(12);

    await act(async () => {
      root.render(
        <PlaybackFilters
          cameras={[]}
          cameraId=""
          onCamera={onCamera}
          layout="2"
          custom={2}
          onLayout={onLayout}
          onCustom={onCustom}
        />,
      );
    });
    expect(
      (host.querySelector('[aria-label="Camera xem lại"]') as HTMLSelectElement).disabled,
    ).toBe(true);
  });

  it('PlaybackPlayerTools handles prev, next, speed, and fullscreen', async () => {
    const onPrevious = vi.fn();
    const onNext = vi.fn();
    const onSpeed = vi.fn();
    const onFullscreen = vi.fn();

    await act(async () => {
      root.render(
        <PlaybackPlayerTools
          speed="1"
          onSpeed={onSpeed}
          onFullscreen={onFullscreen}
          hasPrevious={true}
          hasNext={true}
          onPrevious={onPrevious}
          onNext={onNext}
        />,
      );
    });

    await act(async () => {
      (host.querySelector('[aria-label="Đoạn trước"]') as HTMLButtonElement).click();
      (host.querySelector('[aria-label="Đoạn tiếp theo"]') as HTMLButtonElement).click();
      (host.querySelector('[aria-label="Phóng to bản ghi"]') as HTMLButtonElement).click();
      setSelectValue(host.querySelector('[aria-label="Tốc độ phát"]') as HTMLSelectElement, '2');
    });

    expect(onPrevious).toHaveBeenCalledTimes(1);
    expect(onNext).toHaveBeenCalledTimes(1);
    expect(onFullscreen).toHaveBeenCalledTimes(1);
    expect(onSpeed).toHaveBeenCalledWith('2');
  });

  it('PlaybackPlayerState renders loading, empty idle, and error retry state', async () => {
    const onRetry = vi.fn();

    await act(async () => {
      root.render(<PlaybackPlayerState loading={true} error="" onRetry={onRetry} />);
    });
    expect(host.textContent).toContain('Đang tải đoạn ghi hình…');

    await act(async () => {
      root.render(<PlaybackPlayerState loading={false} error="" onRetry={onRetry} />);
    });
    expect(host.textContent).toContain('Đang chờ bản ghi camera');

    await act(async () => {
      root.render(<PlaybackPlayerState loading={false} error="Hết hạn clip" onRetry={onRetry} />);
    });
    expect(host.textContent).toContain('Chưa thể phát bản ghi');
    expect(host.textContent).toContain('Hết hạn clip');

    const retryBtn = host.querySelector('button') as HTMLButtonElement;
    await act(async () => {
      retryBtn.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('ArchiveTransport invokes every transport button, rate selector, and fullscreen button', async () => {
    const onPlay = vi.fn();
    const onStep = vi.fn();
    const onCoverage = vi.fn();
    const onRate = vi.fn();
    const onFullscreen = vi.fn();

    await act(async () => {
      root.render(
        <ArchiveTransport
          cursor={1000}
          playing={false}
          rate={1}
          available={true}
          hasPrevious={true}
          hasNext={true}
          onPlay={onPlay}
          onStep={onStep}
          onCoverage={onCoverage}
          onRate={onRate}
          onFullscreen={onFullscreen}
        />,
      );
    });

    await act(async () => {
      (host.querySelector('[aria-label="Khoảng có dữ liệu trước"]') as HTMLButtonElement).click();
      (host.querySelector('[aria-label="Lùi 10 giây"]') as HTMLButtonElement).click();
      (host.querySelector('[aria-label="Phát bản ghi"]') as HTMLButtonElement).click();
      (host.querySelector('[aria-label="Tiến 10 giây"]') as HTMLButtonElement).click();
      (
        host.querySelector('[aria-label="Khoảng có dữ liệu tiếp theo"]') as HTMLButtonElement
      ).click();
      setSelectValue(host.querySelector('[aria-label="Tốc độ xem lại"]') as HTMLSelectElement, '4');
      (host.querySelector('[aria-label="Toàn màn hình xem lại"]') as HTMLButtonElement).click();
    });

    expect(onCoverage).toHaveBeenCalledWith(-1);
    expect(onCoverage).toHaveBeenCalledWith(1);
    expect(onStep).toHaveBeenCalledWith(-10);
    expect(onStep).toHaveBeenCalledWith(10);
    expect(onPlay).toHaveBeenCalledTimes(1);
    expect(onRate).toHaveBeenCalledWith(4);
    expect(onFullscreen).toHaveBeenCalledTimes(1);
  });

  it('ArchiveChannels filters cameras, toggles selection/focus, and forwards time window actions', async () => {
    const onToggle = vi.fn();
    const onFocus = vi.fn();
    const onFrom = vi.fn();
    const onTo = vi.fn();
    const onApply = vi.fn();
    const onReset = vi.fn();

    await act(async () => {
      root.render(
        <ArchiveChannels
          cameras={cameras}
          selected={['cam-1']}
          activeId="cam-1"
          onToggle={onToggle}
          onFocus={onFocus}
          from="00:00:00"
          to="23:59:59"
          onFrom={onFrom}
          onTo={onTo}
          onApply={onApply}
          onReset={onReset}
          timeZone="Asia/Ho_Chi_Minh"
        />,
      );
    });

    expect(host.textContent).toContain('Đang điều khiển');
    expect(host.textContent).toContain('Chưa bật ghi hình');

    const toggleMobileBtn = host.querySelector(
      '[aria-controls="archive-channel-list"]',
    ) as HTMLButtonElement;
    await act(async () => {
      toggleMobileBtn.click();
    });
    expect(toggleMobileBtn.getAttribute('aria-expanded')).toBe('true');

    await act(async () => {
      (host.querySelector('[aria-label="Hiển thị Cổng sau"]') as HTMLInputElement).click();
      const focusBtn = Array.from(host.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Cổng sau'),
      );
      focusBtn?.click();
      setInputValue(host.querySelector('[aria-label="Từ"]') as HTMLInputElement, '08:00:00');
      setInputValue(host.querySelector('[aria-label="Đến"]') as HTMLInputElement, '09:00:00');
      const applyBtn = Array.from(host.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Áp dụng'),
      );
      const resetBtn = Array.from(host.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Cả ngày'),
      );
      applyBtn?.click();
      resetBtn?.click();
    });

    expect(onToggle).toHaveBeenCalledWith('cam-2');
    expect(onFocus).toHaveBeenCalledWith('cam-2');
    expect(onFrom).toHaveBeenCalledWith('08:00:00');
    expect(onTo).toHaveBeenCalledWith('09:00:00');
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onReset).toHaveBeenCalledTimes(1);

    // Search filters down to unmatched empty hint
    const searchInput = host.querySelector('[aria-label="Tìm camera xem lại"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(searchInput, 'Không tồn tại');
    });
    expect(host.textContent).toContain('Không tìm thấy camera.');
  });

  it('PlaybackAnnotations renders empty notice, error notice, and historical SVG boxes', async () => {
    const segment: RecordingSegment = {
      id: 'seg-1',
      startAt: '2026-11-18T00:00:00Z',
      endAt: '2026-11-18T00:01:00Z',
      durationSeconds: 60,
      hasMotion: true,
    };

    // Null segment returns null
    await act(async () => {
      root.render(
        <PlaybackAnnotations
          cameraId="cam-1"
          segment={null}
          position={0}
          width={1280}
          height={720}
        />,
      );
    });
    expect(host.innerHTML).toBe('');

    // Missing frames notice
    await act(async () => {
      root.render(
        <PlaybackAnnotations
          cameraId="cam-1"
          segment={segment}
          position={1}
          width={1280}
          height={720}
        />,
      );
    });
    expect(host.textContent).toContain('Chưa có dữ liệu nhận diện lịch sử.');

    // Error notice
    vi.mocked(usePlaybackMetadata).mockReturnValue({
      key: 'k',
      metadata: null,
      error: 'Timeout',
    });
    await act(async () => {
      root.render(
        <PlaybackAnnotations
          cameraId="cam-1"
          segment={segment}
          position={1}
          width={1280}
          height={720}
        />,
      );
    });
    expect(host.textContent).toContain('Chưa tải được dữ liệu nhận diện.');

    // Active metadata boxes
    const metadata: PlaybackMetadata = {
      toleranceMs: 5000,
      events: [],
      frames: [
        {
          at: '2026-11-18T00:00:01Z',
          boxes: [
            {
              label: 'fall',
              x: 0.1,
              y: 0.2,
              width: 0.2,
              height: 0.2,
              confidence: 0.9,
            },
          ],
        },
      ],
    };
    vi.mocked(usePlaybackMetadata).mockReturnValue({ key: 'k', metadata, error: '' });

    await act(async () => {
      root.render(
        <PlaybackAnnotations
          cameraId="cam-1"
          segment={segment}
          position={1}
          width={1280}
          height={720}
        />,
      );
    });
    expect(host.querySelector('svg')?.getAttribute('aria-label')).toContain('Té ngã');
    expect(host.querySelector('[data-kind="fall"]')).not.toBeNull();
  });
});
