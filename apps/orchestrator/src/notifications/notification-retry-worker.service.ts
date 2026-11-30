import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IStorageService, STORAGE_SERVICE } from '../storage/storage.interface';
import { TELEGRAM_CHANNEL, type TelegramChannel } from './notification-channel.interface';
import { NotificationsRepository, type TelegramNotificationJob } from './notifications.repository';
import { TelegramApiError } from './telegram/telegram-api.error';
import { ALERT_IMAGE_RENDERER, type IAlertImageRenderer } from './alert-image-renderer.interface';
import { buildTelegramAlert, buildTelegramButtons } from './telegram/telegram-message-builder';
import { telegramDeliveryScope, type TelegramDeliveryScope } from './telegram-delivery-scope';

const RETRY_DELAYS_SECONDS = [2, 4, 8];
const MAX_TELEGRAM_PHOTO_BYTES = 10_000_000;

export function nextTelegramRetry(
  attemptCount: number,
  finishedAt: Date,
  retryAfterSeconds: number | null = null,
  delays: readonly number[] = RETRY_DELAYS_SECONDS,
): Date | null {
  const backoff = delays[attemptCount - 1];
  if (backoff === undefined) return null;
  return new Date(finishedAt.getTime() + Math.max(backoff, retryAfterSeconds ?? 0) * 1000);
}

