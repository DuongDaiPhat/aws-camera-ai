import { playbackLimit } from './playback-config';
import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PlaybackRepository } from './playback.repository';
import {
  RECORDING_ARCHIVE,
  type RecordingArchive,
  type PlaybackActor,
  type PlaybackCamera,
  type ArchiveCamera,
  type RecordingDay,
  type RecordingSegment,
  type ArchiveInterval,
} from './playback.types';
import { recordingDayBounds } from './playback-time';
export function recordingSegments(
  intervals: ArchiveInterval[],
  start: number,
  end: number,
  maxSeconds: number,
): RecordingSegment[] {
  const merged: ArchiveInterval[] = [];
  for (const raw of intervals) {
    const item = { ...raw, start: Math.max(start, raw.start), end: Math.min(end, raw.end) };
    if (item.start >= item.end) continue;
    const previous = merged[merged.length - 1];
    if (previous && item.start <= previous.end) {
      previous.end = Math.max(previous.end, item.end);
      previous.motion ||= item.motion;
    } else merged.push(item);
  }
  const segments: RecordingSegment[] = [];
  for (const item of merged)
    for (let at = item.start; at < item.end; at += maxSeconds) {
      const to = Math.min(at + maxSeconds, item.end);
      segments.push({
        id: String(at),
        startAt: new Date(at * 1000).toISOString(),
        endAt: new Date(to * 1000).toISOString(),
        durationSeconds: to - at,
        hasMotion: item.motion,
      });
    }
  return segments;
}
const DEFAULT_ARCHIVE_CACHE_TTL_MS = 60_000;
const DEFAULT_ARCHIVE_CACHE_MAX_ENTRIES = 128;

interface CachedRecordingDay {
  segments: RecordingSegment[];
  expiresAt: number;
}

@Injectable()
export class PlaybackService {
  private readonly daySegmentsCache = new Map<string, CachedRecordingDay>();
  private readonly inFlightDayLoads = new Map<string, Promise<RecordingSegment[]>>();

  constructor(
    private readonly repo: PlaybackRepository,
    @Inject(RECORDING_ARCHIVE) private readonly archive: RecordingArchive,
    private readonly config: ConfigService,
  ) {}
  async cameras(actor: PlaybackActor): Promise<{ data: PlaybackCamera[] }> {
    const rows = await this.repo.cameras(actor);
    return { data: rows.map(({ slug: _slug, ...camera }) => camera) };
  }
  async authorizedCamera(actor: PlaybackActor, id: string): Promise<ArchiveCamera> {
    const [camera] = await this.repo.cameras(actor, id);
    if (!camera) throw new NotFoundException('Không tìm thấy camera được phép xem lại.');
    return camera;
  }

  private evictExpiredOrOldest(nowMs: number, maxEntries: number): void {
    for (const [key, entry] of this.daySegmentsCache) {
      if (entry.expiresAt <= nowMs) this.daySegmentsCache.delete(key);
    }
    while (this.daySegmentsCache.size >= maxEntries) {
      const oldestKey = this.daySegmentsCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.daySegmentsCache.delete(oldestKey);
    }
  }

  private async loadDaySegments(
    slug: string,
    start: number,
    end: number,
    now: number,
    nowMs: number,
  ): Promise<RecordingSegment[]> {
    if (start > now) return [];
    const maxSeconds = playbackLimit(this.config, 'PLAYBACK_MAX_CLIP_SECONDS', 120);
    const boundedEnd = Math.min(end, now);

    // Only cache closed historical days (`end <= now`) so active today footage grows immediately
    if (end > now) {
      const records = await this.archive.list(slug, start, boundedEnd);
      return recordingSegments(records, start, boundedEnd, maxSeconds);
    }

    const ttlMs = playbackLimit(
      this.config,
      'PLAYBACK_ARCHIVE_CACHE_TTL_MS',
      DEFAULT_ARCHIVE_CACHE_TTL_MS,
    );
    const maxEntries = playbackLimit(
      this.config,
      'PLAYBACK_ARCHIVE_CACHE_MAX_ENTRIES',
      DEFAULT_ARCHIVE_CACHE_MAX_ENTRIES,
    );
    const cacheKey = `${slug}|${start}|${end}|${maxSeconds}`;
    const cached = this.daySegmentsCache.get(cacheKey);
    if (cached && cached.expiresAt > nowMs) {
      return cached.segments;
    }

    const existingLoad = this.inFlightDayLoads.get(cacheKey);
    if (existingLoad) return existingLoad;

    const loadPromise = (async (): Promise<RecordingSegment[]> => {
      const records = await this.archive.list(slug, start, boundedEnd);
      const segments = recordingSegments(records, start, boundedEnd, maxSeconds);
      const completedAt = Date.now();
      this.evictExpiredOrOldest(completedAt, maxEntries);
      this.daySegmentsCache.set(cacheKey, {
        segments,
        expiresAt: completedAt + ttlMs,
      });
      return segments;
    })();

    this.inFlightDayLoads.set(cacheKey, loadPromise);
    try {
      return await loadPromise;
    } finally {
      this.inFlightDayLoads.delete(cacheKey);
    }
  }

  async day(actor: PlaybackActor, id: string, date: string): Promise<RecordingDay> {
    const camera = await this.authorizedCamera(actor, id);
    const { start, end } = recordingDayBounds(date, camera.timeZone);
    const nowMs = Date.now();
    const now = nowMs / 1000;
    const [segments, receiving] = await Promise.all([
      this.loadDaySegments(camera.slug, start, end, now, nowMs),
      this.archive.receivingFrames
        ? this.archive.receivingFrames(camera.slug).catch(() => null)
        : Promise.resolve(null),
    ]);
    return {
      sourceStatus: receiving === null ? 'unavailable' : receiving ? 'receiving' : 'no_frames',
      recordingEnabled: camera.recordingEnabled,
      retentionDays: camera.retentionDays,
      isFutureDate: start > now,
      cameraId: id,
      date,
      timeZone: camera.timeZone,
      dayStartAt: new Date(start * 1000).toISOString(),
      dayEndAt: new Date(end * 1000).toISOString(),
      segments,
    };
  }
  async clip(actor: PlaybackActor, id: string, startAt: string, endAt: string): Promise<Buffer> {
    const camera = await this.authorizedCamera(actor, id);
    const start = Date.parse(startAt) / 1000,
      end = Date.parse(endAt) / 1000;
    const max = playbackLimit(this.config, 'PLAYBACK_MAX_CLIP_SECONDS', 120);
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start >= end ||
      end - start > max ||
      end > Date.now() / 1000
    )
      throw new BadRequestException('Khoảng phát lại không hợp lệ.');
    const rows = await this.archive.list(camera.slug, start, end);
    let covered = start;
    for (const row of rows) {
      if (row.start > covered) break;
      covered = Math.max(covered, row.end);
      if (covered >= end) break;
    }
    // ISO dates have millisecond precision; accept only sub-millisecond rounding, never a recording gap.
    const ROUNDING_SECONDS = 0.001;
    if (covered + ROUNDING_SECONDS < end)
      throw new NotFoundException('Khoảng này không có đủ bản ghi hoặc đã hết thời gian lưu.');
    return this.archive.clip(camera.slug, start, end);
  }
}
