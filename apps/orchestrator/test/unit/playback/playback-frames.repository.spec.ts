import type { DatabaseService } from '../../../src/database/database.service';
import { PlaybackFramesRepository } from '../../../src/playback/playback-frames.repository';

describe('PlaybackFramesRepository', () => {
  it('executes parameterized SQL queries for cameras, insert, prune, frames, and events', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [{ id: 'row-1' }] });
    const repo = new PlaybackFramesRepository({ query } as unknown as DatabaseService);

    await expect(repo.cameras(100)).resolves.toEqual([{ id: 'row-1' }]);
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('FROM cameras c'), [100]);

    const boxes = [
      { label: 'person' as const, x: 0.1, y: 0.2, width: 0.3, height: 0.4, confidence: 0.9 },
    ];
    await repo.insert('cam-1', 1_700_000_000_000, boxes);
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('INSERT INTO playback_frames'), [
      'cam-1',
      1_700_000_000_000,
      JSON.stringify(boxes),
    ]);

    await repo.prune(7, 5000);
    expect(query).toHaveBeenLastCalledWith(
      expect.stringContaining('DELETE FROM playback_frames'),
      [7, 5000],
    );

    await expect(repo.frames('cam-1', 1000, 2000, 1000)).resolves.toEqual([{ id: 'row-1' }]);
    expect(query).toHaveBeenLastCalledWith(
      expect.stringContaining('FROM playback_frames WHERE camera_id=$1'),
      ['cam-1', 1000, 2000, 1000],
    );

    await expect(repo.events('cam-1', 1000, 2000, 200)).resolves.toEqual([{ id: 'row-1' }]);
    expect(query).toHaveBeenLastCalledWith(
      expect.stringContaining('FROM events WHERE camera_id=$1'),
      ['cam-1', 1000, 2000, 200],
    );
  });
});
