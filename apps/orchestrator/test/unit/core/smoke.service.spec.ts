import { HttpStatus } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';
import { InternalTokenGuard } from '../../../src/ai-results/internal-token.guard';
import { DatabaseService } from '../../../src/database/database.service';
import { SmokeController } from '../../../src/health/smoke.controller';
import { SmokeService } from '../../../src/health/smoke.service';
import type { IStorageService } from '../../../src/storage/storage.interface';

const SMOKE_KEY_PATTERN = /^_smoke\/orchestrator-smoke-[0-9a-f-]{36}\.txt$/;

function createStorageMock(overrides: Partial<IStorageService> = {}): IStorageService & {
  upload: jest.Mock;
  download: jest.Mock;
  getPresignedUrl: jest.Mock;
  delete: jest.Mock;
} {
  return {
    upload: jest.fn(async (key: string) => ({
      bucket: 'camerai-media',
      key,
      sizeBytes: 19,
      contentType: 'text/plain',
    })),
    download: jest.fn().mockResolvedValue(Buffer.from('camerai-smoke-check')),
    getPresignedUrl: jest.fn(async (key: string) => ({
      url: `https://camerai-media.s3.ap-southeast-1.amazonaws.com/${key}?sig=1`,
      expiresAt: new Date(Date.now() + 60_000),
    })),
    delete: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  } as IStorageService & {
    upload: jest.Mock;
    download: jest.Mock;
    getPresignedUrl: jest.Mock;
    delete: jest.Mock;
  };
}

function createDatabaseMock(mode = 'bullmq', userCount = 3) {
  const query = jest.fn(async (sql: string) => {
    if (sql.includes('SELECT 1')) return { rows: [{ ok: 1 }] };
    if (sql.includes('cloud_transport_mode')) return { rows: [{ mode }] };
    if (sql.includes('FROM users')) return { rows: [{ total: userCount }] };
    return { rows: [] };
  });
  return { query } as unknown as DatabaseService & { query: jest.Mock };
}

const cognitoConfig = {
  AUTH_PROVIDER: 'cognito',
  COGNITO_USER_POOL_ID: 'ap-southeast-1_4WQxu8bnB',
  COGNITO_CLIENT_ID: 'fixture-client',
  COGNITO_DOMAIN: 'https://example.auth.ap-southeast-1.amazoncognito.com',
  FACE_JOB_TRANSPORT: 'bullmq',
  FACE_PROVIDER: 'local',
  NOTIFICATION_DRIVER: 'local',
};

