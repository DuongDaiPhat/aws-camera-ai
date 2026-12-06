// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { UIEventItem } from '@/types';
import { toUIEventItem } from '@/lib/events-client';
import { EventCard } from './EventCard';

const baseEvent: UIEventItem = {
  id: '0192f8a1-7c01-7000-8000-000000000011',
  eventType: 'RESTRICTED_ZONE',
  status: 'NOTIFIED',
  priority: 'P1',
  confidence: 0.92,
  isFalseAlarm: false,
  detectedAt: '2026-09-29T16:41:36.000Z',
  camera: { id: '11111111-1111-1111-1111-111111111102', name: 'Bep' },
  zone: { id: '22222222-2222-2222-2222-222222222202', name: 'Khu vuc bep' },
  cameraCode: 'CAM 02',
  aiTag: 'Khu vực cấm 92%',
  relativeTimeText: 'Vừa xong',
};

function renderCard(event: UIEventItem): string {
  return renderToStaticMarkup(<EventCard event={event} onViewDetail={() => {}} />);
}

describe('EventCard', () => {
  it.each([
    ['DETECTED', 'Mới phát hiện'],
    ['LOGGED_ONLY', 'Chỉ ghi nhận'],
    ['NOTIFIED', 'Đang chờ xác nhận'],
    ['ESCALATED', 'Đang leo thang khẩn cấp'],
    ['RESOLVED', 'Đã xác nhận an toàn'],
    ['CLOSED', 'Đã đóng sự kiện khẩn cấp'],
    ['AI_FAILED', 'AI không phân tích được'],
  ] as const)('hiển thị trạng thái %s tách khỏi mức ưu tiên', (status, label) => {
    const html = renderCard({ ...baseEvent, status });

    expect(html).toContain('P1 Quan trọng');
    expect(html).toContain(label);
    expect(html).toContain('Phát hiện: Vừa xong');
    expect(html).toContain('Thời điểm phát hiện:');
  });

  it('ưu tiên xử lý sự kiện đã leo thang, không gợi ý sự kiện đã hoàn tất', () => {
    const html = renderCard({ ...baseEvent, status: 'ESCALATED' });

    expect(html).toContain('Xử lý khẩn cấp');
    expect(html).not.toContain('Đã xác nhận an toàn');
  });

  it.each(['RESOLVED', 'CLOSED'] as const)('cho xem lại sự kiện %s', (status) => {
    const html = renderCard({ ...baseEvent, status });

    expect(html).toContain('Xem lại');
    expect(html).not.toContain('Xử lý khẩn cấp');
  });

  it('hiển thị placeholder SVG, P1/P2/P3, false alarm, matchedPersonName, note và kích hoạt onViewDetail', async () => {
    const { act } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const onViewDetail = vi.fn();

    const richFall = {
      ...toUIEventItem({
        id: 'ev-fall-rich',
        eventType: 'FALL_DETECTED',
        priority: 'P1',
        status: 'NOTIFIED',
        confidence: 0.87,
        isFalseAlarm: true,
        detectedAt: '2026-10-27T09:00:00Z',
        thumbnailUrl: 'https://s3.local/fall.jpg',
        camera: { id: 'c2', name: 'Phòng ngủ' },
        zone: { id: 'z2', name: 'Giường' },
        matchedPersonName: 'Bà Lan',
      }),
      note: 'Tự động báo',
    };

    const p2Stranger = toUIEventItem({
      id: 'ev-stranger',
      eventType: 'UNKNOWN_PERSON',
      priority: 'P2',
      status: 'DETECTED',
      detectedAt: '2026-10-27T09:00:00Z',
      thumbnailUrl: null,
      camera: { id: 'c3', name: 'Cửa chính' },
    });

    const p3Wellness = toUIEventItem({
      id: 'ev-well',
      eventType: 'WELLNESS_TIMEOUT',
      priority: 'P3',
      status: 'AI_FAILED',
      detectedAt: '2026-10-27T09:00:00Z',
      thumbnailUrl: null,
    });

    try {
      await act(async () => {
        root.render(
          <div>
            <EventCard event={richFall} onViewDetail={onViewDetail} />
            <EventCard event={p2Stranger} onViewDetail={onViewDetail} />
            <EventCard event={p3Wellness} onViewDetail={onViewDetail} />
          </div>,
        );
      });

      expect(host.textContent).toContain('Cần xử lý ngay');
      expect(host.textContent).toContain('Đã đánh dấu báo động giả');
      expect(host.textContent).toContain('Nhận ra Bà Lan');
      expect(host.textContent).toContain('Tự động báo');
      expect(host.textContent).toContain('P2 Cần chú ý');
      expect(host.textContent).toContain('AI không phân tích được');

      // Trigger image onError on richFall card -> switches to FALL_DETECTED SVG placeholder
      const img = host.querySelector('img');
      await act(async () => {
        img?.dispatchEvent(new Event('error'));
      });
      expect(host.querySelector('img')).toBeNull();

      await act(async () => {
        host.querySelector('button')?.click();
      });
      expect(onViewDetail).toHaveBeenCalledWith(richFall);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
