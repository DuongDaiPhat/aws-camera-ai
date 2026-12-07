import { BadRequestException } from '@nestjs/common';
import { ZoneScheduleService } from '../../../src/zones/zone-schedule.service';

describe('ZoneScheduleService', () => {
  const service = new ZoneScheduleService();

  it('ap dung bien [06:00, 22:00) theo timezone camera', () => {
    const schedule = { activeFrom: '06:00', activeTo: '22:00' };
    expect(service.isActive(schedule, new Date('2026-01-01T23:00:00Z'), 'Asia/Bangkok')).toBe(true);
    expect(service.isActive(schedule, new Date('2026-01-01T15:00:00Z'), 'Asia/Bangkok')).toBe(
      false,
    );
  });

  it('ho tro lich qua nua dem', () => {
    const schedule = { activeFrom: '22:00', activeTo: '06:00' };
    expect(service.isActive(schedule, new Date('2026-01-01T16:00:00Z'), 'Asia/Bangkok')).toBe(true);
    expect(service.isActive(schedule, new Date('2026-01-01T05:00:00Z'), 'Asia/Bangkok')).toBe(
      false,
    );
  });

  it('ho tro ca ngay 24/7 va tu choi thieu mot dau hoac sai dinh dang HH:mm', () => {
    expect(service.isActive({ activeFrom: null, activeTo: null }, new Date(), 'Asia/Bangkok')).toBe(
      true,
    );
    expect(
      service.isActive({ activeFrom: '06:00', activeTo: null }, new Date(), 'Asia/Bangkok'),
    ).toBe(false);
    expect(() => service.validate({ activeFrom: null, activeTo: null })).not.toThrow();
    expect(() => service.validate({ activeFrom: '06:00', activeTo: '22:00' })).not.toThrow();
    expect(() => service.validate({ activeFrom: '25:00', activeTo: '22:00' })).toThrow(
      BadRequestException,
    );
    expect(() => service.validate({ activeFrom: '06:00', activeTo: null })).toThrow(
      BadRequestException,
    );
    expect(() => service.validate({ activeFrom: '06:00', activeTo: '06:00' })).toThrow(
      BadRequestException,
    );
  });
});
