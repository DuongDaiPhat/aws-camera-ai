import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { MediaMtxService } from '../../../src/camera-sources/media-mtx.service';

describe('MediaMtxService (Slice CAM)', () => {
  let service: MediaMtxService;

  beforeEach(async () => {
    const mockConfigService = {
      get: jest.fn((key: string, defaultVal: string) => {
        if (key === 'MEDIAMTX_WEBRTC_URL') return 'http://localhost:8889';
        if (key === 'MEDIAMTX_RTSP_URL') return 'rtsp://localhost:8554';
        return defaultVal;
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [MediaMtxService, { provide: ConfigService, useValue: mockConfigService }],
    }).compile();

    service = module.get<MediaMtxService>(MediaMtxService);
  });

  it('recognizes the same internal MediaMTX path across local aliases', () => {
    expect(service.isOwnRtspPath('cam_test', 'rtsp://127.0.0.1:8554/cam_test')).toBe(true);
    expect(service.isOwnRtspPath('cam_test', 'rtsp://mediamtx:8554/cam_test/')).toBe(true);
    expect(service.isOwnRtspPath('cam_test', 'rtsp://mediamtx:8554/cam_other')).toBe(false);
    expect(service.isOwnRtspPath('cam_test', 'rtsp://192.0.2.12:8554/cam_test')).toBe(false);
  });

  describe('createBrowserSession', () => {
    it('tra ve publishUrl WHIP va streamKey voi slug hop le', () => {
      const session = service.createBrowserSession('cam_living_room');

      expect(session.publishUrl).toBe('http://localhost:8889/cam_living_room/whip');
      expect(session.streamKey).toBe('cam_living_room');
      expect(session.token).toBeDefined();
      expect(session.token.length).toBeGreaterThan(10);
      expect(new Date(session.expiresAt).getTime()).toBeGreaterThan(Date.now());
    });

    it('nem BadRequestException khi slug chua ky tu khong hop le', () => {
      expect(() => service.createBrowserSession('Cam Living Room')).toThrow(BadRequestException);
      expect(() => service.createBrowserSession('123_invalid')).toThrow(BadRequestException);
      expect(() => service.createBrowserSession('a')).toThrow(BadRequestException);
    });
  });

  describe('createBrowserReadSession', () => {
    it('tao URL xem WebRTC kem token ngan han va gioi han dung camera', () => {
      const session = service.createBrowserReadSession('cam_living_room');

      expect(session.streamUrl).toContain('http://localhost:8889/cam_living_room');
      expect(session.streamUrl).toContain(`token=${session.token}`);
      expect(service.verifyBrowserReadSession('cam_living_room', session.token)).toBe(true);
      expect(service.verifyBrowserReadSession('cam_other', session.token)).toBe(false);
    });

    it('tai su dung phien doc con han de player khong ket noi lai moi lan poll', () => {
      const first = service.createBrowserReadSession('cam_living_room', 'camera-id-1');
      const second = service.createBrowserReadSession('cam_living_room', 'camera-id-1');

      expect(second.token).toBe(first.token);
      expect(second.streamUrl).toBe(first.streamUrl);
    });
  });

  it('isolates read tokens by viewer while preserving each player session', () => {
    const first = service.createBrowserReadSession('cam_front', 'camera-id', 'viewer-one');
    const second = service.createBrowserReadSession('cam_front', 'camera-id', 'viewer-two');
    expect(first.token).not.toBe(second.token);
    expect(service.getBrowserReadActor('cam_front', first.token)).toBe('viewer-one');
    expect(service.createBrowserReadSession('cam_front', 'camera-id', 'viewer-one').token).toBe(
      first.token,
    );
  });
  describe('Session Token Security & Revocation', () => {
    it('verifyBrowserSession tra ve true voi token hop le', () => {
      const session = service.createBrowserSession('cam_test', 'camera-id-1');
      expect(service.verifyBrowserSession('cam_test', session.token)).toBe(true);
    });

    it('verifyBrowserSession tra ve false voi token sai hoac slug khac', () => {
      const session = service.createBrowserSession('cam_test', 'camera-id-1');
      expect(service.verifyBrowserSession('cam_other', session.token)).toBe(false);
      expect(service.verifyBrowserSession('cam_test', 'invalid-token')).toBe(false);
    });

    it('revokeBrowserSession thu hoi session thanh cong', () => {
      const session = service.createBrowserSession('cam_test', 'camera-id-1');
      expect(service.revokeBrowserSession('camera-id-1')).toBe(true);
      expect(service.verifyBrowserSession('cam_test', session.token)).toBe(false);
    });
  });

  describe('getPublishRtspUrl', () => {
    it('tra ve URL RTSP publish len MediaMTX', () => {
      const url = service.getPublishRtspUrl('cam_test');
      expect(url).toBe('rtsp://cam-internal:local-dev-password@localhost:8554/cam_test');
    });
  });

  describe('Expiration, internal credentials, and malformed RTSP URL guards', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('expires and revokes WHIP publish & read tokens cleanly and handles missing sessions', () => {
      let now = 1_000_000;
      jest.spyOn(Date, 'now').mockImplementation(() => now);

      expect(service.hasActiveSession('missing-cam')).toBe(false);
      expect(service.revokeBrowserSession('missing-cam')).toBe(false);
      expect(service.getBrowserReadActor('cam_test', 'unknown-token')).toBeNull();

      const publish = service.createBrowserSession('cam_test', 'cam-exp');
      expect(service.hasActiveSession('cam-exp')).toBe(true);

      const read = service.createBrowserReadSession('cam_test', 'cam-exp');
      expect(service.getBrowserReadActor('cam_test', read.token)).toBeNull();

      now += 11 * 60 * 1000; // past both 2m read and 10m publish expiry
      expect(service.hasActiveSession('cam-exp')).toBe(false);
      expect(service.verifyBrowserSession('cam_test', publish.token)).toBe(false);
      expect(service.verifyBrowserReadSession('cam_test', read.token)).toBe(false);
    });

    it('rejects unparseable URLs in isOwnRtspPath and verifies internal credentials', () => {
      expect(service.isOwnRtspPath('cam_test', 'not a valid url')).toBe(false);
      expect(service.verifyInternalStreamCredentials('cam-internal', 'local-dev-password')).toBe(
        true,
      );
      expect(
        service.verifyInternalStreamCredentials('cam-internal', 'change-this-local-secret'),
      ).toBe(true);
      expect(service.verifyInternalStreamCredentials('wrong-user', 'local-dev-password')).toBe(
        false,
      );
      expect(service.verifyInternalStreamCredentials('cam-internal', 'wrong-pass')).toBe(false);
    });
  });
});
