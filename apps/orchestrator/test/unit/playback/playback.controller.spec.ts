import { StreamableFile, UnauthorizedException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import type { AuthenticatedRequest } from '../../../src/auth/jwt-auth.guard';
import type { PlaybackMetadataService } from '../../../src/playback/playback-metadata.service';
import {
  PlaybackController,
  RecordingClipQuery,
  RecordingDayQuery,
} from '../../../src/playback/playback.controller';
import type { PlaybackService } from '../../../src/playback/playback.service';

describe('PlaybackController & DTOs', () => {
  const actor = { sub: 'owner-1', role: 'ADMIN' as const, email: 'owner@example.test' };
  const reqWithAuth = { auth: actor } as AuthenticatedRequest;
  const reqWithoutAuth = {} as AuthenticatedRequest;

  function buildController() {
    const playback = {
      cameras: jest.fn().mockResolvedValue({ data: [] }),
      day: jest.fn().mockResolvedValue({ cameraId: 'cam-1', date: '2026-12-06', segments: [] }),
      clip: jest.fn().mockResolvedValue(Buffer.from('mp4-bytes')),
    };
    const metadata = {
      interval: jest.fn().mockResolvedValue({ toleranceMs: 600, events: [], frames: [] }),
    };
    const controller = new PlaybackController(
      playback as unknown as PlaybackService,
      metadata as unknown as PlaybackMetadataService,
    );
    return { controller, playback, metadata };
  }

  it('rejects requests without auth context and forwards authorized calls cleanly', async () => {
    const { controller, playback, metadata } = buildController();

    expect(() => controller.cameras(reqWithoutAuth)).toThrow(UnauthorizedException);
    await expect(controller.cameras(reqWithAuth)).resolves.toEqual({ data: [] });
    expect(playback.cameras).toHaveBeenCalledWith(actor);

    await controller.day(reqWithAuth, 'cam-1', { date: '2026-12-06' });
    expect(playback.day).toHaveBeenCalledWith(actor, 'cam-1', '2026-12-06');

    await controller.metadataForInterval(reqWithAuth, 'cam-1', {
      startAt: '2026-12-06T00:00:00Z',
      endAt: '2026-12-06T00:01:00Z',
    });
    expect(metadata.interval).toHaveBeenCalledWith(
      actor,
      'cam-1',
      '2026-12-06T00:00:00Z',
      '2026-12-06T00:01:00Z',
    );

    const file = await controller.clip(reqWithAuth, 'cam-1', {
      startAt: '2026-12-06T00:00:00Z',
      endAt: '2026-12-06T00:01:00Z',
    });
    expect(file).toBeInstanceOf(StreamableFile);
    expect(file.getHeaders()).toMatchObject({
      type: 'video/mp4',
      disposition: 'inline',
    });
  });

  it('validates RecordingDayQuery and RecordingClipQuery format constraints', () => {
    expect(validateSync(plainToInstance(RecordingDayQuery, { date: '2026-12-06' }))).toHaveLength(
      0,
    );
    expect(
      validateSync(plainToInstance(RecordingDayQuery, { date: '12/06/2026' })),
    ).not.toHaveLength(0);

    expect(
      validateSync(
        plainToInstance(RecordingClipQuery, {
          startAt: '2026-12-06T00:00:00.000Z',
          endAt: '2026-12-06T00:01:00.000Z',
        }),
      ),
    ).toHaveLength(0);
    expect(
      validateSync(plainToInstance(RecordingClipQuery, { startAt: 'not-iso', endAt: 'bad-date' })),
    ).not.toHaveLength(0);
  });
});