describe('SmokeService', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('trả về ok khi database, jwt auth, storage và bullmq hoạt động bình thường', async () => {
    const db = createDatabaseMock('bullmq', 2);
    const storage = createStorageMock();
    const service = new SmokeService(
      new ConfigService({
        AUTH_PROVIDER: 'jwt',
        JWT_SECRET: 'local-jwt-secret-that-is-sufficient',
        STORAGE_PROVIDER: 'minio',
        FACE_JOB_TRANSPORT: 'bullmq',
      }),
      db,
      storage,
    );

    const result = await service.check();

    expect(result.status).toBe('ok');
    expect(result.checks.database).toEqual({ status: 'ok', detail: 'mode=bullmq,users=2' });
    expect(result.checks.auth).toEqual({ status: 'ok', detail: 'provider=jwt' });
    expect(result.checks.storage).toEqual({
      status: 'ok',
      detail: 'provider=minio,bucket=camerai-media',
    });
    expect(result.checks.cloudQueue).toEqual({ status: 'ok', detail: 'mode=bullmq' });
    expect(storage.upload).toHaveBeenCalledTimes(1);
    const uploadedKey = storage.upload.mock.calls[0]?.[0] as string;
    expect(uploadedKey).toMatch(SMOKE_KEY_PATTERN);
    expect(storage.download).toHaveBeenCalledWith(uploadedKey);
    expect(storage.getPresignedUrl).toHaveBeenCalledWith(uploadedKey, 60);
    expect(storage.delete).toHaveBeenCalledTimes(1);
    expect(storage.delete).toHaveBeenCalledWith(uploadedKey);
  });

  it('sử dụng object key duy nhất cho mỗi lần kiểm tra storage song song để tránh race condition', async () => {
    const db = createDatabaseMock('bullmq', 2);
    const objects = new Map<string, Buffer>();
    const storage = createStorageMock({
      upload: jest.fn(async (key: string, body: Buffer) => {
        objects.set(key, body);
        return { bucket: 'camerai-media', key, sizeBytes: body.length, contentType: 'text/plain' };
      }),
      download: jest.fn(async (key: string) => {
        const body = objects.get(key);
        if (!body) throw new Error('AccessDenied');
        return body;
      }),
      delete: jest.fn(async (key: string) => {
        objects.delete(key);
      }),
    });
    const service = new SmokeService(
      new ConfigService({
        AUTH_PROVIDER: 'jwt',
        JWT_SECRET: 'local-jwt-secret-that-is-sufficient',
        STORAGE_PROVIDER: 'minio',
        FACE_JOB_TRANSPORT: 'bullmq',
      }),
      db,
      storage,
    );

    const [first, second] = await Promise.all([service.check(), service.check()]);

    expect(first.checks.storage.status).toBe('ok');
    expect(second.checks.storage.status).toBe('ok');
    expect(storage.upload).toHaveBeenCalledTimes(2);
    const key1 = storage.upload.mock.calls[0]?.[0] as string;
    const key2 = storage.upload.mock.calls[1]?.[0] as string;
    expect(key1).toMatch(SMOKE_KEY_PATTERN);
    expect(key2).toMatch(SMOKE_KEY_PATTERN);
    expect(key1).not.toBe(key2);
    expect(objects.size).toBe(0);
  });

  it('kiểm tra được Cognito JWKS và SQS trong chế độ cloud', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ keys: [{ kid: 'k1' }] }),
    } as globalThis.Response);
    const sqsSendSpy = jest.spyOn(SQSClient.prototype, 'send').mockResolvedValue({} as never);
    jest.spyOn(SQSClient.prototype, 'destroy').mockImplementation(() => undefined);

    const service = new SmokeService(
      new ConfigService({
        AUTH_PROVIDER: 'cognito',
        COGNITO_USER_POOL_ID: 'ap-southeast-1_4WQxu8bnB',
        COGNITO_CLIENT_ID: '5p3hgqnkmjrdc5ktb99ur46hjr',
        COGNITO_DOMAIN: 'https://example.auth.ap-southeast-1.amazoncognito.com',
        STORAGE_PROVIDER: 's3',
        S3_BUCKET: 'camerai-staging-media',
        AWS_REGION: 'ap-southeast-1',
        FACE_JOB_TRANSPORT: 'sqs',
        APPLICATION_RESULTS_CONSUMER_ENABLED: 'true',
        FACE_JOBS_QUEUE_URL: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/face',
        NOTIFICATION_JOBS_QUEUE_URL:
          'https://sqs.ap-southeast-1.amazonaws.com/123456789012/notification',
        APPLICATION_RESULTS_QUEUE_URL:
          'https://sqs.ap-southeast-1.amazonaws.com/123456789012/results',
      }),
      createDatabaseMock('sqs', 5),
      createStorageMock(),
    );

    const result = await service.check();

    expect(result.status).toBe('ok');
    expect(result.checks.auth).toEqual({
      status: 'ok',
      detail: 'provider=cognito,jwksKeys=1',
    });
    expect(result.checks.cloudQueue).toEqual({ status: 'ok', detail: 'mode=sqs,consumer=true' });
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_4WQxu8bnB/.well-known/jwks.json',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(sqsSendSpy).toHaveBeenCalledTimes(1);
  });

  it('trả về degraded khi storage mismatch, DB lỗi hoặc Cognito JWKS không khả dụng', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      status: 502,
    } as globalThis.Response);

    const db = {
      query: jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED')),
    } as unknown as DatabaseService;
    const storage = createStorageMock({
      download: jest.fn().mockResolvedValue(Buffer.from('corrupted')),
    });
    const service = new SmokeService(
      new ConfigService({
        AUTH_PROVIDER: 'cognito',
        COGNITO_USER_POOL_ID: 'ap-southeast-1_4WQxu8bnB',
        COGNITO_CLIENT_ID: '5p3hgqnkmjrdc5ktb99ur46hjr',
        COGNITO_DOMAIN: 'https://example.auth.ap-southeast-1.amazoncognito.com',
        STORAGE_PROVIDER: 's3',
        FACE_JOB_TRANSPORT: 'bullmq',
      }),
      db,
      storage,
    );

    const result = await service.check();

    expect(result.status).toBe('degraded');
    expect(result.checks.database.status).toBe('error');
    expect(result.checks.auth).toEqual({ status: 'error', reason: 'Cognito JWKS HTTP 502' });
    expect(result.checks.storage).toEqual({
      status: 'error',
      reason: 'Storage roundtrip payload mismatch',
    });
    expect(result.checks.cloudQueue.status).toBe('error');
    expect(storage.delete).toHaveBeenCalledWith(expect.stringMatching(SMOKE_KEY_PATTERN));
  });

  it('xử lý các nhánh lỗi JWT_SECRET thiếu, Cognito JWKS rỗng, lỗi non-Error và transport mismatch', async () => {
    const prevVersion = process.env.APP_VERSION;
    process.env.APP_VERSION = '1.2.3';
    try {
      jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
        ok: true,
        json: async () => ({ keys: [] }),
      } as globalThis.Response);

      const db = {
        query: jest.fn(async (sql: string) => {
          if (sql.includes('SELECT 1')) return { rows: [{ ok: 1 }] };
          if (sql.includes('cloud_transport_mode')) return { rows: [{ mode: 'sqs' }] };
          return { rows: [{ total: 0 }] };
        }),
      } as unknown as DatabaseService;

      const storageNoDelete = {
        upload: jest.fn().mockRejectedValue('raw string failure'),
        download: jest.fn(),
        getPresignedUrl: jest.fn(),
      } as unknown as IStorageService;

      const service1 = new SmokeService(
        new ConfigService({
          AUTH_PROVIDER: 'jwt',
          STORAGE_PROVIDER: 'minio',
          FACE_JOB_TRANSPORT: 'bullmq',
        }),
        db,
        storageNoDelete,
      );
      const res1 = await service1.check();
      expect(res1.version).toBe('1.2.3');
      expect(res1.checks.auth).toEqual({ status: 'error', reason: 'JWT_SECRET is missing' });
      expect(res1.checks.storage).toEqual({ status: 'error', reason: 'UnknownError' });
      expect(res1.checks.cloudQueue).toEqual({
        status: 'error',
        reason: 'Transport mismatch env=bullmq db=sqs',
      });

      const service2 = new SmokeService(
        new ConfigService({
          AUTH_PROVIDER: 'cognito',
          COGNITO_USER_POOL_ID: 'ap-southeast-1_4WQxu8bnB',
          COGNITO_CLIENT_ID: '5p3hgqnkmjrdc5ktb99ur46hjr',
          COGNITO_DOMAIN: 'https://example.auth.ap-southeast-1.amazoncognito.com',
          FACE_JOB_TRANSPORT: 'bullmq',
        }),
        createDatabaseMock('bullmq', 0),
        storageNoDelete,
      );
      const res2 = await service2.check();
      expect(res2.checks.auth).toEqual({
        status: 'error',
        reason: 'Cognito JWKS returned no keys',
      });

      jest.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('x'.repeat(100)));
      const res3 = await service2.check();
      expect(res3.checks.auth).toEqual({ status: 'error', reason: 'Error' });

      const dbEmptyMode = {
        query: jest.fn().mockResolvedValue({ rows: [] }),
      } as unknown as DatabaseService;
      const service4 = new SmokeService(
        new ConfigService({
          AUTH_PROVIDER: 'jwt',
          JWT_SECRET: 'secret',
          FACE_JOB_TRANSPORT: 'bullmq',
        }),
        dbEmptyMode,
        createStorageMock({ delete: undefined }),
      );
      const res4 = await service4.check();
      expect(res4.checks.cloudQueue).toEqual({
        status: 'error',
        reason: 'Transport mismatch env=bullmq db=missing',
      });
      expect(res4.checks.storage.status).toBe('ok');
    } finally {
      if (prevVersion === undefined) delete process.env.APP_VERSION;
      else process.env.APP_VERSION = prevVersion;
    }
  });

  it('suy giảm trạng thái (degraded) khi Cognito keys sai định dạng và tránh trả về nội dung payload từ provider', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ keys: { kid: 'fixture-private' } }));
    const service = new SmokeService(
      new ConfigService(cognitoConfig),
      createDatabaseMock(),
      createStorageMock(),
    );
    const result = await service.check();
    expect(result.status).toBe('degraded');
    expect(result.checks.auth).toEqual({
      status: 'error',
      reason: 'Cognito JWKS returned no keys',
    });
  });

  it('áp dụng tín hiệu abort 5 giây cho JWKS và giữ các kiểm tra không liên quan vẫn thành công', async () => {
    jest.useFakeTimers();
    const timeoutSignal = jest.spyOn(AbortSignal, 'timeout').mockImplementation((timeout) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), timeout);
      return controller.signal;
    });
    let signal: AbortSignal | null | undefined;
    jest.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      signal = init?.signal;
      return new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(new Error('JWKS timed out')), {
          once: true,
        });
      });
    });
    const service = new SmokeService(
      new ConfigService(cognitoConfig),
      createDatabaseMock(),
      createStorageMock(),
    );
    const resultPromise = service.check();

    await jest.advanceTimersByTimeAsync(4999);
    expect(signal?.aborted).toBe(false);
    expect(timeoutSignal).toHaveBeenCalledWith(5000);
    await jest.advanceTimersByTimeAsync(1);
    const result = await resultPromise;
    expect(signal?.aborted).toBe(true);
    expect(result).toMatchObject({
      status: 'degraded',
      checks: {
        database: { status: 'ok' },
        auth: { status: 'error', reason: 'JWKS timed out' },
        storage: { status: 'ok' },
        cloudQueue: { status: 'ok' },
      },
    });
  });

  it('vẫn trả về degraded khi cả bước kiểm tra storage và dọn dẹp đều reject', async () => {
    const storage = createStorageMock({
      download: jest.fn().mockRejectedValue(new Error('download failed')),
      delete: jest.fn().mockRejectedValue(new Error('cleanup failed')),
    });
    const service = new SmokeService(
      new ConfigService({
        AUTH_PROVIDER: 'jwt',
        JWT_SECRET: 'fixture-jwt',
        STORAGE_PROVIDER: 'minio',
        FACE_JOB_TRANSPORT: 'bullmq',
      }),
      createDatabaseMock(),
      storage,
    );
    const result = await service.check();
    expect(result.status).toBe('degraded');
    expect(result.checks.storage).toEqual({ status: 'error', reason: 'download failed' });
    expect(storage.delete).toHaveBeenCalledWith(expect.stringMatching(SMOKE_KEY_PATTERN));
    expect(storage.getPresignedUrl).not.toHaveBeenCalled();
  });

  it('hủy SQS client sau khi kiểm tra results-queue thất bại và ẩn nội dung lỗi nhạy cảm', async () => {
    const results = 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/results';
    const send = jest
      .spyOn(SQSClient.prototype, 'send')
      .mockRejectedValue(
        new Error('endpoint https://fixture.example.test/queue?private=value') as never,
      );
    const destroy = jest.spyOn(SQSClient.prototype, 'destroy').mockImplementation(() => undefined);
    const service = new SmokeService(
      new ConfigService({
        AUTH_PROVIDER: 'jwt',
        JWT_SECRET: 'fixture-jwt',
        STORAGE_PROVIDER: 's3',
        S3_BUCKET: 'fixture-media',
        AWS_REGION: 'ap-southeast-1',
        FACE_JOB_TRANSPORT: 'sqs',
        FACE_PROVIDER: 'local',
        NOTIFICATION_DRIVER: 'local',
        APPLICATION_RESULTS_CONSUMER_ENABLED: 'false',
        FACE_JOBS_QUEUE_URL: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/face',
        NOTIFICATION_JOBS_QUEUE_URL:
          'https://sqs.ap-southeast-1.amazonaws.com/123456789012/notification',
        APPLICATION_RESULTS_QUEUE_URL: results,
      }),
      createDatabaseMock('sqs'),
      createStorageMock(),
    );

    const result = await service.check();
    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0][0] as GetQueueAttributesCommand;
    expect(command).toBeInstanceOf(GetQueueAttributesCommand);
    expect(command.input).toEqual({ QueueUrl: results, AttributeNames: ['QueueArn'] });
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('degraded');
    expect(result.checks.cloudQueue).toEqual({ status: 'error', reason: 'Error' });
  });

  it('tái sử dụng trạng thái ok đã cache trong TTL và làm mới sau khi hết hạn khi useCache là true', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-08T07:00:00.000Z'));

    const storage = createStorageMock();
    const service = new SmokeService(
      new ConfigService({
        AUTH_PROVIDER: 'jwt',
        JWT_SECRET: 'fixture-jwt',
        STORAGE_PROVIDER: 'minio',
        FACE_JOB_TRANSPORT: 'bullmq',
        SMOKE_CACHE_TTL_MS: '5000',
      }),
      createDatabaseMock(),
      storage,
    );

    const first = await service.check({ useCache: true });
    jest.advanceTimersByTime(4999);
    const second = await service.check({ useCache: true });

    expect(first).toEqual(second);
    expect(storage.upload).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(1);
    await service.check({ useCache: true });
    expect(storage.upload).toHaveBeenCalledTimes(2);
  });

  it('gộp các lần kiểm tra có cache đồng thời thành một lần thực thi mà không bỏ qua check() không cache', async () => {
    let releaseUpload!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseUpload = resolve;
    });
    const storage = createStorageMock({
      upload: jest.fn(async (key: string) => {
        await gate;
        return { bucket: 'camerai-media', key, sizeBytes: 19, contentType: 'text/plain' };
      }),
    });
    const service = new SmokeService(
      new ConfigService({
        AUTH_PROVIDER: 'jwt',
        JWT_SECRET: 'fixture-jwt',
        STORAGE_PROVIDER: 'minio',
        FACE_JOB_TRANSPORT: 'bullmq',
        SMOKE_CACHE_TTL_MS: '0',
      }),
      createDatabaseMock(),
      storage,
    );

    const p1 = service.check({ useCache: true });
    const p2 = service.check({ useCache: true });
    releaseUpload();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1).toEqual(r2);
    expect(storage.upload).toHaveBeenCalledTimes(1);

    await service.check();
    expect(storage.upload).toHaveBeenCalledTimes(2);
  });

  it('không giữ lại trạng thái degraded trong cache TTL để quá trình phục hồi được ghi nhận ngay lập tức', async () => {
    const download = jest
      .fn()
      .mockRejectedValueOnce(new Error('temporary outage'))
      .mockResolvedValueOnce(Buffer.from('camerai-smoke-check'));
    const storage = createStorageMock({ download });
    const service = new SmokeService(
      new ConfigService({
        AUTH_PROVIDER: 'jwt',
        JWT_SECRET: 'fixture-jwt',
        STORAGE_PROVIDER: 'minio',
        FACE_JOB_TRANSPORT: 'bullmq',
      }),
      createDatabaseMock(),
      storage,
    );

    const degraded = await service.check({ useCache: true });
    expect(degraded.status).toBe('degraded');

    const recovered = await service.check({ useCache: true });
    expect(recovered.status).toBe('ok');
    expect(storage.upload).toHaveBeenCalledTimes(2);
  });
});

