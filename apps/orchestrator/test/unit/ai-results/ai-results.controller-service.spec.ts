import 'reflect-metadata';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import type { PoolClient } from 'pg';
import { AiResultOutboxService } from '../../../src/ai-results/ai-result-outbox.service';
import { AiResultValidator } from '../../../src/ai-results/ai-result.validator';
import { AiResultsController } from '../../../src/ai-results/ai-results.controller';
import {
  AiResultEventNotFoundError,
  AiResultIdempotencyConflictError,
  AiResultsRepository,
} from '../../../src/ai-results/ai-results.repository';
import { AiResultsService } from '../../../src/ai-results/ai-results.service';
import { SubmitAiResultDto } from '../../../src/ai-results/dto/submit-ai-result.dto';

const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const RESULT_ID = '22222222-2222-4222-8222-222222222222';
const REQUEST_ID = '33333333-3333-4333-8333-333333333333';

function makeDto(overrides: Partial<SubmitAiResultDto> = {}): SubmitAiResultDto {
  return {
    schemaVersion: 1,
    resultId: RESULT_ID,
    requestId: REQUEST_ID,
    eventId: EVENT_ID,
    observationId: 'track:t1:face',
    revision: 1,
    module: 'M1_FACE',
    modelVersion: 'face-v1',
    processedAt: '2026-12-01T10:00:00.000Z',
    personStatus: 'UNKNOWN',
    matchedKnownFaceId: null,
    collectionVersion: 1,
    results: [
      {
        module: 'M1_FACE',
        label: 'UNKNOWN',
        confidence: 0.8,
        boundingBox: { x: 0.1, y: 0.1, width: 0.2, height: 0.3 },
        metadata: {
          similarity: 0.2,
          confidencePolicyVersion: 'inverse-similarity-v1',
        },
      },
    ],
    error: null,
    ...overrides,
  };
}

