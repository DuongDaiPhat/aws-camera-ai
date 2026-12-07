import { HealthService } from '../../../src/health/health.service';
import { HealthController } from '../../../src/health/health.controller';

describe('HealthService', () => {
  it('tra ve trang thai ok cho service orchestrator', () => {
    const result = new HealthService().check();

    expect(result.status).toBe('ok');
    expect(result.service).toBe('orchestrator');
    expect(result.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(Date.parse(result.timestamp))).toBe(true);
  });

  it('exposes the configured version, rounded uptime and current UTC timestamp through the health route', () => {
    const version = process.env.APP_VERSION;
    jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
    process.env.APP_VERSION = 'fixture-version';
    try {
      const controller = new HealthController(new HealthService());
      jest.advanceTimersByTime(2345);
      expect(controller.check()).toEqual({
        status: 'ok',
        service: 'orchestrator',
        version: 'fixture-version',
        uptimeSeconds: 2,
        timestamp: '2026-01-01T00:00:02.345Z',
      });
    } finally {
      jest.useRealTimers();
      if (version === undefined) delete process.env.APP_VERSION;
      else process.env.APP_VERSION = version;
    }
  });
});
