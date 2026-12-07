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

  it('allows a camera-bound WebRTC read token for an enabled media path', async () => {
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

  it('rechecks current read grants even while a viewer token remains valid', async () => {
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
  it('rejects unbound legacy read tokens', async () => {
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
  it('reads a camera-bound WebRTC token from the MediaMTX query payload', async () => {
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

  it('rejects a query token that is not bound to the requested camera', async () => {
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

  it('allows only a valid WebRTC publish token for its bound camera path', async () => {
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

  it('rejects a valid browser token after the camera source is disabled or changed', async () => {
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

  it('allows Frigate and FFmpeg RTSP access only with internal credentials on enabled paths', async () => {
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
  ])('rejects unauthorized media actions: %o', async (body) => {
    jest.mocked(mediaMtxService.verifyBrowserSession).mockReturnValue(false);
    await expect(controller.authorize(body)).rejects.toThrow(UnauthorizedException);
  });
});
