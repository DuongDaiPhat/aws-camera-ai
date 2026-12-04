import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isDeepStrictEqual } from 'node:util';
import YAML from 'yaml';
import { readNonEmptyConfigString } from '../config/env-config';
import type { CameraAggregateRecord } from '../cameras/cameras.types';
import type { CameraFrigateSettingsRecord } from '../cameras/cameras.types';

export interface CameraFrigateData {
  camera: CameraAggregateRecord;
  mediamtxRtspBaseUrl?: string;
  settings?: Partial<CameraFrigateSettingsRecord> | null;
  zones?: Array<{
    slug: string;
    zoneType: string;
    polygon: number[][];
    minDwellSeconds?: number;
    isEnabled: boolean;
  }>;
}

@Injectable()
export class FrigateConfigService {
  private readonly logger = new Logger(FrigateConfigService.name);
  constructor(private readonly config: ConfigService) {}

  private continuousRecording(
    record: Record<string, unknown>,
    enabled: boolean,
    retentionDays?: number,
  ): Record<string, unknown> {
    if (!enabled) return record;
    const archiveDays = Number(
      retentionDays ?? this.config.get<string | number>('PLAYBACK_CONTINUOUS_RECORDING_DAYS', 30),
    );
    const fireDays =
      this.config.get<string>('M3_ENABLED') === 'true'
        ? Number(this.config.get<string | number>('FIRE_CONTINUOUS_RECORDING_DAYS', 1))
        : 0;
    const days = Math.max(archiveDays, fireDays);
    if (!Number.isSafeInteger(days) || days < 1 || days > 90)
      throw new Error('Invalid PLAYBACK_CONTINUOUS_RECORDING_DAYS');
    const existing = record.continuous;
    const continuous =
      existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
    const priorDays =
      'days' in continuous && typeof continuous.days === 'number' ? continuous.days : 0;
    return {
      ...record,
      continuous: {
        ...continuous,
        days:
          retentionDays === undefined
            ? Math.max(days, fireDays, priorDays)
            : Math.max(days, fireDays),
      },
    };
  }

