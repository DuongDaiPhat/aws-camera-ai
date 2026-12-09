import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';
import type { Pool } from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { DatabaseModule, PG_POOL } from '../../../src/database/database.module';
import { HealthModule } from '../../../src/health/health.module';
import { StorageModule } from '../../../src/storage/storage.module';
import type { SmokeStatus } from '../../../src/health/smoke.service';

// Luồng HTTP thực -> SmokeService -> PostgreSQL và S3StorageService.
// Chỉ các ranh giới AWS bên ngoài (JWKS, S3Client.send, SQSClient.send) được giả lập kịch bản.
describe('Lỗi các phụ thuộc smoke C1 với PostgreSQL 16 đã migrate', () => {
  jest.setTimeout(120_000);
  let postgres: StartedTestContainer | undefined;
  let app: INestApplication | undefined;
  let server: Server | undefined;
  let pool: Pool;
  let origin: string;
  const internalToken = randomUUID();
  const issuer = 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_QADATest';
  const objects = new Map<string, Buffer>();
  let broken: 'none' | 'auth' | 'storage' | 'cloudQueue' | 'mismatch' = 'none';
  const originalEnv = Object.fromEntries(
    ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN'].map((key) => [
      key,
      process.env[key],
    ]),
  );
  let s3Send: jest.SpyInstance;
  let sqsSend: jest.SpyInstance;

  async function smoke(expected: number): Promise<SmokeStatus> {
    const response = await fetch(`${origin}/internal/smoke`, {
      headers: { 'x-internal-token': internalToken },
      signal: AbortSignal.timeout(10_000),
    });
    expect(response.status).toBe(expected);
    return (await response.json()) as SmokeStatus;
  }

  async function healthy(): Promise<SmokeStatus> {
    const body = await smoke(200);
    expect(body.status).toBe('ok');
    for (const check of Object.values(body.checks)) expect(check.status).toBe('ok');
    expect(body.checks.auth.detail).toBe('provider=cognito,jwksKeys=1');
    expect(body.checks.storage.detail).toBe('provider=s3,bucket=qa-da-smoke');
    expect(body.checks.cloudQueue.detail).toBe('mode=sqs,consumer=true');
    expect(objects.size).toBe(0);
    return body;
  }

  beforeAll(async () => {
    // Thông tin xác thực tổng hợp cố định giúp presigner thực chạy được mà không cần AWS credentials cục bộ.
    process.env.AWS_ACCESS_KEY_ID = 'qa-da-local-access';
    process.env.AWS_SECRET_ACCESS_KEY = 'qa-da-local-secret';
    delete process.env.AWS_SESSION_TOKEN;
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'qa_da_smoke',
        POSTGRES_USER: 'postgres',
        POSTGRES_PASSWORD: 'isolated-fixture',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start();
    server = createServer((_req, res) => {
      res.writeHead(broken === 'auth' ? 503 : 200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(
          broken === 'auth'
            ? { error: 'unavailable' }
            : { keys: [{ kty: 'RSA', kid: 'qa-da', n: 'abc', e: 'AQAB' }] },
        ),
      );
    });
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
    const jwks = `http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks`;
    const realFetch = globalThis.fetch;
    jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input, init) =>
        realFetch(
          typeof input === 'string' && input === `${issuer}/.well-known/jwks.json` ? jwks : input,
          init,
        ),
      );
    s3Send = jest.spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => {
      const input = (command as { input: { Key: string; Body?: Uint8Array } }).input;
      if (command instanceof DeleteObjectCommand) {
        objects.delete(input.Key);
        return {} as never;
      }
      if (broken === 'storage') throw new Error('S3 fixture unavailable');
      if (command instanceof PutObjectCommand) {
        objects.set(input.Key, Buffer.from(input.Body!));
        return {} as never;
      }
      if (command instanceof GetObjectCommand) {
        const bytes = broken === 'mismatch' ? Buffer.from('wrong payload') : objects.get(input.Key);
        if (!bytes) throw new Error('Object not found');
        return { Body: { transformToByteArray: async () => Uint8Array.from(bytes) } } as never;
      }
      throw new Error('Unexpected S3 command');
    });
    sqsSend = jest
      .spyOn(SQSClient.prototype, 'send')
      .mockImplementation(async (command: unknown) => {
        expect(command).toBeInstanceOf(GetQueueAttributesCommand);
        expect((command as GetQueueAttributesCommand).input).toEqual({
          QueueUrl: 'https://sqs.ap-southeast-1.amazonaws.com/000000000000/qa-da-results',
          AttributeNames: ['QueueArn'],
        });
        if (broken === 'cloudQueue') throw new Error('SQS fixture unavailable');
        return {
          Attributes: { QueueArn: 'arn:aws:sqs:ap-southeast-1:000000000000:qa-da-results' },
        } as never;
      });
    const settings = {
      DATABASE_URL: `postgresql://postgres:isolated-fixture@${postgres.getHost()}:${postgres.getMappedPort(5432)}/qa_da_smoke`,
      AUTH_PROVIDER: 'cognito',
      COGNITO_USER_POOL_ID: 'ap-southeast-1_QADATest',
      COGNITO_CLIENT_ID: 'qa-da-client',
      COGNITO_DOMAIN: 'https://qa-da.example.test',
      INTERNAL_SERVICE_TOKEN: internalToken,
      STORAGE_PROVIDER: 's3',
      S3_BUCKET: 'qa-da-smoke',
      AWS_REGION: 'ap-southeast-1',
      MINIO_ENDPOINT: 'http://127.0.0.1:1',
      MINIO_ROOT_PASSWORD: 'isolated-fixture',
      FACE_JOB_TRANSPORT: 'sqs',
      NOTIFICATION_DRIVER: 'sqs',
      APPLICATION_RESULTS_CONSUMER_ENABLED: 'true',
      FACE_JOBS_QUEUE_URL: 'https://sqs.ap-southeast-1.amazonaws.com/000000000000/qa-da-face',
      NOTIFICATION_JOBS_QUEUE_URL:
        'https://sqs.ap-southeast-1.amazonaws.com/000000000000/qa-da-notification',
      APPLICATION_RESULTS_QUEUE_URL:
        'https://sqs.ap-southeast-1.amazonaws.com/000000000000/qa-da-results',
    };
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          ignoreEnvVars: true,
          load: [() => settings],
        }),
        DatabaseModule,
        StorageModule,
        HealthModule,
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    pool = app.get<Pool>(PG_POOL);
    const migrations = resolve(__dirname, '../../../../../db/migrations');
    for (const file of (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort())
      await pool.query(await readFile(resolve(migrations, file), 'utf8'));
    await pool.query("UPDATE cloud_transport_mode SET mode='sqs' WHERE singleton");
    await pool.query(
      "INSERT INTO users (email,full_name,role,cognito_issuer,cognito_sub) VALUES ('qa-da-smoke@example.test','QA DA','CAREGIVER',$1,$2)",
      [issuer, randomUUID()],
    );
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
    expect((await pool.query('SHOW server_version')).rows[0].server_version).toMatch(/^16\./);
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      try {
        if (server)
          await new Promise<void>((done) => {
            server!.closeAllConnections();
            server!.close(() => done());
          });
      } finally {
        jest.restoreAllMocks();
        for (const [key, value] of Object.entries(originalEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        await postgres?.stop();
      }
    }
  });

  it('IT-C1-029 báo cáo cả bốn thành phần phụ thuộc đều khỏe mạnh bằng PostgreSQL thực và S3 adapter thực', async () => {
    await healthy();
    expect(s3Send.mock.calls.some(([command]) => command instanceof PutObjectCommand)).toBe(true);
    expect(s3Send.mock.calls.some(([command]) => command instanceof GetObjectCommand)).toBe(true);
    expect(s3Send.mock.calls.some(([command]) => command instanceof DeleteObjectCommand)).toBe(
      true,
    );
    expect(sqsSend).toHaveBeenCalled();
  });

  it('IT-C1-030 báo lỗi database từ quan hệ thực bị thiếu, giữ nguyên các kiểm tra khác, sau đó tự phục hồi', async () => {
    await pool.query('ALTER TABLE users RENAME TO qa_da_users_unavailable');
    try {
      const body = await smoke(503);
      expect(body.status).toBe('degraded');
      expect(body.checks.database.status).toBe('error');
      for (const key of ['auth', 'storage', 'cloudQueue'] as const)
        expect(body.checks[key].status).toBe('ok');
    } finally {
      await pool.query('ALTER TABLE qa_da_users_unavailable RENAME TO users');
    }
    await healthy();
  });

  it.each([
    ['IT-C1-031', 'auth'],
    ['IT-C1-032', 'storage'],
    ['IT-C1-033', 'cloudQueue'],
  ] as const)(
    '%s báo lỗi phụ thuộc %s riêng biệt và tự phục hồi mà không cần khởi động lại ứng dụng',
    async (_id, dependency) => {
      broken = dependency;
      try {
        const body = await smoke(503);
        expect(body.status).toBe('degraded');
        for (const [key, check] of Object.entries(body.checks))
          expect(check.status).toBe(key === dependency ? 'error' : 'ok');
        expect(body.checks[dependency].reason).toBeTruthy();
        expect(objects.size).toBe(0);
      } finally {
        broken = 'none';
      }
      await healthy();
    },
  );

  it('IT-C1-034 phát hiện dữ liệu S3 roundtrip bị hỏng và vẫn dọn sạch object smoke', async () => {
    broken = 'mismatch';
    try {
      const body = await smoke(503);
      expect(body.checks.storage).toEqual({
        status: 'error',
        reason: 'Storage roundtrip payload mismatch',
      });
      expect(objects.size).toBe(0);
    } finally {
      broken = 'none';
    }
    await healthy();
  });

  it('IT-C1-035 phát hiện sự không khớp queue transport giữa env và database rồi tự phục hồi', async () => {
    await pool.query("UPDATE cloud_transport_mode SET mode='bullmq' WHERE singleton");
    try {
      const body = await smoke(503);
      expect(body.checks.database.status).toBe('ok');
      expect(body.checks.cloudQueue).toEqual({
        status: 'error',
        reason: 'Transport mismatch env=sqs db=bullmq',
      });
    } finally {
      await pool.query("UPDATE cloud_transport_mode SET mode='sqs' WHERE singleton");
    }
    await healthy();
  });
});
