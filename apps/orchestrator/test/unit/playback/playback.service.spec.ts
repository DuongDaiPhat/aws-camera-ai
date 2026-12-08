import { ConfigService } from '@nestjs/config';
import { PlaybackService, recordingSegments } from '../../../src/playback/playback.service';
import { PlaybackRepository } from '../../../src/playback/playback.repository';
import type {
  RecordingArchive,
  ArchiveCamera,
  PlaybackActor,
} from '../../../src/playback/playback.types';
describe('Recording archive policy and gaps', () => {
  const camera: ArchiveCamera = {
    id: 'camera',
    slug: 'private-slug',
    name: 'Home',
    timeZone: 'Asia/Ho_Chi_Minh',
    isEnabled: false,
    recordingEnabled: false,
    retentionDays: 7,
  };
  const actor: PlaybackActor = { sub: 'viewer', role: 'VIEWER', email: 'viewer@example.test' };
  const repo = { cameras: jest.fn() };
  const archive: jest.Mocked<RecordingArchive> = { list: jest.fn(), clip: jest.fn() };
  const service = new PlaybackService(
    repo as unknown as PlaybackRepository,
    archive,
    new ConfigService(),
  );
  beforeEach(() => {
    jest.clearAllMocks();
    repo.cameras.mockResolvedValue([camera]);
  });
  it('returns and grows saved footage while the same camera remains enabled and receiving', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-17T12:00:00Z'));
    const start = Date.parse('2026-11-17T10:00:00Z') / 1000;
    const receiving = jest.fn().mockResolvedValue(true);
    const activeArchive = {
      list: jest.fn().mockResolvedValue([{ start, end: start + 600, motion: false }]),
      clip: jest.fn(),
      receivingFrames: receiving,
    };
    const activeRepo = {
      cameras: jest
        .fn()
        .mockResolvedValue([{ ...camera, isEnabled: true, recordingEnabled: true }]),
    };
    const activeService = new PlaybackService(
      activeRepo as unknown as PlaybackRepository,
      activeArchive,
      new ConfigService(),
    );
    try {
      const first = await activeService.day(actor, 'camera', '2026-11-17');
      expect(first.sourceStatus).toBe('receiving');
      expect(first.segments[0].startAt).toBe(new Date(start * 1000).toISOString());
      activeArchive.list.mockResolvedValue([{ start, end: start + 7190, motion: false }]);
      const latest = await activeService.day(actor, 'camera', '2026-11-17');
      expect(Date.parse(latest.segments.at(-1)!.endAt)).toBe((start + 7190) * 1000);
      expect(activeRepo.cameras.mock.results).toHaveLength(2);
      expect(latest.sourceStatus).toBe('receiving');
    } finally {
      now.mockRestore();
    }
  });
  it('hides inaccessible cameras and never reads the archive', async () => {
    repo.cameras.mockResolvedValue([]);
    await expect(service.day(actor, 'other', '2026-11-16')).rejects.toThrow('Không tìm thấy');
    expect(archive.list).not.toHaveBeenCalled();
    expect(repo.cameras).toHaveBeenCalledWith(actor, 'other');
  });
  it('keeps retained recordings accessible when recording is now disabled', async () => {
    archive.list.mockResolvedValue([{ start: 1794841670, end: 1794841680, motion: true }]);
    const day = await service.day(actor, 'camera', '2026-11-16');
    expect(day.segments).toHaveLength(1);
    expect(day.dayStartAt).toBe('2026-11-15T17:00:00.000Z');
  });
  it('does not send internal archive names to the browser', async () => {
    expect((await service.cameras(actor)).data[0]).not.toHaveProperty('slug');
  });
  it('does not invent footage in a future day', async () => {
    const day = await service.day(actor, 'camera', '2099-01-01');
    expect(day.segments).toEqual([]);
    expect(archive.list).not.toHaveBeenCalled();
  });
  it('rejects a clip crossing a real recording gap', async () => {
    archive.list.mockResolvedValue([
      { start: 100, end: 110, motion: false },
      { start: 113, end: 120, motion: false },
    ]);
    await expect(
      service.clip(actor, 'camera', new Date(100000).toISOString(), new Date(120000).toISOString()),
    ).rejects.toThrow('không có đủ');
    expect(archive.clip).not.toHaveBeenCalled();
  });
  it('rejects unbounded clips before calling Frigate', async () => {
    await expect(
      service.clip(actor, 'camera', new Date(100000).toISOString(), new Date(400000).toISOString()),
    ).rejects.toThrow('không hợp lệ');
    expect(archive.list).not.toHaveBeenCalled();
  });
  it('passes only an authorized fully retained interval to the video adapter', async () => {
    archive.list.mockResolvedValue([{ start: 100, end: 110, motion: false }]);
    archive.clip.mockResolvedValue(Buffer.from('mp4'));
    await expect(
      service.clip(actor, 'camera', new Date(100000).toISOString(), new Date(110000).toISOString()),
    ).resolves.toEqual(Buffer.from('mp4'));
    expect(archive.clip).toHaveBeenCalledWith('private-slug', 100, 110);
  });
  it('splits large records but preserves gaps and trims day boundaries', () => {
    const result = recordingSegments(
      [
        { start: 0, end: 300, motion: true },
        { start: 303, end: 320, motion: false },
      ],
      10,
      310,
      120,
    );
    expect(result.map((s) => s.durationSeconds)).toEqual([120, 120, 50, 7]);
    expect(result[3]?.startAt).toBe(new Date(303000).toISOString());
  });

  it('handles receivingFrames=false, rejecting receivingFrames, and overlapping segment merge', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-17T12:00:00Z'));
    const dayStart = Date.parse('2026-11-16T17:00:00Z') / 1000;
    const receiving = jest
      .fn()
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('probe down'));
    const mockArchive: RecordingArchive = {
      list: jest.fn().mockResolvedValue([
        { start: dayStart - 5, end: dayStart + 10, motion: false },
        { start: dayStart + 5, end: dayStart + 20, motion: true },
        { start: dayStart + 100, end: dayStart + 90, motion: false },
      ]),
      clip: jest.fn(),
      receivingFrames: receiving,
    };
    const svc = new PlaybackService(
      repo as unknown as PlaybackRepository,
      mockArchive,
      new ConfigService(),
    );
    try {
      const noFrames = await svc.day(actor, 'camera', '2026-11-17');
      expect(noFrames.sourceStatus).toBe('no_frames');
      expect(noFrames.segments).toHaveLength(1);
      expect(noFrames.segments[0]).toMatchObject({ durationSeconds: 20, hasMotion: true });

      const unavail = await svc.day(actor, 'camera', '2026-11-17');
      expect(unavail.sourceStatus).toBe('unavailable');
    } finally {
      now.mockRestore();
    }
  });

  it('validates invalid clip dates, reversed ranges, future ends, and leading gaps', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(200_000);
    try {
      await expect(
        service.clip(actor, 'camera', 'bad', new Date(110000).toISOString()),
      ).rejects.toThrow('không hợp lệ');
      await expect(
        service.clip(
          actor,
          'camera',
          new Date(120000).toISOString(),
          new Date(110000).toISOString(),
        ),
      ).rejects.toThrow('không hợp lệ');
      await expect(
        service.clip(
          actor,
          'camera',
          new Date(190000).toISOString(),
          new Date(210000).toISOString(),
        ),
      ).rejects.toThrow('không hợp lệ');

      archive.list.mockResolvedValueOnce([{ start: 105, end: 110, motion: false }]);
      await expect(
        service.clip(
          actor,
          'camera',
          new Date(100000).toISOString(),
          new Date(110000).toISOString(),
        ),
      ).rejects.toThrow('không có đủ');
    } finally {
      now.mockRestore();
    }
  });

  it('caches closed historical days within TTL, coalesces concurrent reads, and keeps RBAC strict', async () => {
    let fakeNow = Date.parse('2026-12-08T05:00:00Z');
    const now = jest.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    const histStart = Date.parse('2026-12-05T01:00:00Z') / 1000;
    let resolveList!: (value: Array<{ start: number; end: number; motion: boolean }>) => void;
    const histArchive: jest.Mocked<RecordingArchive> = {
      list: jest.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveList = resolve;
          }),
      ),
      clip: jest.fn(),
    };
    const svc = new PlaybackService(
      repo as unknown as PlaybackRepository,
      histArchive,
      new ConfigService({ PLAYBACK_ARCHIVE_CACHE_TTL_MS: '60000' }),
    );
    try {
      const pendingA = svc.day(actor, 'camera', '2026-12-05');
      const pendingB = svc.day(actor, 'camera', '2026-12-05');
      await new Promise((resolve) => setImmediate(resolve));
      expect(histArchive.list).toHaveBeenCalledTimes(1);
      resolveList([{ start: histStart, end: histStart + 120, motion: true }]);
      const [resA, resB] = await Promise.all([pendingA, pendingB]);
      expect(resA.segments).toHaveLength(1);
      expect(resB.segments).toEqual(resA.segments);

      // Subsequent read within 60s TTL serves from cache without calling Frigate
      const cachedRes = await svc.day(actor, 'camera', '2026-12-05');
      expect(cachedRes.segments).toHaveLength(1);
      expect(histArchive.list).toHaveBeenCalledTimes(1);

      // Unauthorized actor still rejected even when cache is warm
      repo.cameras.mockResolvedValueOnce([]);
      await expect(svc.day(actor, 'camera', '2026-12-05')).rejects.toThrow('Không tìm thấy');

      // Expiry triggers a fresh Frigate lookup
      fakeNow += 61_000;
      histArchive.list.mockResolvedValueOnce([
        { start: histStart, end: histStart + 240, motion: false },
      ]);
      const refreshed = await svc.day(actor, 'camera', '2026-12-05');
      expect(histArchive.list).toHaveBeenCalledTimes(2);
      expect(refreshed.segments).toHaveLength(2);
    } finally {
      now.mockRestore();
    }
  });

  it('does not cache archive failures so subsequent retries recover immediately', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-08T05:00:00Z'));
    const histStart = Date.parse('2026-12-05T01:00:00Z') / 1000;
    const flakyArchive: jest.Mocked<RecordingArchive> = {
      list: jest
        .fn()
        .mockRejectedValueOnce(new Error('Frigate transient 503'))
        .mockResolvedValueOnce([{ start: histStart, end: histStart + 60, motion: false }]),
      clip: jest.fn(),
    };
    const svc = new PlaybackService(
      repo as unknown as PlaybackRepository,
      flakyArchive,
      new ConfigService(),
    );
    try {
      await expect(svc.day(actor, 'camera', '2026-12-05')).rejects.toThrow('Frigate transient 503');
      const recovered = await svc.day(actor, 'camera', '2026-12-05');
      expect(recovered.segments).toHaveLength(1);
      expect(flakyArchive.list).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });
});
