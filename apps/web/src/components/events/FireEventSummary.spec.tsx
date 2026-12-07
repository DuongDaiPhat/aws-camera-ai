import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { toUIEventItem } from '@/lib/events-client';
import { FireEventSummary } from './FireEventSummary';

describe('essential fire event information', () => {
  it('keeps absolute detection time, location, state and confidence visible without media', () => {
    const event = toUIEventItem({
      id: 'fire',
      eventType: 'FIRE_SMOKE_DETECTED',
      status: 'ESCALATED',
      priority: 'P0',
      detectedAt: '2026-10-27T09:06:43Z',
      confidence: 0.73,
      camera: { id: 'kitchen', name: 'Bếp' },
      zone: { id: 'zone', name: 'Khu vực bếp' },
    });
    const html = renderToStaticMarkup(
      <FireEventSummary event={event} detail={null} statusLabel="Đang leo thang khẩn cấp" />,
    );
    expect(html).toContain('dateTime="2026-10-27T09:06:43Z"');
    expect(html).toContain('27/10/2026');
    for (const value of [
      'Thời điểm phát hiện',
      'Bếp',
      'Khu vực bếp',
      'Đang leo thang khẩn cấp',
      '73%',
    ])
      expect(html).toContain(value);
  });

  it('renders NOTIFIED/RESOLVED/CLOSED status tones, statusHistory lastUpdate, and null fallbacks', () => {
    const resolvedEvent = toUIEventItem({
      id: 'fire-res',
      eventType: 'FIRE_SMOKE_DETECTED',
      status: 'RESOLVED',
      priority: 'P0',
      detectedAt: '2026-10-27T09:06:43Z',
      confidence: null,
    });
    const resolvedHtml = renderToStaticMarkup(
      <FireEventSummary
        event={resolvedEvent}
        detail={{
          ...resolvedEvent,
          source: 'AI_SERVICE',
          trackId: null,
          aiResults: [],
          media: [],
          statusHistory: [
            {
              fromStatus: 'NOTIFIED',
              toStatus: 'RESOLVED',
              createdAt: '2026-10-27T09:08:00Z',
              actorName: 'Minh',
              actorType: 'USER',
            },
          ],
        }}
        statusLabel="Đã xác nhận an toàn"
      />,
    );
    expect(resolvedHtml).toContain('Chưa gán camera');
    expect(resolvedHtml).toContain('Chưa gán khu vực');
    expect(resolvedHtml).toContain('Đang đồng bộ…');
    expect(resolvedHtml).toContain('Minh');

    const notifiedHtml = renderToStaticMarkup(
      <FireEventSummary
        event={{ ...resolvedEvent, status: 'NOTIFIED' }}
        detail={null}
        statusLabel="Chờ xác nhận"
      />,
    );
    expect(notifiedHtml).toContain('Chờ xác nhận');

    const closedHtml = renderToStaticMarkup(
      <FireEventSummary
        event={{ ...resolvedEvent, status: 'CLOSED' }}
        detail={null}
        statusLabel="Đã đóng"
      />,
    );
    expect(closedHtml).toContain('Đã đóng');
  });
});
