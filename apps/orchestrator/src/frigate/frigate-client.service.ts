import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface FrigateRuntimeState {
  rawConfig: string;
  startedAt: number;
}

interface FrigateStatsPayload {
  cameras?: Record<string, { camera_fps?: number }>;
}

const FRIGATE_STATS_CACHE_TTL_MS = 1_500;
const FRIGATE_STATS_TIMEOUT_MS = 3_000;

@Injectable()
export class FrigateClientService {
  private readonly logger = new Logger(FrigateClientService.name);
  private readonly frigateUrl: string;
  private statsCache: { payload: FrigateStatsPayload | null; expiresAt: number } | null = null;
  private statsInFlight: Promise<FrigateStatsPayload | null> | null = null;

  constructor(private readonly configService: ConfigService) {
    this.frigateUrl = this.configService.get<string>('FRIGATE_URL', 'http://localhost:5000');
  }

  async getRawConfig(): Promise<string> {
    try {
      const response = await fetch(`${this.frigateUrl}/api/config/raw`, {
        signal: AbortSignal.timeout(5000),
      });

      if (!response.ok) {
        throw new Error(`Frigate trả về mã lỗi: ${response.status}`);
      }

      const body = await response.text();
      // Frigate 0.18 trả chuỗi YAML mã hóa JSON dù Content-Type là text/plain.
      try {
        const decoded: unknown = JSON.parse(body);
        return typeof decoded === 'string' ? decoded : body;
      } catch {
        return body;
      }
    } catch (error) {
      this.logger.warn(`Không thể lấy cấu hình từ Frigate API (${this.frigateUrl}):`, error);
      throw error;
    }
  }

  async probeCameraReceivingFrames(slug: string): Promise<boolean | null> {
    const payload = await this.fetchStatsSnapshot();
    if (!payload) return null;
    return (payload.cameras?.[slug]?.camera_fps ?? 0) > 0;
  }

  private async fetchStatsSnapshot(): Promise<FrigateStatsPayload | null> {
    if (this.statsCache && Date.now() < this.statsCache.expiresAt) {
      return this.statsCache.payload;
    }
    if (this.statsInFlight) {
      return this.statsInFlight;
    }

    const request = (async (): Promise<FrigateStatsPayload | null> => {
      try {
        const response = await fetch(`${this.frigateUrl}/api/stats`, {
          signal: AbortSignal.timeout(FRIGATE_STATS_TIMEOUT_MS),
        });
        if (!response.ok) return null;
        return (await response.json()) as FrigateStatsPayload;
      } catch {
        return null;
      }
    })();

    this.statsInFlight = request;
    try {
      const payload = await request;
      this.statsCache = {
        payload,
        expiresAt: Date.now() + FRIGATE_STATS_CACHE_TTL_MS,
      };
      return payload;
    } finally {
      if (this.statsInFlight === request) {
        this.statsInFlight = null;
      }
    }
  }

  async isCameraReceivingFrames(slug: string): Promise<boolean> {
    return (await this.probeCameraReceivingFrames(slug)) === true;
  }

  async getRuntimeState(): Promise<FrigateRuntimeState> {
    const [config, stats] = await Promise.all(
      ['/api/config', '/api/stats'].map(async (path) => {
        const response = await fetch(`${this.frigateUrl}${path}`, {
          signal: AbortSignal.timeout(3000),
        });
        if (!response.ok) throw new Error(`Frigate trả về mã lỗi: ${response.status}`);
        return response.json();
      }),
    );
    const { service } = stats as { service: { uptime: number; last_updated: number } };
    const startedAt = service.last_updated - service.uptime;
    if (!Number.isFinite(startedAt)) throw new Error('Frigate chưa cung cấp trạng thái khởi động.');
    return { rawConfig: JSON.stringify(config), startedAt };
  }

  async saveConfig(rawYaml: string): Promise<boolean> {
    try {
      const response = await fetch(`${this.frigateUrl}/api/config/save?save_option=restart`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: rawYaml,
        signal: AbortSignal.timeout(8000),
      });

      if (!response.ok) {
        throw new Error(`Lưu cấu hình Frigate thất bại: ${response.status}`);
      }

      return true;
    } catch (error) {
      this.logger.error(`Lỗi khi gửi cấu hình mới tới Frigate:`, error);
      throw error;
    }
  }

  async restart(): Promise<boolean> {
    try {
      const response = await fetch(`${this.frigateUrl}/api/restart`, {
        method: 'POST',
        signal: AbortSignal.timeout(5000),
      });

      return response.ok;
    } catch (error) {
      this.logger.warn(`Khởi động lại Frigate không thành công:`, error);
      return false;
    }
  }

  async setCameraDetection(slug: string, enabled: boolean): Promise<boolean> {
    const action = enabled ? 'enable' : 'disable';
    try {
      const response = await fetch(`${this.frigateUrl}/api/${slug}/detect/${action}`, {
        method: 'POST',
        signal: AbortSignal.timeout(3000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }
}
