import type { Pool } from 'pg';
import { EventMediaRepository } from '../../../src/media/event-media.repository';
import { imageFormat } from '../../../src/media/image-format';

describe('imageFormat and EventMediaRepository', () => {
  it('detects PNG magic header and falls back to JPEG', () => {
    expect(imageFormat(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0]))).toEqual({
      extension: 'png',
      contentType: 'image/png',
    });
    expect(imageFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toEqual({
      extension: 'jpg',
      contentType: 'image/jpeg',
    });
  });

  function setup() {
    const pool = { query: jest.fn() };
    const repo = new EventMediaRepository(pool as unknown as Pool);
    return { repo, pool };
  }

  it('creates event_media with defaults and rethrows database errors', async () => {
    const { repo, pool } = setup();
    const record = { id: 'm1', event_id: 'e1' };
    pool.query.mockResolvedValueOnce({ rows: [record] });

    await expect(
      repo.createEventMedia({
        eventId: 'e1',
        mediaType: 'SNAPSHOT',
        bucket: 'b1',
        objectKey: 'k1',
        contentType: 'image/jpeg',
      }),
    ).resolves.toEqual(record);

    pool.query.mockRejectedValueOnce(new Error('insert failed'));
    await expect(
      repo.createEventMedia({
        eventId: 'e1',
        mediaType: 'CLIP',
        storageProvider: 'S3',
        bucket: 'b1',
        objectKey: 'k2',
        contentType: 'video/mp4',
        sizeBytes: 100,
        width: 640,
        height: 480,
        durationMs: 3000,
        checksumSha256: 'abc',
        expiresAt: new Date('2026-12-01T00:00:00Z'),
      }),
    ).rejects.toThrow('insert failed');
  });

  it('queries media and events by eventId and trackId', async () => {
    const { repo, pool } = setup();
    pool.query
      .mockResolvedValueOnce({ rows: [{ id: 'm1' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'm2' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'evt-1' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'evt-2' }] })
      .mockResolvedValueOnce({ rows: [] });

    await expect(repo.findMediaByEventId('e1', 10)).resolves.toEqual([{ id: 'm1' }]);
    await expect(repo.findMediaByEventIdAndType('e1', 'SNAPSHOT')).resolves.toEqual({ id: 'm2' });
    await expect(repo.findMediaByEventIdAndType('e1', 'CLIP')).resolves.toBeNull();
    await expect(repo.findEventByTrackId('t1')).resolves.toEqual({ id: 'evt-1' });
    await expect(repo.findEventByTrackId('missing')).resolves.toBeNull();
    await expect(repo.findEventById('evt-2')).resolves.toEqual({ id: 'evt-2' });
    await expect(repo.findEventById('missing')).resolves.toBeNull();
  });
});