  generateUpdatedConfig(rawYaml: string, data: CameraFrigateData): string {
    const { camera, settings, zones = [], mediamtxRtspBaseUrl = 'rtsp://mediamtx:8554' } = data;
    const slug = camera.slug;

    const parsedConfig = this.parseConfig(rawYaml);
    if (!parsedConfig.cameras || typeof parsedConfig.cameras !== 'object') {
      parsedConfig.cameras = {};
    }

    const cameras = parsedConfig.cameras as Record<string, Record<string, unknown>>;
    const existingCamera = cameras[slug] ?? {};
    const existingZones = {
      ...((existingCamera.zones as Record<string, unknown> | undefined) ?? {}),
    };
    for (const managedSlug of settings?.managed_zone_slugs ?? []) {
      delete existingZones[managedSlug];
    }
    for (const zone of zones.filter((candidate) => candidate.isEnabled)) {
      existingZones[zone.slug] = this.toFrigateZone(zone);
    }
    const streamUrl = this.resolveStreamUrl(camera, mediamtxRtspBaseUrl);
    const existingDetect = (existingCamera.detect as Record<string, unknown> | undefined) ?? {};
    const existingStationary =
      (existingDetect.stationary as Record<string, unknown> | undefined) ?? {};
    const detect = {
      ...existingDetect,
      width: settings?.detect_width ?? camera.detect_width ?? 1280,
      height: settings?.detect_height ?? camera.detect_height ?? 720,
      fps: settings?.detect_fps ?? camera.fps ?? 5,
      enabled: camera.detection_enabled,
      min_initialized: Math.max(2, settings?.min_initialized_frames ?? 2),
      max_disappeared: settings?.max_disappeared_frames ?? 75,
      stationary: {
        ...existingStationary,
        interval: 50,
        threshold: 50,
      },
    };
    const existingObjects = (existingCamera.objects as Record<string, unknown> | undefined) ?? {};
    const existingFilters = (existingObjects.filters as Record<string, unknown> | undefined) ?? {};
    const existingPerson = (existingFilters.person as Record<string, unknown> | undefined) ?? {};
    const snapshots = (existingCamera.snapshots as Record<string, unknown> | undefined) ?? {};
    const record = (existingCamera.record as Record<string, unknown> | undefined) ?? {};
    const recordOptions = { ...record };
    delete recordOptions.retain;
    const detections = (record.detections as Record<string, unknown> | undefined) ?? {};
    const detectionRetain = (detections.retain as Record<string, unknown> | undefined) ?? {};
    const alerts = (record.alerts as Record<string, unknown> | undefined) ?? {};
    const alertRetain = (alerts.retain as Record<string, unknown> | undefined) ?? {};
    const retentionDays = settings?.detection_retention_days ?? camera.retention_days;

    // 4. Sinh cấu hình mới cho camera mà không ghi đè zone
    cameras[slug] = {
      ...existingCamera,
      enabled: camera.is_enabled,
      ffmpeg: {
        inputs: [
          {
            path: streamUrl,
            input_args: this.streamInputArgs(
              streamUrl,
              mediamtxRtspBaseUrl,
              camera.source_type_val,
            ),
            roles: ['detect', 'record'],
          },
        ],
      },
      detect,
      objects: {
        ...existingObjects,
        track: Array.from(
          new Set([...((existingObjects.track as string[] | undefined) ?? []), 'person']),
        ),
        filters: {
          ...existingFilters,
          person: {
            ...existingPerson,
            min_score: settings?.person_min_score ?? existingPerson.min_score ?? 0.5,
            threshold: settings?.person_threshold ?? existingPerson.threshold ?? 0.7,
            min_area: settings?.person_min_area ?? existingPerson.min_area ?? 1500,
          },
        },
      },
      snapshots: {
        ...snapshots,
        enabled: settings?.snapshots_enabled ?? snapshots.enabled ?? true,
        bounding_box: settings?.snapshot_bounding_box ?? snapshots.bounding_box ?? true,
      },
      record: {
        ...this.continuousRecording(
          recordOptions,
          settings?.recording_enabled ?? record.enabled !== false,
          camera.retention_days,
        ),
        enabled: settings?.recording_enabled ?? record.enabled ?? true,
        detections: {
          ...detections,
          retain: { ...detectionRetain, days: retentionDays },
        },
        alerts: {
          ...alerts,
          retain: { ...alertRetain, days: retentionDays },
        },
      },
      zones: existingZones,
    };

    return YAML.stringify(parsedConfig);
  }

  hasAppliedZones(
    rawYaml: string,
    cameraSlug: string,
    expectedSlugs: string[],
    removedSlugs: string[] = [],
  ): boolean {
    const parsed = this.parseConfig(rawYaml);
    const cameras = parsed.cameras as Record<string, Record<string, unknown>> | undefined;
    const zones = cameras?.[cameraSlug]?.zones as Record<string, unknown> | undefined;
    if (!zones) return expectedSlugs.length === 0;
    return (
      expectedSlugs.every((slug) => Object.hasOwn(zones, slug)) &&
      removedSlugs.every((slug) => !Object.hasOwn(zones, slug))
    );
  }

  hasSameConfig(rawConfig: string, expectedConfig: string): boolean {
    return isDeepStrictEqual(this.parseConfig(rawConfig), this.parseConfig(expectedConfig));
  }

