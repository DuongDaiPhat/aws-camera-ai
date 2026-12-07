import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  incidentMetadata,
  PlaybackMetadataService,
} from '../../../src/playback/playback-metadata.service';
import { PlaybackService } from '../../../src/playback/playback.service';
import { PlaybackFramesRepository } from '../../../src/playback/playback-frames.repository';

describe('Incident geometry in recordings', () => {
  const box = { x: 0.1, y: 0.2, width: 0.3, height: 0.4 };
  const at = new Date('2026-11-17T10:00:00Z');
  const actor = { sub: 'viewer', role: 'VIEWER' as const, email: 'viewer@example.test' };

  it.each([
    ['FALL_DETECTED', 'fall'],
    ['FIRE_SMOKE_DETECTED', 'fire'],
  ])('uses the confirmed historical timestamp for %s', (type, label) => {
    const result = incidentMetadata([
      {
        id: 'event',
        event_type: type,
        detected_at: at,
        ai_results: [
          {
            status: 'SUCCESS',
            label: type,
            confidence: 0.95,
            boundingBox: box,
            metadata: { confirmedAt: at.toISOString() },
          },
        ],
      },
    ]);
    expect(result.frames).toEqual([
      { at: at.toISOString(), boxes: [{ ...box, label, confidence: 0.95 }] },
    ]);
  });

  it('handles non-array ai_results, invalid incident items, and falls back event label to person', () => {
    const result = incidentMetadata([
      { id: 'e-person', event_type: 'ZONE_INTRUSION', detected_at: at, ai_results: null },
      {
        id: 'e-bad-items',
        event_type: 'FALL_DETECTED',
        detected_at: at,
        ai_results: [
          null,
          { status: 'FAILED', metadata: {} },
          { status: 'SUCCESS', metadata: null },
          {
            status: 'SUCCESS',
            label: 'OTHER',
            metadata: { confirmedAt: at.toISOString() },
            boundingBox: box,
          },
          {
            status: 'SUCCESS',
            label: 'FALL_DETECTED',
            metadata: { confirmedAt: 'not-a-date' },
            boundingBox: box,
          },
          {
            status: 'SUCCESS',
            label: 'FALL_DETECTED',
            confidence: 0.9,
            boundingBox: { x: 2, y: 0, width: 0.1, height: 0.1 },
            metadata: { confirmedAt: at.toISOString() },
          },
        ],
      },
    ]);
    expect(result.events[0]).toEqual({
      id: 'e-person',
      label: 'person',
      at: at.toISOString(),
    });
    expect(result.frames).toEqual([]);
  });

  it('checks camera authorization and rejects invalid interval ranges', async () => {
    const playback = { authorizedCamera: jest.fn().mockRejectedValue(new Error('Forbidden')) },
      repo = { frames: jest.fn(), events: jest.fn() };
    const service = new PlaybackMetadataService(
      playback as unknown as PlaybackService,
      repo as unknown as PlaybackFramesRepository,
      new ConfigService(),
    );
    await expect(
      service.interval(
        actor,
        'camera',
        at.toISOString(),
        new Date(at.getTime() + 10000).toISOString(),
      ),
    ).rejects.toThrow('Forbidden');
    expect(repo.frames).not.toHaveBeenCalled();

    playback.authorizedCamera.mockResolvedValue({ id: 'camera', slug: 'cam' });
    await expect(service.interval(actor, 'camera', 'bad', at.toISOString())).rejects.toThrow(
      BadRequestException,
    );
    await expect(
      service.interval(actor, 'camera', at.toISOString(), at.toISOString()),
    ).rejects.toThrow(BadRequestException);
    await expect(
      service.interval(
        actor,
        'camera',
        at.toISOString(),
        new Date(at.getTime() + 121_000).toISOString(),
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('merges stored playback frames and incident frames sorted chronologically', async () => {
    const tLater = new Date('2026-11-17T10:00:05Z');
    const playback = { authorizedCamera: jest.fn().mockResolvedValue({ id: 'camera' }) };
    const repo = {
      frames: jest.fn().mockResolvedValue([
        {
          at: tLater,
          boxes: [{ label: 'person', x: 0.2, y: 0.2, width: 0.2, height: 0.2, confidence: 0.8 }],
        },
      ]),
      events: jest.fn().mockResolvedValue([
        {
          id: 'ev-1',
          event_type: 'FALL_DETECTED',
          detected_at: at,
          ai_results: [
            {
              status: 'SUCCESS',
              label: 'FALL_DETECTED',
              confidence: 0.95,
              boundingBox: box,
              metadata: { confirmedAt: at.toISOString() },
            },
          ],
        },
      ]),
    };
    const service = new PlaybackMetadataService(
      playback as unknown as PlaybackService,
      repo as unknown as PlaybackFramesRepository,
      new ConfigService(),
    );

    const meta = await service.interval(
      actor,
      'camera',
      at.toISOString(),
      new Date(at.getTime() + 10_000).toISOString(),
    );
    expect(meta.toleranceMs).toBe(600);
    expect(meta.events).toHaveLength(1);
    expect(meta.frames.map((f) => f.at)).toEqual([at.toISOString(), tLater.toISOString()]);
  });
});
