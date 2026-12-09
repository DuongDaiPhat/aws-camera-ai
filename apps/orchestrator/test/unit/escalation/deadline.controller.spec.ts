import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  INestApplication,
  NotFoundException,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { InternalTokenGuard } from '../../../src/ai-results/internal-token.guard';
import { DeadlineCommandService } from '../../../src/escalation/deadline-command.service';
import { DeadlineController } from '../../../src/escalation/deadline.controller';

describe('DeadlineController HTTP API (US-13 / AWS-06)', () => {
  let app: INestApplication;
  let baseUrl: string;
  const internalToken = 's'.repeat(32);
  const eventId = randomUUID();
  const commandId = randomUUID();

  const commandService = {
    applyCommand: jest.fn(),
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true })],
      controllers: [DeadlineController],
      providers: [
        InternalTokenGuard,
        { provide: DeadlineCommandService, useValue: commandService },
        {
          provide: ConfigService,
          useValue: new ConfigService({ INTERNAL_SERVICE_TOKEN: internalToken }),
        },
      ],
    }).compile();

    app = module.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.listen(0, '127.0.0.1');
    baseUrl = `${await app.getUrl()}/api/v1/internal/events`;
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('rejects unauthenticated or invalid X-Internal-Token with 401', async () => {
    const validBody = {
      schemaVersion: 1,
      commandId,
      eventId,
      deadlineVersion: 1,
      expectedDeadlineAt: '2026-12-09T09:00:00Z',
    };

    const noToken = await fetch(`${baseUrl}/${eventId}/deadline`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(validBody),
    });
    expect(noToken.status).toBe(401);

    const wrongToken = await fetch(`${baseUrl}/${eventId}/deadline`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-token': 'wrong' },
      body: JSON.stringify(validBody),
    });
    expect(wrongToken.status).toBe(401);
    expect(commandService.applyCommand).not.toHaveBeenCalled();
  });

  it('validates UUID path, schemaVersion, unknown fields, and UTC Z timestamp (400)', async () => {
    const headers = { 'content-type': 'application/json', 'x-internal-token': internalToken };

    const badPath = await fetch(`${baseUrl}/not-a-uuid/deadline`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        schemaVersion: 1,
        commandId,
        eventId,
        deadlineVersion: 1,
        expectedDeadlineAt: '2026-12-09T09:00:00Z',
      }),
    });
    expect(badPath.status).toBe(400);

    const extraField = await fetch(`${baseUrl}/${eventId}/deadline`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        schemaVersion: 1,
        commandId,
        eventId,
        deadlineVersion: 1,
        expectedDeadlineAt: '2026-12-09T09:00:00Z',
        extra: true,
      }),
    });
    expect(extraField.status).toBe(400);

    const badTimestamp = await fetch(`${baseUrl}/${eventId}/deadline`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        schemaVersion: 1,
        commandId,
        eventId,
        deadlineVersion: 1,
        expectedDeadlineAt: '2026-12-09T09:00:00+07:00',
      }),
    });
    expect(badTimestamp.status).toBe(400);
    expect(commandService.applyCommand).not.toHaveBeenCalled();
  });

  it('delegates valid command and propagates 200, 404, and 409 responses', async () => {
    const headers = { 'content-type': 'application/json', 'x-internal-token': internalToken };
    const body = {
      schemaVersion: 1,
      commandId,
      eventId,
      deadlineVersion: 2,
      expectedDeadlineAt: '2026-12-09T09:00:00Z',
    };

    commandService.applyCommand.mockResolvedValueOnce({
      commandId,
      disposition: 'APPLIED',
      reason: 'ESCALATED',
      aggregateVersion: 4,
    });
    const okRes = await fetch(`${baseUrl}/${eventId}/deadline`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      commandId,
      disposition: 'APPLIED',
      reason: 'ESCALATED',
      aggregateVersion: 4,
    });
    expect(commandService.applyCommand).toHaveBeenCalledWith(
      eventId,
      expect.objectContaining(body),
    );

    commandService.applyCommand.mockRejectedValueOnce(
      new NotFoundException({ code: 'EVENT_NOT_FOUND', message: 'Not found' }),
    );
    const notFoundRes = await fetch(`${baseUrl}/${eventId}/deadline`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    expect(notFoundRes.status).toBe(404);

    commandService.applyCommand.mockRejectedValueOnce(
      new ConflictException({
        code: 'NOT_DUE',
        retryAt: '2026-12-09T09:01:00.000Z',
        message: 'Not due',
      }),
    );
    const conflictRes = await fetch(`${baseUrl}/${eventId}/deadline`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.json()).toMatchObject({
      code: 'NOT_DUE',
      retryAt: '2026-12-09T09:01:00.000Z',
    });
  });
});