describe('AiResultsController & AiResultsService', () => {
  it('AiResultsController delegates submit to AiResultsService', async () => {
    const accepted = { resultId: RESULT_ID, disposition: 'ACCEPTED' as const, aggregateVersion: 2 };
    const service = { submit: jest.fn().mockResolvedValue(accepted) };
    const controller = new AiResultsController(service as unknown as AiResultsService);
    const dto = makeDto();

    await expect(controller.submit(EVENT_ID, dto)).resolves.toEqual(accepted);
    expect(service.submit).toHaveBeenCalledWith(EVENT_ID, dto);
  });

  it('canonicalizes payload hashes deterministically and triggers outbox only on ACCEPTED without transactionClient', async () => {
    const submission = {
      schemaVersion: 1 as const,
      resultId: RESULT_ID,
      requestId: REQUEST_ID,
      eventId: EVENT_ID,
      observationId: 'track:t1:face',
      revision: 1,
      module: 'M1_FACE' as const,
      modelVersion: 'face-v1',
      processedAt: '2026-12-01T10:00:00.000Z',
      personStatus: 'UNKNOWN' as const,
      matchedKnownFaceId: null,
      results: [],
      error: null,
    };
    const validator = { validate: jest.fn().mockReturnValue(submission) };
    const repository = {
      applyResult: jest.fn().mockResolvedValue({
        resultId: RESULT_ID,
        disposition: 'ACCEPTED',
        aggregateVersion: 2,
        eventId: EVENT_ID,
        correlationId: 'corr-1',
      }),
    };
    const outboxService = { dispatchAvailable: jest.fn().mockResolvedValue(undefined) };

    const service = new AiResultsService(
      validator as unknown as AiResultValidator,
      repository as unknown as AiResultsRepository,
      outboxService as unknown as AiResultOutboxService,
    );

    const dtoA = makeDto({
      results: [
        {
          module: 'M1_FACE',
          label: 'UNKNOWN',
          confidence: 0.8,
          boundingBox: { x: 0.1, y: 0.1, width: 0.2, height: 0.3 },
          metadata: { b: 2, a: 1, nested: [{ z: 1, a: 2 }] },
        },
      ],
    });
    const dtoB = makeDto({
      results: [
        {
          module: 'M1_FACE',
          label: 'UNKNOWN',
          confidence: 0.8,
          boundingBox: { height: 0.3, width: 0.2, y: 0.1, x: 0.1 },
          metadata: { nested: [{ a: 2, z: 1 }], a: 1, b: 2 },
        },
      ],
    });
    const dtoOptionalNulls = makeDto({
      requestId: undefined,
      personStatus: undefined,
      collectionVersion: undefined,
    });

    await expect(service.submit(EVENT_ID, dtoA)).resolves.toEqual({
      resultId: RESULT_ID,
      disposition: 'ACCEPTED',
      aggregateVersion: 2,
    });
    expect(outboxService.dispatchAvailable).toHaveBeenCalledTimes(1);

    // Passing transactionClient suppresses immediate outbox dispatch
    repository.applyResult.mockResolvedValueOnce({
      resultId: RESULT_ID,
      disposition: 'ACCEPTED',
      aggregateVersion: 3,
      eventId: EVENT_ID,
      correlationId: 'corr-1',
    });
    const txClient = {} as PoolClient;
    await service.submit(EVENT_ID, dtoA, txClient);
    expect(outboxService.dispatchAvailable).toHaveBeenCalledTimes(1);

    // Identical canonical metadata produces identical SHA-256 hash
    const hashA = repository.applyResult.mock.calls[0]?.[1];
    await service.submit(EVENT_ID, dtoB);
    const hashB = repository.applyResult.mock.calls[2]?.[1];
    expect(hashA).toBe(hashB);

    // Optional undefined fields normalize to null in payload
    await service.submit(EVENT_ID, dtoOptionalNulls);
    const nullPayload = repository.applyResult.mock.calls[3]?.[2];
    expect(nullPayload).toMatchObject({
      requestId: null,
      personStatus: null,
      collectionVersion: null,
    });

    // DUPLICATE disposition does not trigger outbox dispatch
    outboxService.dispatchAvailable.mockClear();
    repository.applyResult.mockResolvedValueOnce({
      resultId: RESULT_ID,
      disposition: 'DUPLICATE',
      aggregateVersion: 2,
      eventId: EVENT_ID,
      correlationId: 'corr-1',
    });
    await expect(service.submit(EVENT_ID, dtoA)).resolves.toEqual({
      resultId: RESULT_ID,
      disposition: 'DUPLICATE',
      aggregateVersion: 2,
    });
    expect(outboxService.dispatchAvailable).not.toHaveBeenCalled();
  });

  it('maps AiResultEventNotFoundError to 404, AiResultIdempotencyConflictError to 409, and rethrows unknown errors', async () => {
    const validator = { validate: jest.fn().mockReturnValue({ module: 'M1_FACE' }) };
    const repository = {
      applyResult: jest
        .fn()
        .mockRejectedValueOnce(new AiResultEventNotFoundError(EVENT_ID))
        .mockRejectedValueOnce(new AiResultIdempotencyConflictError(RESULT_ID))
        .mockRejectedValueOnce(new Error('pg timeout')),
    };
    const outboxService = { dispatchAvailable: jest.fn() };
    const service = new AiResultsService(
      validator as unknown as AiResultValidator,
      repository as unknown as AiResultsRepository,
      outboxService as unknown as AiResultOutboxService,
    );

    await expect(service.submit(EVENT_ID, makeDto())).rejects.toThrow(NotFoundException);
    await expect(service.submit(EVENT_ID, makeDto())).rejects.toThrow(ConflictException);
    await expect(service.submit(EVENT_ID, makeDto())).rejects.toThrow('pg timeout');
  });

  it('validates SubmitAiResultDto nested types and ValidateIf nullability via class-transformer/validator', () => {
    const withBoxAndNullError = plainToInstance(SubmitAiResultDto, makeDto());
    expect(validateSync(withBoxAndNullError)).toHaveLength(0);

    const withNullBoxAndError = plainToInstance(
      SubmitAiResultDto,
      makeDto({
        personStatus: undefined,
        results: [
          {
            module: 'M1_FACE',
            label: 'UNDETERMINED',
            confidence: null,
            boundingBox: null,
            metadata: {},
          },
        ],
        error: { code: 'TIMEOUT', message: 'timed out' },
      }),
    );
    expect(validateSync(withNullBoxAndError)).toHaveLength(0);
  });
});
