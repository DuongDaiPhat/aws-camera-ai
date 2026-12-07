import { ConfigService } from '@nestjs/config';
import { FrigateClientService } from '../../../src/frigate/frigate-client.service';

describe('FrigateClientService', () => {
  const configService = {
    get: jest.fn().mockReturnValue('http://frigate:5000'),
  } as unknown as ConfigService;
  let service: FrigateClientService;

  beforeEach(() => {
    service = new FrigateClientService(configService);
    jest.restoreAllMocks();
  });

  it('decodes the JSON string returned by Frigate config/raw before merging YAML', async () => {
    const rawYaml = 'mqtt:\n  host: mosquitto\n';
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      text: async () => JSON.stringify(rawYaml),
    } as Response);

    await expect(service.getRawConfig()).resolves.toBe(rawYaml);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://frigate:5000/api/config/raw',
      expect.any(Object),
    );
  });

  it('sends YAML to the Frigate 0.18 save endpoint with its required restart option', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true } as Response);

    await expect(service.saveConfig('mqtt: { host: mosquitto }')).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://frigate:5000/api/config/save?save_option=restart',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: 'mqtt: { host: mosquitto }',
      }),
    );
  });

  it('reads the running configuration and the process startup time, not the saved file', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(
      async (url) =>
        ({
          ok: true,
          json: async () =>
            String(url).endsWith('/api/stats')
              ? { service: { uptime: 20, last_updated: 120 } }
              : { cameras: { test: { detect: { fps: 8 } } } },
        }) as Response,
    );
    const state = await (service as any).getRuntimeState();
    expect(state.startedAt).toBe(100);
    expect(JSON.parse(state.rawConfig).cameras.test.detect.fps).toBe(8);
    expect(fetchMock).toHaveBeenCalledWith('http://frigate:5000/api/config', expect.any(Object));
  });

  it('handles plain-text config, HTTP errors, runtime NaN guard, restart, and detection toggle', async () => {
    const rawYaml = 'mqtt:\n  host: mosquitto\n';
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce({ ok: true, text: async () => rawYaml } as Response)
      .mockResolvedValueOnce({ ok: false, status: 500 } as Response);

    await expect(service.getRawConfig()).resolves.toBe(rawYaml);
    await expect(service.getRawConfig()).rejects.toThrow('Frigate trả về mã lỗi: 500');

    jest.spyOn(global, 'fetch').mockImplementation(
      async (url) =>
        ({
          ok: !String(url).endsWith('/api/stats'),
          status: 503,
          json: async () => ({}),
        }) as Response,
    );
    await expect(service.getRuntimeState()).rejects.toThrow('503');

    jest.spyOn(global, 'fetch').mockImplementation(
      async (url) =>
        ({
          ok: true,
          json: async () =>
            String(url).endsWith('/api/stats') ? { service: {} } : { cameras: {} },
        }) as Response,
    );
    await expect(service.getRuntimeState()).rejects.toThrow('khởi động');

    jest.spyOn(global, 'fetch').mockResolvedValueOnce({ ok: false, status: 502 } as Response);
    await expect(service.saveConfig('cameras: {}')).rejects.toThrow('502');

    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce({ ok: true } as Response)
      .mockRejectedValueOnce(new Error('restart network error'));
    await expect(service.restart()).resolves.toBe(true);
    await expect(service.restart()).resolves.toBe(false);

    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce({ ok: true } as Response)
      .mockResolvedValueOnce({ ok: false } as Response)
      .mockRejectedValueOnce(new Error('toggle failed'));
    await expect(service.setCameraDetection('cam_1', true)).resolves.toBe(true);
    await expect(service.setCameraDetection('cam_1', false)).resolves.toBe(false);
    await expect(service.setCameraDetection('cam_1', true)).resolves.toBe(false);
  });
});