describe('SmokeController', () => {
  it('áp dụng InternalTokenGuard cho route kiểm tra readiness', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, SmokeController)).toEqual([InternalTokenGuard]);
  });

  it('đặt HTTP 200 khi ok và 503 khi degraded', async () => {
    const statusMock = jest.fn();
    const res = { status: statusMock } as unknown as Response;

    const okService = {
      check: jest.fn().mockResolvedValue({
        status: 'ok',
        service: 'orchestrator',
        version: 'sha-1',
        timestamp: new Date().toISOString(),
        checks: {
          database: { status: 'ok' },
          auth: { status: 'ok' },
          storage: { status: 'ok' },
          cloudQueue: { status: 'ok' },
        },
      }),
    } as unknown as SmokeService;
    await new SmokeController(okService).check(res);
    expect(statusMock).toHaveBeenLastCalledWith(HttpStatus.OK);

    const degradedService = {
      check: jest.fn().mockResolvedValue({
        status: 'degraded',
        service: 'orchestrator',
        version: 'sha-1',
        timestamp: new Date().toISOString(),
        checks: {
          database: { status: 'error', reason: 'down' },
          auth: { status: 'ok' },
          storage: { status: 'ok' },
          cloudQueue: { status: 'ok' },
        },
      }),
    } as unknown as SmokeService;
    await new SmokeController(degradedService).check(res);
    expect(statusMock).toHaveBeenLastCalledWith(HttpStatus.SERVICE_UNAVAILABLE);
  });
});
