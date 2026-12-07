import type { ConfigService } from '@nestjs/config';
import { playbackLimit } from '../../../src/playback/playback-config';

describe('playbackLimit', () => {
  it('returns configured positive safe integers or defaults and rejects non-positive/NaN values', () => {
    const config = (map: Record<string, unknown>) =>
      ({
        get: jest.fn((key: string, fallback: number) => (key in map ? map[key] : fallback)),
      }) as unknown as ConfigService;

    expect(playbackLimit(config({}), 'PLAYBACK_MAX_CLIP_SECONDS', 120)).toBe(120);
    expect(
      playbackLimit(config({ PLAYBACK_MAX_CLIP_SECONDS: '300' }), 'PLAYBACK_MAX_CLIP_SECONDS', 120),
    ).toBe(300);

    for (const bad of ['', '0', '-5', '12.5', 'not-a-number', Infinity]) {
      expect(() => playbackLimit(config({ PLAYBACK_LIMIT: bad }), 'PLAYBACK_LIMIT', 10)).toThrow(
        'PLAYBACK_LIMIT must be a positive safe integer',
      );
    }
  });
});
