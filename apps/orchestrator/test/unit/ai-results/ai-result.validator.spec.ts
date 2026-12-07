import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AiResultValidator } from '../../../src/ai-results/ai-result.validator';
import {
  AiResultItemDto,
  SubmitAiResultDto,
} from '../../../src/ai-results/dto/submit-ai-result.dto';

const EVENT_ID = '11111111-1111-4111-8111-111111111111';

function faceItem(overrides: Partial<AiResultItemDto> = {}): AiResultItemDto {
  return Object.assign(new AiResultItemDto(), {
    module: 'M1_FACE',
    label: 'UNKNOWN',
    confidence: 0.8,
    boundingBox: { x: 0.1, y: 0.1, width: 0.4, height: 0.5 },
    metadata: {
      similarity: 0.2,
      thresholdUsed: 0.6,
      confidencePolicyVersion: 'inverse-similarity-v1',
      qualityReason: null,
    },
    ...overrides,
  });
}

function faceSubmission(overrides: Partial<SubmitAiResultDto> = {}): SubmitAiResultDto {
  return Object.assign(new SubmitAiResultDto(), {
    schemaVersion: 1,
    resultId: '22222222-2222-4222-8222-222222222222',
    requestId: '33333333-3333-4333-8333-333333333333',
    eventId: EVENT_ID,
    observationId: 'frame-101',
    revision: 1,
    module: 'M1_FACE',
    modelVersion: 'face-v1',
    processedAt: new Date().toISOString(),
    personStatus: 'UNKNOWN',
    matchedKnownFaceId: null,
    collectionVersion: 1,
    results: [faceItem()],
    error: null,
    ...overrides,
  });
}

