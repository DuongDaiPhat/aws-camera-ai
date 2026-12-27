import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AiComponents } from '@cam/contracts';
import type { NormalizedBBox } from '../dto/pose-frame.dto';
import { isValidFallResponse } from './validate-fall-response';

export type FallResponse = AiComponents['schemas']['FallResponse'];

export interface EvaluateFallRequest {
  imageBytes: Buffer;
  trackId: string;
  cameraSlug: string;
  frameTimestamp: string;
  frameId: string;
  sourceSessionId: string;
  personBoundingBox: NormalizedBBox;
  inRestArea: boolean;
}

export interface IPoseInferenceAdapter {
  evaluateFall(request: EvaluateFallRequest): Promise<FallResponse | null>;
}

const DEFAULT_FALL_IMMOBILITY_SECONDS = 3;
const DEFAULT_FALL_RECOVERY_ANGLE_DEG = 60;
const DEFAULT_FALL_CENTER_DROP_RATIO = 0.2;

@Injectable()
export class PoseInferenceAdapter implements IPoseInferenceAdapter {
  private readonly logger = new Logger(PoseInferenceAdapter.name);
  private readonly aiServiceUrl: string;
  private readonly internalToken: string;
  private readonly timeoutMs: number;
  private readonly fallImmobilitySeconds: number;
  private readonly fallRecoveryAngleDeg: number;
  private readonly fallCenterDropRatio: number;

  constructor(private readonly configService: ConfigService) {
    this.aiServiceUrl = this.configService
      .get<string>('AI_SERVICE_URL', 'http://ai-service:8000')
      .replace(/\/+$/, '');
    this.internalToken = this.configService.get<string>('AI_INTERNAL_TOKEN', '');
    this.timeoutMs = Number(
      this.configService.get<string | number>('POSE_REQUEST_TIMEOUT_MS', 2000),
    );
    const rawThreshold = Number(
      this.configService.get<string | number>(
        'FALL_IMMOBILITY_SECONDS',
        DEFAULT_FALL_IMMOBILITY_SECONDS,
      ),
    );
    this.fallImmobilitySeconds =
      Number.isFinite(rawThreshold) && rawThreshold > 0
        ? rawThreshold
        : DEFAULT_FALL_IMMOBILITY_SECONDS;
    const rawRecoveryAngle = Number(
      this.configService.get<string | number>(
        'FALL_RECOVERY_ANGLE_DEG',
        DEFAULT_FALL_RECOVERY_ANGLE_DEG,
      ),
    );
    this.fallRecoveryAngleDeg =
      Number.isFinite(rawRecoveryAngle) && rawRecoveryAngle > 0 && rawRecoveryAngle <= 90
        ? rawRecoveryAngle
        : DEFAULT_FALL_RECOVERY_ANGLE_DEG;
    const rawCenterDropRatio = Number(
      this.configService.get<string | number>(
        'FALL_CENTER_DROP_RATIO',
        DEFAULT_FALL_CENTER_DROP_RATIO,
      ),
    );
    this.fallCenterDropRatio =
      Number.isFinite(rawCenterDropRatio) && rawCenterDropRatio > 0 && rawCenterDropRatio <= 1
        ? rawCenterDropRatio
        : DEFAULT_FALL_CENTER_DROP_RATIO;
  }

  async evaluateFall(request: EvaluateFallRequest): Promise<FallResponse | null> {
    const url = `${this.aiServiceUrl}/pose/fall`;
    const formData = new FormData();

    const imageBlob = new Blob([request.imageBytes], { type: 'image/jpeg' });
    formData.append('image', imageBlob, 'frame.jpg');
    formData.append('trackId', request.trackId);
    formData.append('cameraSlug', request.cameraSlug);
    formData.append('frameTimestamp', request.frameTimestamp);
    formData.append('frameId', request.frameId);
    formData.append('sourceSessionId', request.sourceSessionId);
    formData.append('personBoundingBox', JSON.stringify(request.personBoundingBox));
    formData.append('inRestArea', request.inRestArea ? 'true' : 'false');

    const headers: Record<string, string> = {};
    if (this.internalToken) {
      headers['X-Internal-Token'] = this.internalToken;
    }

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: formData,
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        this.logger.warn(
          `AI Service /pose/fall trả về HTTP ${response.status}: ${errorText.slice(0, 200)}`,
        );
        return null;
      }

      const data: unknown = await response.json();
      if (
        !isValidFallResponse(
          data,
          request,
          this.fallImmobilitySeconds,
          this.fallRecoveryAngleDeg,
          this.fallCenterDropRatio,
        )
      ) {
        this.logger.warn('Rejected invalid pose response identity or evidence');
        return null;
      }
      return data;
    } catch (error) {
      const isAbort = error instanceof Error && error.name === 'TimeoutError';
      if (isAbort) {
        this.logger.warn(`AI Service /pose/fall bị timeout sau ${this.timeoutMs}ms`);
      } else {
        this.logger.error(
          `Lỗi gọi AI Service /pose/fall: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return null;
    }
  }
}