@Injectable()
export class NotificationRetryWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NotificationRetryWorker.name);
  private readonly enabled: boolean;
  private readonly pollMs: number;
  private readonly leaseSeconds: number;
  private readonly batchSize: number;
  private readonly mediaWaitMs: number;
  private readonly storageProvider: string;
  private readonly retryDelays: number[];
  private interval: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private readonly deliveryScope: TelegramDeliveryScope | null;

  constructor(
    config: ConfigService,
    private readonly repository: NotificationsRepository,
    @Inject(TELEGRAM_CHANNEL) private readonly telegram: TelegramChannel,
    @Inject(STORAGE_SERVICE) private readonly storage: IStorageService,
    @Inject(ALERT_IMAGE_RENDERER) private readonly imageRenderer: IAlertImageRenderer,
  ) {
    this.enabled = config.get<string>('TELEGRAM_ENABLED') === 'true';
    this.deliveryScope = telegramDeliveryScope(config);
    this.pollMs = this.positiveInteger(config, 'TELEGRAM_POLL_MS', 3000);
    this.leaseSeconds = this.positiveInteger(config, 'TELEGRAM_LEASE_SECONDS', 30);
    this.batchSize = this.positiveInteger(config, 'TELEGRAM_BATCH_SIZE', 20);
    this.mediaWaitMs = this.positiveInteger(config, 'TELEGRAM_MEDIA_WAIT_MS', 1000);
    this.storageProvider = config.get<string>('STORAGE_PROVIDER', 'MINIO').toUpperCase();
    this.retryDelays = (config.get<string>('TELEGRAM_RETRY_DELAYS_SECONDS') ?? '2,4,8')
      .split(',')
      .map(Number);
    if (this.retryDelays.some((delay) => !Number.isSafeInteger(delay) || delay <= 0)) {
      throw new Error('TELEGRAM_RETRY_DELAYS_SECONDS phải là danh sách số giây dương.');
    }
    const timeoutMs = this.positiveInteger(config, 'TELEGRAM_TIMEOUT_MS', 5000);
    if (this.leaseSeconds * 1000 <= timeoutMs + this.mediaWaitMs * 3 + this.pollMs) {
      throw new Error('TELEGRAM_LEASE_SECONDS phải dài hơn thời gian gửi và chờ ảnh.');
    }
  }

  onModuleInit(): void {
    if (!this.enabled) return;
    this.interval = setInterval(() => {
      void this.runOnce().catch((error: unknown) => {
        this.logger.error('Không thể quét hàng đợi Telegram.', error);
      });
    }, this.pollMs);
  }

  onModuleDestroy(): void {
    if (this.interval) clearInterval(this.interval);
  }

  async runOnce(): Promise<void> {
    if (
      !this.enabled ||
      this.running ||
      (this.deliveryScope && Date.now() >= Date.parse(this.deliveryScope.until))
    )
      return;
    this.running = true;
    try {
      // Claim ngay trước HTTP để job không mất lease trong lúc còn chờ ở bộ nhớ.
      for (let index = 0; index < this.batchSize; index += 1) {
        const args: [number, number, number] = [1, this.leaseSeconds, this.retryDelays.length + 1];
        const [job] = this.deliveryScope
          ? await this.repository.claimTelegramBatch(...args, this.deliveryScope)
          : await this.repository.claimTelegramBatch(...args);
        if (!job) break;
        await this.deliver(job);
      }
    } finally {
      this.running = false;
    }
  }

  private async deliver(job: TelegramNotificationJob): Promise<void> {
    if (!this.canDeliverForStatus(job.status, job.escalationLevel)) {
      await this.repository.markSkipped(job);
      return;
    }
    const targetChatId = this.resolveTargetChatId(job);
    if (!targetChatId) {
      await this.repository.markFailed(job, 'TELEGRAM_LINK_NOT_VERIFIED', null);
      return;
    }

    const event = {
      eventType: job.eventType,
      cameraName: job.cameraName,
      zoneName: job.zoneName,
      detectedAt: job.detectedAt,
      timezone: job.timezone,
    };
    try {
      const snapshot = job.eventType === 'WELLNESS_TIMEOUT' ? null : await this.loadSnapshot(job);
      const photo = snapshot?.bytes ?? null;
      if (!(await this.repository.eventAllowsDelivery(job.eventId, job.escalationLevel))) {
        await this.repository.markSkipped(job);
        return;
      }
      const buttons = buildTelegramButtons(job.id);
      const text = buildTelegramAlert({ ...event, snapshotAnnotated: snapshot?.annotated }, !photo);
      const message = photo
        ? await this.telegram.sendPhoto(targetChatId, photo, text, buttons)
        : await this.telegram.sendMessage(targetChatId, text, buttons);
      await this.repository.markSent(
        job,
        message.chatId,
        message.messageId,
        photo ? 'PHOTO' : 'TEXT',
        text,
      );
    } catch (error: unknown) {
      await this.handleDeliveryFailure(job, error);
    }
  }

  private resolveTargetChatId(job: TelegramNotificationJob): string | null {
    if (!job.recipientActive) return null;
    if (
      job.eventType !== 'WELLNESS_TIMEOUT' &&
      job.groupChatId &&
      job.groupAlertsEnabled !== false
    ) {
      return job.groupChatId;
    }
    if (job.chatId && job.telegramUserId && job.telegramLinkedAt) {
      return job.chatId;
    }
    return null;
  }

  private canDeliverForStatus(status: string, escalationLevel: number): boolean {
    return status === 'NOTIFIED' || (status === 'ESCALATED' && escalationLevel > 0);
  }

  private async handleDeliveryFailure(job: TelegramNotificationJob, error: unknown): Promise<void> {
    const telegramError = error instanceof TelegramApiError ? error : null;
    const retryAt =
      telegramError?.permanent ||
      job.attemptCount >= (job.maxAttempts ?? this.retryDelays.length + 1)
        ? null
        : nextTelegramRetry(
            job.attemptCount,
            new Date(),
            telegramError?.retryAfterSeconds,
            this.retryDelays,
          );
    const code = telegramError
      ? telegramError.status === null
        ? 'DELIVERY_UNCERTAIN'
        : `TELEGRAM_${telegramError.status}`
      : 'DELIVERY_ERROR';
    await this.repository.markFailed(job, code, retryAt);
    this.logger.warn(
      `Telegram delivery failed eventId=${job.eventId} correlationId=${job.correlationId} attempt=${job.attemptCount} code=${code}`,
    );
  }

  private async loadSnapshot(
    job: TelegramNotificationJob,
  ): Promise<{ bytes: Buffer; annotated?: boolean } | null> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const snapshot =
        attempt === 0 && job.snapshotKey && job.snapshotProvider
          ? { key: job.snapshotKey, provider: job.snapshotProvider }
          : await this.repository.findSnapshot(job.eventId);
      if (snapshot?.provider === this.storageProvider) {
        try {
          const photo = await this.downloadWithinBudget(snapshot.key);
          if (photo.length <= MAX_TELEGRAM_PHOTO_BYTES)
            return this.prepareSnapshot(job, snapshot.key, photo);
        } catch {
          // The object may not be available immediately after its metadata is committed.
        }
      }
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, this.mediaWaitMs));
    }
    this.logger.warn(
      `Gửi cảnh báo không có ảnh eventId=${job.eventId} correlationId=${job.correlationId}`,
    );
    return null;
  }

  private async prepareSnapshot(
    job: TelegramNotificationJob,
    key: string,
    bytes: Buffer,
  ): Promise<{ bytes: Buffer; annotated?: boolean }> {
    if (job.eventType !== 'FIRE_SMOKE_DETECTED') return { bytes };
    try {
      const metadata = await this.repository.findFireSnapshotMetadata(job.eventId, key);
      const annotated = await this.imageRenderer.render(bytes, metadata);
      if (annotated) return { bytes: annotated, annotated: true };
    } catch {
      this.logger.warn(
        `Fire image annotation unavailable eventId=${job.eventId} correlationId=${job.correlationId}`,
      );
    }
    return { bytes, annotated: false };
  }

  private positiveInteger(config: ConfigService, key: string, fallback: number): number {
    const value = Number(config.get<string>(key) ?? fallback);
    if (!Number.isInteger(value) || value <= 0) throw new Error(`${key} phải là số nguyên dương.`);
    return value;
  }

  private async downloadWithinBudget(key: string): Promise<Buffer> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.storage.download(key),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Hết thời gian lấy snapshot.')),
            this.mediaWaitMs,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
