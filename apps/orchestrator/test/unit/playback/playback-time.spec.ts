import { recordingDayBounds } from '../../../src/playback/playback-time';
describe('Camera-local recording days', () => {
  it('keeps the last selectable four-digit year ordered correctly', () => {
    const bounds = recordingDayBounds('9999-12-31', 'UTC');
    expect(bounds.end - bounds.start).toBe(86400);
  });
  it('uses Vietnam midnight rather than browser/UTC midnight', () => {
    const b = recordingDayBounds('2026-11-16', 'Asia/Ho_Chi_Minh');
    expect(new Date(b.start * 1000).toISOString()).toBe('2026-11-15T17:00:00.000Z');
    expect(b.end - b.start).toBe(86400);
  });
  it.each([
    ['2026-03-08', 23],
    ['2026-11-01', 25],
  ])('preserves DST on %s', (date, hours) => {
    const b = recordingDayBounds(date, 'America/New_York');
    expect(b.end - b.start).toBe(hours * 3600);
  });
  it.each(['2026-02-30', '2026-13-01', 'not-a-date'])('rejects %s', (date) =>
    expect(() => recordingDayBounds(date, 'UTC')).toThrow(),
  );

  it('pads sub-1000 years and rejects invalid timeZones', () => {
    const b = recordingDayBounds('0999-05-01', 'UTC');
    expect(b.end - b.start).toBe(86400);
    expect(() => recordingDayBounds('2026-05-01', 'Invalid/Timezone_Name')).toThrow();
  });

  it('rejects a skipped calendar day that never existed in the camera timeZone', () => {
    expect(() => recordingDayBounds('2011-12-30', 'Pacific/Apia')).toThrow(
      'Ngày này không tồn tại trong múi giờ camera.',
    );
  });
});
