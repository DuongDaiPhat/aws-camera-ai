// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, it, expect, vi } from 'vitest';
import { RecordingList } from './RecordingList';
import type { RecordingDay } from '@/types';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
describe('Daily recordings panel', () => {
  it('shows chronological continuous ranges with no time search or duplicate date controls', async () => {
    const choose = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const day: RecordingDay = {
      cameraId: 'camera',
      date: '2026-11-17',
      timeZone: 'UTC',
      dayStartAt: '2026-11-17T00:00:00Z',
      dayEndAt: '2026-11-18T00:00:00Z',
      recordingEnabled: true,
      retentionDays: 1,
      isFutureDate: false,
      segments: [
        {
          id: 'a',
          startAt: '2026-11-17T01:00:00Z',
          endAt: '2026-11-17T01:02:00Z',
          durationSeconds: 120,
          hasMotion: false,
        },
        {
          id: 'b',
          startAt: '2026-11-17T01:02:00Z',
          endAt: '2026-11-17T01:04:00Z',
          durationSeconds: 120,
          hasMotion: false,
        },
      ],
    };
    await act(async () =>
      root.render(
        <RecordingList
          cameraName="Phòng khách"
          day={day}
          loading={false}
          onChoose={choose}
          onRetry={() => {}}
        />,
      ),
    );
    const range = Array.from(host.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('01:00:00'),
    );
    expect(range?.textContent).toContain('01:04:00');
    expect(host.querySelector('input')).toBeNull();
    expect(host.textContent).not.toContain('Tìm thời điểm');
    await act(async () => range?.click());
    expect(Date.parse(choose.mock.calls[0]?.[0])).toBe(Date.parse('2026-11-17T01:00:00Z'));
    await act(async () => root.unmount());
    host.remove();
  });

  it('renders loading, future date, no_frames, error banner, receiving status, and paginates 30+ sessions', async () => {
    const choose = vi.fn();
    const retry = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const todayStr = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());

    // Loading state
    await act(async () =>
      root.render(<RecordingList cameraName="" loading={true} onChoose={choose} onRetry={retry} />),
    );
    expect(host.textContent).toContain('Chọn camera');
    expect(host.textContent).toContain('Đang tải bản ghi…');

    // Future date empty
    await act(async () =>
      root.render(
        <RecordingList
          cameraName="Cổng"
          day={{
            cameraId: 'c1',
            date: '2099-01-01',
            timeZone: 'UTC',
            dayStartAt: '2099-01-01T00:00:00Z',
            dayEndAt: '2099-01-02T00:00:00Z',
            recordingEnabled: true,
            retentionDays: 7,
            isFutureDate: true,
            segments: [],
          }}
          loading={false}
          error="Lỗi tải"
          onChoose={choose}
          onRetry={retry}
        />,
      ),
    );
    expect(host.textContent).toContain('Ngày này chưa diễn ra');
    expect(host.textContent).toContain('Lỗi tải');

    // Today with no_frames vs normal empty
    await act(async () =>
      root.render(
        <RecordingList
          cameraName="Cổng"
          day={{
            cameraId: 'c1',
            date: todayStr,
            timeZone: 'UTC',
            dayStartAt: `${todayStr}T00:00:00Z`,
            dayEndAt: `${todayStr}T23:59:59Z`,
            recordingEnabled: true,
            retentionDays: 7,
            isFutureDate: false,
            sourceStatus: 'no_frames',
            segments: [],
          }}
          loading={false}
          onChoose={choose}
          onRetry={retry}
        />,
      ),
    );
    expect(host.textContent).toContain('Nguồn camera chưa gửi hình để ghi lại.');

    await act(async () =>
      root.render(
        <RecordingList
          cameraName="Cổng"
          day={{
            cameraId: 'c1',
            date: todayStr,
            timeZone: 'UTC',
            dayStartAt: `${todayStr}T00:00:00Z`,
            dayEndAt: `${todayStr}T23:59:59Z`,
            recordingEnabled: true,
            retentionDays: 7,
            isFutureDate: false,
            sourceStatus: 'receiving',
            segments: [],
          }}
          loading={false}
          onChoose={choose}
          onRetry={retry}
        />,
      ),
    );
    expect(host.textContent).toContain('Đang ghi liên tục.');
    expect(host.textContent).toContain('Bản ghi mới sẽ tự xuất hiện');

    // 32 non-contiguous 10s segments -> pagination + selectedAt auto page 2
    const segments = Array.from({ length: 32 }, (_, idx) => {
      const start = Date.parse('2026-11-17T00:00:00Z') + idx * 120_000;
      return {
        id: `seg-${idx}`,
        startAt: new Date(start).toISOString(),
        endAt: new Date(start + 10_000).toISOString(),
        durationSeconds: 10,
        hasMotion: false,
      };
    });
    await act(async () =>
      root.render(
        <RecordingList
          cameraName="Cổng"
          day={{
            cameraId: 'c1',
            date: '2026-11-17',
            timeZone: 'UTC',
            dayStartAt: '2026-11-17T00:00:00Z',
            dayEndAt: '2026-11-18T00:00:00Z',
            recordingEnabled: true,
            retentionDays: 7,
            isFutureDate: false,
            sourceStatus: 'receiving',
            segments,
          }}
          selectedAt={segments[31]!.startAt}
          loading={false}
          onChoose={choose}
          onRetry={retry}
        />,
      ),
    );
    expect(host.textContent).toContain('2/2');
    await act(async () => {
      (host.querySelector('[aria-label="Làm mới bản ghi"]') as HTMLButtonElement).click();
      (host.querySelector('[aria-label="Bản ghi trước"]') as HTMLButtonElement).click();
    });
    expect(retry).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('1/2');
    await act(async () => {
      (host.querySelector('[aria-label="Bản ghi sau"]') as HTMLButtonElement).click();
    });
    expect(host.textContent).toContain('2/2');

    await act(async () => root.unmount());
    host.remove();
  });
});
