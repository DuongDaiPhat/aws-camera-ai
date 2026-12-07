import YAML from 'yaml';
import { ConfigService } from '@nestjs/config';
import { FrigateConfigService } from '../../../src/frigate/frigate-config.service';
import type { CameraAggregateRecord } from '../../../src/cameras/cameras.types';

describe('FrigateConfigService', () => {
  let service: FrigateConfigService;

  const mockCamera: CameraAggregateRecord = {
    id: 'c1111111-1111-1111-1111-111111111111',
    device_id: 'd1111111-1111-1111-1111-111111111111',
    name: 'Camera Cổng Chính',
    slug: 'camera_cong_chinh',
    rtsp_url: 'rtsp://admin:secret@192.168.1.100:554/stream1',
    detect_width: 1280,
    detect_height: 720,
    fps: 5,
    timezone: 'Asia/Ho_Chi_Minh',
    is_enabled: true,
    detection_enabled: true,
    retention_days: 7,
    created_at: new Date(),
    updated_at: new Date(),
    source_id: 's111',
    source_type_val: 'RTSP',
    source_rtsp_url: 'rtsp://admin:secret@192.168.1.100:554/stream1',
    source_video_key: null,
    source_video_name: null,
    source_video_loop: null,
    source_transport: 'TCP',
    source_status: 'ONLINE',
    source_error_code: null,
    source_error_msg: null,
    config_version: 1,
    applied_version: 1,
    sync_status: 'SYNCED',
    sync_error_code: null,
    sync_error_message: null,
    zone_count: 1,
  };

  beforeEach(() => {
    service = new FrigateConfigService(new ConfigService());
  });

  it('bounds MediaMTX probing so short videos retain their opening recognition frames', () => {
    const relayed = YAML.parse(
      service.generateUpdatedConfig('', {
        camera: { ...mockCamera, source_type_val: 'VIDEO_FILE' },
        mediamtxRtspBaseUrl: 'rtsp://mediamtx:8554',
      }),
    ).cameras[mockCamera.slug].ffmpeg.inputs[0];
    const args: string[] = relayed.input_args;
    expect(
      args.slice(args.indexOf('-analyzeduration'), args.indexOf('-analyzeduration') + 2),
    ).toEqual(['-analyzeduration', '1000000']);
    expect(args.slice(args.indexOf('-probesize'), args.indexOf('-probesize') + 2)).toEqual([
      '-probesize',
      '32768',
    ]);
  });

  it('uses the MediaMTX relay for external RTSP so Frigate does not open a second camera session', () => {
    const config = YAML.parse(service.generateUpdatedConfig('', { camera: mockCamera }));
    const input = config.cameras[mockCamera.slug].ffmpeg.inputs[0];
    expect(new URL(input.path).host).toBe('mediamtx:8554');
    expect(new URL(input.path).pathname).toBe('/camera_cong_chinh');
    expect(input.input_args).toContain('-probesize');
  });

  it('allows a larger probe for browser webcam streams from MediaMTX', () => {
    const config = YAML.parse(
      service.generateUpdatedConfig('', {
        camera: { ...mockCamera, source_type_val: 'BROWSER_WEBCAM' },
        mediamtxRtspBaseUrl: 'rtsp://mediamtx:8554',
      }),
    );
    const args: string[] = config.cameras[mockCamera.slug].ffmpeg.inputs[0].input_args;
    expect(args.slice(args.indexOf('-probesize'), args.indexOf('-probesize') + 2)).toEqual([
      '-probesize',
      '500000',
    ]);
  });

  it('keeps recording before a fire even without a person or motion trigger when M3 is enabled', () => {
    const fireService = new FrigateConfigService(new ConfigService({ M3_ENABLED: 'true' }));
    const config = YAML.parse(fireService.generateUpdatedConfig('', { camera: mockCamera }));
    expect(config.cameras[mockCamera.slug].record.continuous.days).toBe(7);
  });

  it('honors an explicit recording disable and uses the camera retention instead of stale YAML retention', () => {
    const fireService = new FrigateConfigService(
      new ConfigService({ M3_ENABLED: 'true', PLAYBACK_CONTINUOUS_RECORDING_DAYS: 1 }),
    );
    const prior = `cameras:\n  ${mockCamera.slug}:\n    record:\n      continuous:\n        days: 3\n`;
    const config = YAML.parse(fireService.generateUpdatedConfig(prior, { camera: mockCamera }));
    expect(config.cameras[mockCamera.slug].record.continuous.days).toBe(7);
    const disabled = YAML.parse(
      fireService.generateUpdatedConfig('', {
        camera: mockCamera,
        settings: { recording_enabled: false },
      }),
    );
    expect(disabled.cameras[mockCamera.slug].record.enabled).toBe(false);
    expect(disabled.cameras[mockCamera.slug].record.continuous).toBeUndefined();
  });

  it('sinh cau hinh Frigate YAML hop le tu chuoi rong', () => {
    const yamlResult = service.generateUpdatedConfig('', {
      camera: mockCamera,
      mediamtxRtspBaseUrl: 'rtsp://mediamtx:8554',
    });

    const parsed = YAML.parse(yamlResult);
    expect(parsed.cameras).toBeDefined();
    expect(parsed.cameras.camera_cong_chinh).toBeDefined();
    expect(parsed.cameras.camera_cong_chinh.enabled).toBe(true);
    expect(new URL(parsed.cameras.camera_cong_chinh.ffmpeg.inputs[0].path).pathname).toBe(
      '/camera_cong_chinh',
    );
    expect(parsed.cameras.camera_cong_chinh.detect.fps).toBe(5);
    expect(parsed.cameras.camera_cong_chinh.detect.min_initialized).toBeGreaterThanOrEqual(2);
    expect(parsed.cameras.camera_cong_chinh.detect.max_disappeared).toBe(75);
    expect(parsed.cameras.camera_cong_chinh.detect.stationary).toEqual({
      interval: 50,
      threshold: 50,
    });
    expect(parsed.cameras.camera_cong_chinh.record.retain).toBeUndefined();
    expect(parsed.cameras.camera_cong_chinh.record.continuous.days).toBe(7);
    expect(parsed.cameras.camera_cong_chinh.record.detections.retain.days).toBe(7);
    expect(parsed.cameras.camera_cong_chinh.record.alerts.retain.days).toBe(7);
  });

  it('BAO TOAN 100% polygon zones cua Thanh vien C (US-12)', () => {
    const initialYaml = YAML.stringify({
      mqtt: { host: 'mosquitto' },
      cameras: {
        camera_cong_chinh: {
          ffmpeg: { inputs: [{ path: 'rtsp://old-url', roles: ['detect'] }] },
          zones: {
            zone_cong_truoc: {
              coordinates: '0.1,0.2,0.3,0.4,0.5,0.6',
              objects: ['person'],
            },
            zone_san_vuon: {
              coordinates: '0.6,0.7,0.8,0.9',
              objects: ['person', 'car'],
            },
          },
        },
      },
    });

    const updatedYaml = service.generateUpdatedConfig(initialYaml, {
      camera: {
        ...mockCamera,
        detect_width: 1920,
        detect_height: 1080,
        fps: 10,
      },
      mediamtxRtspBaseUrl: 'rtsp://mediamtx:8554',
    });

    const parsed = YAML.parse(updatedYaml);
    expect(parsed.mqtt.host).toBe('mosquitto');
    expect(parsed.cameras.camera_cong_chinh.detect.width).toBe(1920);
    expect(parsed.cameras.camera_cong_chinh.detect.fps).toBe(10);

    // Xac nhan vung giam sat cua Thanh vien C van nguyen ven
    expect(parsed.cameras.camera_cong_chinh.zones).toBeDefined();
    expect(parsed.cameras.camera_cong_chinh.zones.zone_cong_truoc).toEqual({
      coordinates: '0.1,0.2,0.3,0.4,0.5,0.6',
      objects: ['person'],
    });
    expect(parsed.cameras.camera_cong_chinh.zones.zone_san_vuon).toEqual({
      coordinates: '0.6,0.7,0.8,0.9',
      objects: ['person', 'car'],
    });
  });

  it('su dung dia chi trung chuyen MediaMTX cho nguon VIDEO_FILE hoac BROWSER_WEBCAM', () => {
    const videoCamera: CameraAggregateRecord = {
      ...mockCamera,
      slug: 'camera_hanh_lang',
      source_type_val: 'VIDEO_FILE',
      rtsp_url: '',
    };

    const yamlResult = service.generateUpdatedConfig('', {
      camera: videoCamera,
      mediamtxRtspBaseUrl: 'rtsp://mediamtx:8554',
    });

    const parsed = YAML.parse(yamlResult);
    expect(parsed.cameras.camera_hanh_lang.ffmpeg.inputs[0].path).toBe(
      'rtsp://mediamtx:8554/camera_hanh_lang',
    );
  });

  it('sinh zone RESTRICTED voi loitering_time va xoa zone app da bi xoa khoi DB', () => {
    const initialYaml = YAML.stringify({
      cameras: {
        camera_cong_chinh: {
          zones: {
            app_zone_cu: { coordinates: '0,0,1,0,1,1' },
            zone_ngoai_app: { coordinates: '0,0,0.2,0,0.2,0.2' },
          },
        },
      },
    });

    const updatedYaml = service.generateUpdatedConfig(initialYaml, {
      camera: mockCamera,
      settings: { managed_zone_slugs: ['app_zone_cu'] },
      zones: [
        {
          slug: 'restricted_stove',
          zoneType: 'RESTRICTED',
          polygon: [
            [0.4, 0.3],
            [0.95, 0.3],
            [0.95, 0.9],
          ],
          minDwellSeconds: 2,
          isEnabled: true,
        },
      ],
    });

    const zones = YAML.parse(updatedYaml).cameras.camera_cong_chinh.zones;
    expect(zones.app_zone_cu).toBeUndefined();
    expect(zones.zone_ngoai_app).toBeDefined();
    expect(zones.restricted_stove).toEqual({
      coordinates: '0.4,0.3,0.95,0.3,0.95,0.9',
      objects: ['person'],
      loitering_time: 2,
    });
  });

  it('nem loi khi cu phap YAML khong hop le', () => {
    const invalidYaml = 'invalid: [yaml: broken';

    expect(() =>
      service.generateUpdatedConfig(invalidYaml, {
        camera: mockCamera,
      }),
    ).toThrow('YAML cấu hình Frigate không hợp lệ');
  });

  it('checks the running stream input with Frigate-masked credentials', () => {
    const expected = service.generateUpdatedConfig('cameras: {}', { camera: mockCamera });
    const running = YAML.parse(expected);
    const input = running.cameras[mockCamera.slug].ffmpeg.inputs[0];
    input.path = input.path.replace(/\/\/[^/@]+@/, '//***:***@');
    expect(service.hasAppliedSettings(JSON.stringify(running), expected, mockCamera.slug)).toBe(
      true,
    );
    input.path += '/old-source';
    expect(service.hasAppliedSettings(JSON.stringify(running), expected, mockCamera.slug)).toBe(
      false,
    );
  });

  it('checks running detection settings even when the zone names already match', () => {
    const expected = service.generateUpdatedConfig('cameras: {}', { camera: mockCamera });
    const running = YAML.parse(expected);
    running.cameras[mockCamera.slug].detect.fps = 8;
    expect(
      (service as any).hasAppliedSettings(JSON.stringify(running), expected, mockCamera.slug),
    ).toBe(false);
    running.cameras[mockCamera.slug].detect.fps = 5;
    running.cameras[mockCamera.slug].objects.filters.person.min_score = 0.3;
    expect(
      (service as any).hasAppliedSettings(JSON.stringify(running), expected, mockCamera.slug),
    ).toBe(false);
    running.cameras[mockCamera.slug].objects.filters.person.min_score = '0.500';
    expect(
      (service as any).hasAppliedSettings(JSON.stringify(running), expected, mockCamera.slug),
    ).toBe(true);
  });

  it('respects explicit settings.max_disappeared_frames and preserves extra stationary fields', () => {
    const prior = YAML.stringify({
      cameras: {
        [mockCamera.slug]: {
          detect: {
            stationary: {
              max_frames: { default: 3000 },
            },
          },
        },
      },
    });
    const parsed = YAML.parse(
      service.generateUpdatedConfig(prior, {
        camera: mockCamera,
        settings: { max_disappeared_frames: 40 },
      }),
    );
    expect(parsed.cameras[mockCamera.slug].detect.max_disappeared).toBe(40);
    expect(parsed.cameras[mockCamera.slug].detect.stationary).toEqual({
      max_frames: { default: 3000 },
      interval: 50,
      threshold: 50,
    });
  });

  it('covers continuous recording validation, BROWSER_WEBCAM probesize, hasAppliedZones, hasSameConfig, and relay URL auth', () => {
    const m3Cfg = new FrigateConfigService({
      get: jest.fn((key: string, fallback: unknown) => {
        if (key === 'M3_ENABLED') return 'true';
        if (key === 'FIRE_CONTINUOUS_RECORDING_DAYS') return 10;
        if (key === 'PLAYBACK_CONTINUOUS_RECORDING_DAYS') return 30;
        return fallback;
      }),
    } as unknown as ConfigService);

    const yamlWebcam = m3Cfg.generateUpdatedConfig('cameras: {}', {
      camera: {
        ...mockCamera,
        source_type_val: 'BROWSER_WEBCAM',
        retention_days: undefined as unknown as number,
      },
    });
    const parsedWebcam = YAML.parse(yamlWebcam);
    expect(parsedWebcam.cameras[mockCamera.slug].ffmpeg.inputs[0].input_args).toContain('500000');
    expect(parsedWebcam.cameras[mockCamera.slug].record.continuous.days).toBe(30);

    // hasSameConfig & hasAppliedZones
    expect(m3Cfg.hasSameConfig(yamlWebcam, yamlWebcam)).toBe(true);
    expect(m3Cfg.hasAppliedZones('cameras: {}', mockCamera.slug, [], [])).toBe(true);
    expect(m3Cfg.hasAppliedZones('cameras: {}', mockCamera.slug, ['z_req'], [])).toBe(false);
    const withZones = m3Cfg.generateUpdatedConfig('cameras: {}', {
      camera: mockCamera,
      zones: [
        {
          slug: 'z_ok',
          zoneType: 'NORMAL',
          polygon: [
            [0, 0],
            [1, 0],
            [0, 1],
          ],
          isEnabled: true,
        },
      ],
    });
    expect(m3Cfg.hasAppliedZones(withZones, mockCamera.slug, ['z_ok'], ['z_gone'])).toBe(true);

    // Invalid PLAYBACK_CONTINUOUS_RECORDING_DAYS (> 90)
    expect(() =>
      m3Cfg.generateUpdatedConfig('cameras: {}', {
        camera: { ...mockCamera, retention_days: 120 },
      }),
    ).toThrow('Invalid PLAYBACK_CONTINUOUS_RECORDING_DAYS');
  });
});
