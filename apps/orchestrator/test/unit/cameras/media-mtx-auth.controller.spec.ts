import { UnauthorizedException } from '@nestjs/common';
import { MediaMtxAuthController } from '../../../src/camera-sources/media-mtx-auth.controller';
import { MediaMtxService } from '../../../src/camera-sources/media-mtx.service';
import { CameraSourcesRepository } from '../../../src/camera-sources/camera-sources.repository';

describe('MediaMtxAuthController', () => {
  let controller: MediaMtxAuthController;
  const mediaMtxService = {
    verifyBrowserSession: jest.fn(),
    verifyBrowserReadSession: jest.fn(),
    getBrowserReadActor: jest.fn(),
    verifyInternalStreamCredentials: jest.fn(),
  } as unknown as MediaMtxService;
  const cameraSourcesRepository = {
    isEnabledMediaPath: jest.fn(),
  } as unknown as CameraSourcesRepository;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(mediaMtxService.getBrowserReadActor).mockReturnValue('actor-id');
    jest.mocked(mediaMtxService.verifyInternalStreamCredentials).mockReturnValue(false);
    jest.mocked(mediaMtxService.verifyBrowserReadSession).mockReturnValue(false);
    controller = new MediaMtxAuthController(mediaMtxService, cameraSourcesRepository);
  });

  it('cho phép token đọc WebRTC gắn với camera đối với media path đang bật', async () => {
    jest.mocked(mediaMtxService.verifyBrowserReadSession).mockReturnValue(true);
    jest.mocked(cameraSourcesRepository.isEnabledMediaPath).mockResolvedValue(true);

    await expect(
      controller.authorize({
        action: 'read',
        protocol: 'webrtc',
        path: 'cam_front',
        token: 'viewer-token',
      }),
    ).resolves.toBeUndefined();
    expect(mediaMtxService.verifyBrowserReadSession).toHaveBeenCalledWith(
      'cam_front',
      'viewer-token',
    );
    expect(cameraSourcesRepository.isEnabledMediaPath).toHaveBeenCalledWith(
      'cam_front',
      'read',
      'actor-id',
    );
  });

  it('kiểm tra lại quyền đọc hiện tại ngay cả khi viewer token vẫn còn hiệu lực', async () => {
    jest.mocked(mediaMtxService.verifyBrowserReadSession).mockReturnValue(true);
    jest.mocked(cameraSourcesRepository.isEnabledMediaPath).mockResolvedValue(false);
    await expect(
      controller.authorize({
        action: 'read',
        protocol: 'webrtc',
        path: 'cam_front',
        token: 'issued-before-revocation',
      }),
    ).rejects.toThrow(UnauthorizedException);
    expect(cameraSourcesRepository.isEnabledMediaPath).toHaveBeenCalledWith(
      'cam_front',
      'read',
      'actor-id',
    );
  });
  it('từ chối các token đọc cũ không gắn với actor (unbound)', async () => {
    jest.mocked(mediaMtxService.verifyBrowserReadSession).mockReturnValue(true);
    jest.mocked(mediaMtxService.getBrowserReadActor).mockReturnValue(null);
    await expect(
      controller.authorize({
        action: 'read',
        protocol: 'webrtc',
        path: 'cam_front',
        token: 'unbound',
      }),
    ).rejects.toThrow(UnauthorizedException);
    expect(cameraSourcesRepository.isEnabledMediaPath).not.toHaveBeenCalled();
  });
  it('đọc token WebRTC gắn với camera từ payload query của MediaMTX', async () => {
    jest.mocked(mediaMtxService.verifyBrowserReadSession).mockReturnValue(true);
    jest.mocked(cameraSourcesRepository.isEnabledMediaPath).mockResolvedValue(true);

    await expect(
      controller.authorize({
        action: 'read',
        protocol: 'webrtc',
        path: 'cam_front',
        query: 'token=viewer-token&autoplay=true',
      }),
    ).resolves.toBeUndefined();
    expect(mediaMtxService.verifyBrowserReadSession).toHaveBeenCalledWith(
      'cam_front',
      'viewer-token',
    );
  });

  it('từ chối query token không gắn với camera được yêu cầu', async () => {
    jest.mocked(mediaMtxService.verifyBrowserReadSession).mockReturnValue(false);

    await expect(
      controller.authorize({
        action: 'read',
        protocol: 'webrtc',
        path: 'cam_other',
        query: 'token=viewer-token',
      }),
    ).rejects.toThrow(UnauthorizedException);
    expect(cameraSourcesRepository.isEnabledMediaPath).not.toHaveBeenCalled();
  });

  it('chỉ cho phép token publish WebRTC hợp lệ cho camera path được gắn với nó', async () => {
    jest.mocked(mediaMtxService.verifyBrowserSession).mockReturnValue(true);
    jest.mocked(cameraSourcesRepository.isEnabledMediaPath).mockResolvedValue(true);

    await expect(
      controller.authorize({
        action: 'publish',
        protocol: 'webrtc',
        path: 'cam_front',
        token: 'short-lived-token',
      }),
    ).resolves.toBeUndefined();
    expect(mediaMtxService.verifyBrowserSession).toHaveBeenCalledWith(
      'cam_front',
      'short-lived-token',
    );
    expect(cameraSourcesRepository.isEnabledMediaPath).toHaveBeenCalledWith(
      'cam_front',
      'publish_browser',
    );
  });

  it('từ chối browser token hợp lệ sau khi nguồn camera bị tắt hoặc thay đổi', async () => {
    jest.mocked(mediaMtxService.verifyBrowserSession).mockReturnValue(true);
    jest.mocked(cameraSourcesRepository.isEnabledMediaPath).mockResolvedValue(false);

    await expect(
      controller.authorize({
        action: 'publish',
        protocol: 'webrtc',
        path: 'cam_front',
        token: 'short-lived-token',
      }),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('chỉ cho phép Frigate và FFmpeg truy cập RTSP khi có thông tin xác thực nội bộ trên các path đang bật', async () => {
    jest.mocked(mediaMtxService.verifyInternalStreamCredentials).mockReturnValue(true);
    jest.mocked(cameraSourcesRepository.isEnabledMediaPath).mockResolvedValue(true);

    await expect(
      controller.authorize({
        action: 'read',
        protocol: 'rtsp',
        path: 'cam_front',
        user: 'cam-internal',
        password: 'secret',
      }),
    ).resolves.toBeUndefined();
    expect(cameraSourcesRepository.isEnabledMediaPath).toHaveBeenCalledWith('cam_front', 'read');
  });

  it.each([
    { action: 'publish', protocol: 'webrtc', path: 'cam_other', token: 'invalid' },
    { action: 'read', protocol: 'webrtc', path: 'cam_front', token: 'short-lived-token' },
    { action: 'publish', protocol: 'rtsp', path: 'cam_front', token: 'short-lived-token' },
  ])('từ chối các hành động media chưa được cấp phép: %o', async (body) => {
    jest.mocked(mediaMtxService.verifyBrowserSession).mockReturnValue(false);
    await expect(controller.authorize(body)).rejects.toThrow(UnauthorizedException);
  });
});
