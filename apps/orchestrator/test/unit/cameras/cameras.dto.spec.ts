import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { ListCamerasQueryDto } from '../../../src/cameras/dto/list-cameras-query.dto';
import { TestRtspSourceDto } from '../../../src/cameras/dto/test-rtsp-source.dto';
import { UpdateCameraSourceDto } from '../../../src/cameras/dto/update-camera-source.dto';
import { UpdateCameraStateDto } from '../../../src/cameras/dto/update-camera-state.dto';
import { UpdateCameraDto } from '../../../src/cameras/dto/update-camera.dto';

describe('Cameras DTO validation & transforms', () => {
  it('transforms boolean strings and validates ListCamerasQueryDto', () => {
    const tTrue = plainToInstance(ListCamerasQueryDto, {
      deviceId: '11111111-1111-4111-8111-111111111111',
      isEnabled: 'true',
    });
    expect(tTrue.isEnabled).toBe(true);
    expect(validateSync(tTrue)).toHaveLength(0);

    const tFalse = plainToInstance(ListCamerasQueryDto, { isEnabled: 'false' });
    expect(tFalse.isEnabled).toBe(false);
    expect(validateSync(tFalse)).toHaveLength(0);

    const tBool = plainToInstance(ListCamerasQueryDto, { isEnabled: false });
    expect(tBool.isEnabled).toBe(false);

    const tOther = plainToInstance(ListCamerasQueryDto, { isEnabled: 'invalid', deviceId: 'bad' });
    expect(tOther.isEnabled).toBeUndefined();
    expect(validateSync(tOther)).toHaveLength(1);
  });

  it('validates TestRtspSourceDto, UpdateCameraStateDto, UpdateCameraSourceDto, and UpdateCameraDto', () => {
    expect(
      validateSync(
        plainToInstance(TestRtspSourceDto, { rtspUrl: 'rtsp://10.0.0.2/live', transport: 'TCP' }),
      ),
    ).toHaveLength(0);
    expect(
      validateSync(
        plainToInstance(TestRtspSourceDto, { rtspUrl: 'http://bad', transport: 'QUIC' }),
      ),
    ).toHaveLength(2);

    expect(validateSync(plainToInstance(UpdateCameraStateDto, { isEnabled: true }))).toHaveLength(
      0,
    );
    expect(validateSync(plainToInstance(UpdateCameraStateDto, { isEnabled: 'nope' }))).toHaveLength(
      1,
    );

    expect(
      validateSync(
        plainToInstance(UpdateCameraSourceDto, {
          sourceType: 'VIDEO_FILE',
          videoObjectId: '11111111-1111-4111-8111-111111111111',
          videoLoop: true,
          transport: 'TCP',
        }),
      ),
    ).toHaveLength(0);
    expect(
      validateSync(plainToInstance(UpdateCameraSourceDto, { sourceType: 'INVALID' })),
    ).toHaveLength(1);

    expect(
      validateSync(
        plainToInstance(UpdateCameraDto, {
          name: 'Cam 1',
          fps: 15,
          detectWidth: 1280,
          detectHeight: 720,
          retentionDays: 7,
        }),
      ),
    ).toHaveLength(0);
    expect(
      validateSync(plainToInstance(UpdateCameraDto, { fps: 99, retentionDays: 0 })),
    ).toHaveLength(2);
  });
});