describe('AiResultValidator (US-11)', () => {
  let validator: AiResultValidator;

  beforeEach(() => {
    validator = new AiResultValidator(
      new ConfigService({
        AI_RESULT_MAX_ITEMS: '20',
        AI_RESULT_MAX_METADATA_BYTES: '16384',
        AI_RESULT_MAX_METADATA_DEPTH: '5',
        AI_RESULT_MAX_FUTURE_SECONDS: '300',
      }),
    );
  });

  it('chuẩn hóa M1 UNKNOWN với confidence bằng 1 trừ similarity', () => {
    const result = validator.validate(EVENT_ID, faceSubmission());

    expect(result.personStatus).toBe('UNKNOWN');
    expect(result.results[0]).toMatchObject({
      label: 'UNKNOWN',
      confidence: 0.8,
      status: 'SUCCESS',
      modelVersion: 'face-v1',
    });
  });

  it('từ chối khi confidence UNKNOWN bị gán bằng similarity', () => {
    const dto = faceSubmission({ results: [faceItem({ confidence: 0.2 })] });
    expect(() => validator.validate(EVENT_ID, dto)).toThrow(BadRequestException);
  });

  it('giữ UNDETERMINED với confidence null và không coi no-face là lỗi kỹ thuật', () => {
    const dto = faceSubmission({
      personStatus: 'UNDETERMINED',
      results: [
        faceItem({
          label: 'UNDETERMINED',
          confidence: null,
          metadata: {
            similarity: null,
            thresholdUsed: 0.6,
            confidencePolicyVersion: 'inverse-similarity-v1',
            qualityReason: 'NO_FACE',
          },
        }),
      ],
    });

    expect(validator.validate(EVENT_ID, dto).results[0]).toMatchObject({
      label: 'UNDETERMINED',
      confidence: null,
      status: 'SUCCESS',
    });
  });

  it('từ chối bounding box vượt khung hình chuẩn hóa', () => {
    const dto = faceSubmission({
      results: [faceItem({ boundingBox: { x: 0.8, y: 0, width: 0.3, height: 1 } })],
    });
    expect(() => validator.validate(EVENT_ID, dto)).toThrow(BadRequestException);
  });

  it('từ chối metadata chứa embedding hoặc token', () => {
    const dto = faceSubmission({
      results: [faceItem({ metadata: { embedding: [0.1, 0.2] } })],
    });
    expect(() => validator.validate(EVENT_ID, dto)).toThrow(BadRequestException);
  });

  it('phân biệt lỗi kỹ thuật M1 với UNDETERMINED', () => {
    const dto = faceSubmission({
      personStatus: undefined,
      results: [],
      error: { code: 'MODEL_TIMEOUT', message: 'Model timeout' },
    });
    const result = validator.validate(EVENT_ID, dto);
    expect(result.results[0]).toMatchObject({
      label: null,
      confidence: null,
      status: 'ERROR',
      error: { code: 'MODEL_TIMEOUT' },
    });
  });

  it('từ chối M4 chưa đủ dwell', () => {
    const dto = faceSubmission({
      module: 'M4_ZONE',
      personStatus: undefined,
      results: [
        Object.assign(new AiResultItemDto(), {
          module: 'M4_ZONE',
          label: 'RESTRICTED_ZONE',
          confidence: 0.75,
          boundingBox: null,
          metadata: {
            scheduleActive: true,
            scoreSource: 'FRIGATE_PERSON_DETECTION',
            dwellSeconds: 1,
            minDwellSeconds: 2,
          },
        }),
      ],
    });
    expect(() => validator.validate(EVENT_ID, dto)).toThrow(BadRequestException);
  });

  it.each([
    { zoneConfigVersion: 0 },
    { observedAt: 'invalid-date' },
    { dwellSeconds: 2 },
    { enteredAt: new Date().toISOString() },
    { minDwellSeconds: -1 },
    { minDwellSeconds: 301 },
    { scheduleActive: false },
    { scoreSource: 'FACE_SIMILARITY' },
  ])('từ chối bằng chứng loitering M4 không hợp lệ: %j', (override) => {
    const dto = faceSubmission({
      module: 'M4_ZONE',
      personStatus: undefined,
      results: [
        {
          module: 'M4_ZONE',
          label: 'RESTRICTED_ZONE',
          confidence: 0.9,
          boundingBox: null,
          metadata: {
            scheduleActive: true,
            scoreSource: 'FRIGATE_PERSON_DETECTION',
            dwellEvidence: 'FRIGATE_CURRENT_ZONE_LOITERING',
            enteredAt: null,
            dwellSeconds: null,
            minDwellSeconds: 2,
            zoneConfigVersion: 7,
            observedAt: new Date().toISOString(),
            ...override,
          },
        },
      ],
    });
    expect(() => validator.validate(EVENT_ID, dto)).toThrow(BadRequestException);
  });

  it('validates constructor positive integers and all submission/item/module rejection branches', () => {
    expect(
      () =>
        new AiResultValidator(
          new ConfigService({
            AI_RESULT_MAX_ITEMS: '0',
            AI_RESULT_MAX_METADATA_BYTES: '16384',
            AI_RESULT_MAX_METADATA_DEPTH: '5',
            AI_RESULT_MAX_FUTURE_SECONDS: '300',
          }),
        ),
    ).toThrow('AI_RESULT_MAX_ITEMS phải là số nguyên dương.');

    expect(() =>
      validator.validate(
        EVENT_ID,
        faceSubmission({ eventId: '99999999-9999-4999-8999-999999999999' }),
      ),
    ).toThrow(BadRequestException);

    expect(() =>
      validator.validate(
        EVENT_ID,
        faceSubmission({ processedAt: new Date(Date.now() + 600_000).toISOString() }),
      ),
    ).toThrow(BadRequestException);

    expect(() =>
      validator.validate(
        EVENT_ID,
        faceSubmission({ results: Array.from({ length: 21 }, () => faceItem()) }),
      ),
    ).toThrow(BadRequestException);

    expect(() =>
      validator.validate(
        EVENT_ID,
        faceSubmission({ error: { code: 'ERR', message: 'err' }, results: [faceItem()] }),
      ),
    ).toThrow(BadRequestException);

    expect(() =>
      validator.validate(EVENT_ID, faceSubmission({ error: null, results: [] })),
    ).toThrow(BadRequestException);

    expect(() =>
      validator.validate(EVENT_ID, faceSubmission({ results: [faceItem({ module: 'M3_FIRE' })] })),
    ).toThrow(BadRequestException);

    expect(() =>
      validator.validate(EVENT_ID, faceSubmission({ results: [faceItem({ confidence: 1.5 })] })),
    ).toThrow(BadRequestException);

    expect(() =>
      validator.validate(
        EVENT_ID,
        faceSubmission({
          results: [faceItem({ boundingBox: { x: -0.1, y: 0, width: 0.2, height: 0.2 } })],
        }),
      ),
    ).toThrow(BadRequestException);

    expect(() =>
      validator.validate(
        EVENT_ID,
        faceSubmission({ results: [faceItem({ metadata: { big: 'a'.repeat(20_000) } })] }),
      ),
    ).toThrow(BadRequestException);

    expect(() =>
      validator.validate(
        EVENT_ID,
        faceSubmission({
          results: [
            faceItem({
              metadata: { a: { b: { c: { d: { e: { f: 1 } } } } } },
            }),
          ],
        }),
      ),
    ).toThrow(BadRequestException);

    expect(() =>
      validator.validate(
        EVENT_ID,
        faceSubmission({
          results: [faceItem({ metadata: { nested: [{ access_token: 'secret' }] } })],
        }),
      ),
    ).toThrow(BadRequestException);
  });

  it('validates M1_FACE KNOWN, empty-collection-v1, error/identity mismatches, M4_ZONE valid, and other AI modules', () => {
    const knownFaceId = '44444444-4444-4444-8444-444444444444';
    expect(
      validator.validate(
        EVENT_ID,
        faceSubmission({
          personStatus: 'KNOWN',
          matchedKnownFaceId: knownFaceId,
          results: [
            faceItem({
              label: 'KNOWN',
              confidence: 0.92,
              metadata: { similarity: 0.92, confidencePolicyVersion: 'similarity-v1' },
            }),
          ],
        }),
      ).matchedKnownFaceId,
    ).toBe(knownFaceId);

    expect(
      validator.validate(
        EVENT_ID,
        faceSubmission({
          personStatus: 'UNKNOWN',
          results: [
            faceItem({
              label: 'UNKNOWN',
              confidence: 1,
              metadata: { similarity: null, confidencePolicyVersion: 'empty-collection-v1' },
            }),
          ],
        }),
      ).results[0]?.confidence,
    ).toBe(1);

    // M1 error with personStatus -> INVALID_FACE_ERROR
    expect(() =>
      validator.validate(
        EVENT_ID,
        faceSubmission({
          personStatus: 'UNKNOWN',
          results: [],
          error: { code: 'ERR', message: 'err' },
        }),
      ),
    ).toThrow(BadRequestException);

    // M1 missing personStatus -> INVALID_FACE_RESULT
    expect(() => validator.validate(EVENT_ID, faceSubmission({ personStatus: undefined }))).toThrow(
      BadRequestException,
    );

    // M1 label != personStatus -> INVALID_FACE_RESULT
    expect(() =>
      validator.validate(
        EVENT_ID,
        faceSubmission({ personStatus: 'KNOWN', matchedKnownFaceId: knownFaceId }),
      ),
    ).toThrow(BadRequestException);

    // KNOWN without matchedKnownFaceId -> INVALID_FACE_IDENTITY
    expect(() =>
      validator.validate(
        EVENT_ID,
        faceSubmission({
          personStatus: 'KNOWN',
          matchedKnownFaceId: null,
          results: [
            faceItem({
              label: 'KNOWN',
              confidence: 0.9,
              metadata: { similarity: 0.9, confidencePolicyVersion: 'v1' },
            }),
          ],
        }),
      ),
    ).toThrow(BadRequestException);

    // Missing confidencePolicyVersion -> INVALID_FACE_METADATA
    expect(() =>
      validator.validate(
        EVENT_ID,
        faceSubmission({ results: [faceItem({ metadata: { similarity: 0.2 } })] }),
      ),
    ).toThrow(BadRequestException);

    // UNDETERMINED with non-null confidence -> INVALID_FACE_SCORE
    expect(() =>
      validator.validate(
        EVENT_ID,
        faceSubmission({
          personStatus: 'UNDETERMINED',
          results: [
            faceItem({
              label: 'UNDETERMINED',
              confidence: 0.5,
              metadata: { similarity: null, confidencePolicyVersion: 'v1' },
            }),
          ],
        }),
      ),
    ).toThrow(BadRequestException);

    // UNKNOWN with null confidence or missing similarity (non-empty-collection) -> INVALID_FACE_SCORE
    expect(() =>
      validator.validate(EVENT_ID, faceSubmission({ results: [faceItem({ confidence: null })] })),
    ).toThrow(BadRequestException);
    expect(() =>
      validator.validate(
        EVENT_ID,
        faceSubmission({
          results: [
            faceItem({
              confidence: 0.8,
              metadata: { similarity: null, confidencePolicyVersion: 'v1' },
            }),
          ],
        }),
      ),
    ).toThrow(BadRequestException);

    // Valid M4_ZONE standard dwell & loitering
    expect(
      validator.validate(
        EVENT_ID,
        faceSubmission({
          module: 'M4_ZONE',
          personStatus: undefined,
          results: [
            Object.assign(new AiResultItemDto(), {
              module: 'M4_ZONE',
              label: 'RESTRICTED_ZONE',
              confidence: 0.9,
              boundingBox: null,
              metadata: {
                scheduleActive: true,
                scoreSource: 'FRIGATE_PERSON_DETECTION',
                dwellSeconds: 5,
                minDwellSeconds: 2,
              },
            }),
          ],
        }),
      ).module,
    ).toBe('M4_ZONE');
    expect(
      validator.validate(
        EVENT_ID,
        faceSubmission({
          module: 'M4_ZONE',
          personStatus: undefined,
          results: [
            Object.assign(new AiResultItemDto(), {
              module: 'M4_ZONE',
              label: 'RESTRICTED_ZONE',
              confidence: 0.9,
              boundingBox: null,
              metadata: {
                scheduleActive: true,
                scoreSource: 'FRIGATE_PERSON_DETECTION',
                dwellEvidence: 'FRIGATE_CURRENT_ZONE_LOITERING',
                enteredAt: null,
                dwellSeconds: null,
                minDwellSeconds: 2,
                zoneConfigVersion: 7,
                observedAt: new Date().toISOString(),
              },
            }),
          ],
        }),
      ).module,
    ).toBe('M4_ZONE');

    // M4_ZONE with error -> INVALID_ZONE_RESULT
    expect(() =>
      validator.validate(
        EVENT_ID,
        faceSubmission({
          module: 'M4_ZONE',
          personStatus: undefined,
          results: [],
          error: { code: 'ERR', message: 'fail' },
        }),
      ),
    ).toThrow(BadRequestException);

    // Other modules valid label vs personStatus vs invalid label
    expect(
      validator.validate(
        EVENT_ID,
        faceSubmission({
          module: 'M2A_FALL',
          personStatus: undefined,
          results: [
            Object.assign(new AiResultItemDto(), {
              module: 'M2A_FALL',
              label: 'FALL_DETECTED',
              confidence: 0.91,
              boundingBox: null,
              metadata: {},
            }),
          ],
        }),
      ).module,
    ).toBe('M2A_FALL');

    expect(() =>
      validator.validate(
        EVENT_ID,
        faceSubmission({
          module: 'M2A_FALL',
          personStatus: 'UNKNOWN',
          results: [
            Object.assign(new AiResultItemDto(), {
              module: 'M2A_FALL',
              label: 'FALL_DETECTED',
              confidence: 0.91,
              boundingBox: null,
              metadata: {},
            }),
          ],
        }),
      ),
    ).toThrow(BadRequestException);

    expect(() =>
      validator.validate(
        EVENT_ID,
        faceSubmission({
          module: 'M3_FIRE',
          personStatus: undefined,
          results: [
            Object.assign(new AiResultItemDto(), {
              module: 'M3_FIRE',
              label: 'WRONG_LABEL',
              confidence: 0.91,
              boundingBox: null,
              metadata: {},
            }),
          ],
        }),
      ),
    ).toThrow(BadRequestException);
  });

  it('rejects unparseable or non-ISO-8601 processedAt and accepts valid ISO-8601 timestamps', () => {
    for (const invalidProcessedAt of ['not-a-date', '', 'May 1, 2026', '2026-02-30T10:00:00Z']) {
      let caught: unknown;
      try {
        validator.validate(EVENT_ID, faceSubmission({ processedAt: invalidProcessedAt }));
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(BadRequestException);
      expect((caught as BadRequestException).getResponse()).toMatchObject({
        error: { code: 'INVALID_PROCESSED_AT' },
      });
    }

    for (const validProcessedAt of [
      '2026-09-23T10:00:00.000Z',
      '2026-09-23T10:00:00.123456Z',
      '2026-10-18T00:00:16Z',
      '2026-09-23T10:00:00+07:00',
    ]) {
      const validated = validator.validate(
        EVENT_ID,
        faceSubmission({ processedAt: validProcessedAt }),
      );
      expect(validated.processedAt).toBe(validProcessedAt);
    }
  });
});