  hasAppliedSettings(runningConfig: string, expectedConfig: string, cameraSlug: string): boolean {
    const running = this.parseConfig(runningConfig);
    const expected = this.parseConfig(expectedConfig);
    const valueAt = (config: Record<string, unknown>, path: string): unknown =>
      ['cameras', cameraSlug, ...path.split('.')].reduce<unknown>(
        (value, key) =>
          value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined,
        config,
      );
    const expectedPath = valueAt(expected, 'ffmpeg.inputs.0.path');
    const runningPath = valueAt(running, 'ffmpeg.inputs.0.path');
    // The running config API masks RTSP credentials. The raw config comparison checks them.
    if (
      typeof expectedPath === 'string' &&
      (typeof runningPath !== 'string' ||
        this.maskStreamAuth(runningPath) !== this.maskStreamAuth(expectedPath))
    )
      return false;

    return [
      'enabled',
      'detect.enabled',
      'detect.width',
      'detect.height',
      'detect.fps',
      'detect.min_initialized',
      'detect.max_disappeared',
      'detect.stationary.interval',
      'detect.stationary.threshold',
      'objects.filters.person.min_score',
      'objects.filters.person.threshold',
      'objects.filters.person.min_area',
      'snapshots.enabled',
      'snapshots.bounding_box',
      'record.enabled',
      'record.continuous.days',
      'record.detections.retain.days',
      'record.alerts.retain.days',
    ].every((path) => {
      const target = valueAt(expected, path);
      const actual = valueAt(running, path);
      if (target === undefined) return true;
      if (typeof actual === 'number' || typeof target === 'number') {
        return actual !== undefined && Math.abs(Number(actual) - Number(target)) < 0.000001;
      }
      return actual === target;
    });
  }

  private maskStreamAuth(url: string): string {
    return url.replace(/^(rtsps?:\/\/)[^/@]+@/i, '$1***:***@');
  }

  private streamInputArgs(
    streamUrl: string,
    mediamtxRtspBaseUrl: string,
    sourceType: CameraFrigateData['camera']['source_type_val'],
  ): string | string[] {
    const stream = new URL(streamUrl);
    const relay = new URL(mediamtxRtspBaseUrl);
    if (stream.hostname !== relay.hostname || stream.port !== relay.port) {
      return 'preset-rtsp-restream-low-latency';
    }
    // Give mobile webcam streams more data to initialize the decoder, while
    // retaining the smaller probe that preserves opening frames of short replays.
    return [
      '-rtsp_transport',
      'tcp',
      '-timeout',
      '10000000',
      '-analyzeduration',
      '1000000',
      '-probesize',
      sourceType === 'BROWSER_WEBCAM' ? '500000' : '32768',
      '-fflags',
      'nobuffer+discardcorrupt',
      '-flags',
      'low_delay',
      '-max_delay',
      '0',
      '-reorder_queue_size',
      '0',
      '-thread_type',
      'slice',
    ];
  }

  private toFrigateZone(
    zone: NonNullable<CameraFrigateData['zones']>[number],
  ): Record<string, unknown> {
    const coordinates = zone.polygon
      .flatMap(([x, y]) => [this.formatCoordinate(x), this.formatCoordinate(y)])
      .join(',');
    return {
      coordinates,
      objects: ['person'],
      ...(zone.zoneType === 'RESTRICTED' ? { loitering_time: zone.minDwellSeconds ?? 2 } : {}),
    };
  }

  private formatCoordinate(value: number): string {
    return Number(value.toFixed(6)).toString();
  }

  private parseConfig(rawYaml: string): Record<string, unknown> {
    try {
      const parsed = YAML.parse(rawYaml) as Record<string, unknown>;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (err) {
      this.logger.error('Lỗi khi phân tích cú pháp YAML cấu hình Frigate:', err);
      throw new Error('YAML cấu hình Frigate không hợp lệ');
    }
  }

  private resolveStreamUrl(camera: CameraAggregateRecord, mediamtxRtspBaseUrl: string): string {
    if (camera.source_type_val === 'RTSP') {
      const rtspUrl = camera.source_rtsp_url ?? camera.rtsp_url;
      if (rtspUrl) {
        const url = new URL(rtspUrl),
          internal = new URL(mediamtxRtspBaseUrl);
        if (url.hostname === internal.hostname && url.port === internal.port) {
          url.username =
            internal.username ||
            readNonEmptyConfigString(this.config, 'MEDIAMTX_PUBLISH_USERNAME', 'cam-internal');
          url.password =
            internal.password ||
            readNonEmptyConfigString(
              this.config,
              'MEDIAMTX_PUBLISH_PASSWORD',
              'local-dev-password',
            );
          return url.toString();
        }
        return rtspUrl;
      }
    }
    return `${mediamtxRtspBaseUrl}/${camera.slug}`;
  }
}
