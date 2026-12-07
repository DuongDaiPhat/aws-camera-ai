import type { PoolClient } from 'pg';
import type { ValidatedAiResultSubmission } from '../../../src/ai-results/ai-result.types';
import {
  AiResultEventNotFoundError,
  AiResultIdempotencyConflictError,
  AiResultsRepository,
} from '../../../src/ai-results/ai-results.repository';
import type { DatabaseService } from '../../../src/database/database.service';

const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const RESULT_ID = '22222222-2222-4222-8222-222222222222';
const CAMERA_ID = '33333333-3333-4333-8333-333333333333';
const KNOWN_FACE_ID = '44444444-4444-4444-8444-444444444444';
const ZONE_ID = '55555555-5555-4555-8555-555555555555';

function makeDb() {
  const clientQuery = jest.fn();
  const dbQuery = jest.fn();
  const client = { query: clientQuery } as unknown as PoolClient;
  const db = {
    query: dbQuery,
    transaction: jest.fn(async (work: (c: PoolClient) => Promise<unknown>) => work(client)),
  } as unknown as DatabaseService;
  return { db, dbQuery, clientQuery, client };
}

function baseEventRow(overrides: Record<string, unknown> = {}) {
  return {
    id: EVENT_ID,
    camera_id: CAMERA_ID,
    zone_id: null,
    event_type: 'PERSON_DETECTED',
    status: 'DETECTED',
    priority: 'P3',
    track_id: 'track-1',
    ai_label: null,
    confidence: null,
    ai_model_version: null,
    ai_processed_at: null,
    ai_results: [],
    person_status: null,
    matched_known_face_id: null,
    aggregate_version: '1',
    correlation_id: 'corr-1',
    ...overrides,
  };
}

function makeSubmission(
  overrides: Partial<ValidatedAiResultSubmission> = {},
): ValidatedAiResultSubmission {
  return {
    schemaVersion: 1,
    resultId: RESULT_ID,
    requestId: 'req-1',
    eventId: EVENT_ID,
    observationId: 'track:track-1:face',
    revision: 1,
    module: 'M1_FACE',
    modelVersion: 'face-v1',
    processedAt: '2026-12-01T10:00:00.000Z',
    personStatus: 'UNKNOWN',
    matchedKnownFaceId: null,
    results: [
      {
        resultId: RESULT_ID,
        observationId: 'track:track-1:face',
        revision: 1,
        module: 'M1_FACE',
        label: 'UNKNOWN',
        confidence: 0.8,
        modelVersion: 'face-v1',
        processedAt: '2026-12-01T10:00:00.000Z',
        status: 'SUCCESS',
        error: null,
        boundingBox: null,
        metadata: { similarity: 0.2, confidencePolicyVersion: 'inverse-similarity-v1' },
      },
    ],
    error: null,
    ...overrides,
  };
}

describe('AiResultsRepository (unit)', () => {
  it('throws AiResultEventNotFoundError when event does not exist and supports external PoolClient', async () => {
    const { db, clientQuery, client } = makeDb();
    const repo = new AiResultsRepository(db);

    clientQuery.mockResolvedValueOnce({ rows: [] });
    await expect(repo.applyResult(makeSubmission(), 'hash-1', {})).rejects.toThrow(
      AiResultEventNotFoundError,
    );

    clientQuery.mockResolvedValueOnce({ rows: [] });
    await expect(repo.applyResult(makeSubmission(), 'hash-1', {}, client)).rejects.toThrow(
      AiResultEventNotFoundError,
    );
  });

  it('handles duplicate receipts (PROCESSED -> DUPLICATE, IGNORED -> STALE) and idempotency conflicts', async () => {
    const { db, clientQuery } = makeDb();
    const repo = new AiResultsRepository(db);
    const event = baseEventRow({ aggregate_version: '4' });

    // PROCESSED -> DUPLICATE
    clientQuery
      .mockResolvedValueOnce({ rows: [event] })
      .mockResolvedValueOnce({ rowCount: 0, rows: [] })
      .mockResolvedValueOnce({
        rows: [{ event_id: EVENT_ID, payload_hash: 'hash-1', status: 'PROCESSED' }],
      });
    await expect(repo.applyResult(makeSubmission(), 'hash-1', {})).resolves.toEqual({
      resultId: RESULT_ID,
      disposition: 'DUPLICATE',
      aggregateVersion: 4,
      eventId: EVENT_ID,
      correlationId: 'corr-1',
    });

    // IGNORED -> STALE
    clientQuery
      .mockResolvedValueOnce({ rows: [event] })
      .mockResolvedValueOnce({ rowCount: 0, rows: [] })
      .mockResolvedValueOnce({
        rows: [{ event_id: EVENT_ID, payload_hash: 'hash-1', status: 'IGNORED' }],
      });
    await expect(repo.applyResult(makeSubmission(), 'hash-1', {})).resolves.toMatchObject({
      disposition: 'STALE',
    });

    // Payload hash conflict -> AiResultIdempotencyConflictError
    clientQuery
      .mockResolvedValueOnce({ rows: [event] })
      .mockResolvedValueOnce({ rowCount: 0, rows: [] })
      .mockResolvedValueOnce({
        rows: [{ event_id: EVENT_ID, payload_hash: 'other-hash', status: 'PROCESSED' }],
      });
    await expect(repo.applyResult(makeSubmission(), 'hash-1', {})).rejects.toThrow(
      AiResultIdempotencyConflictError,
    );
  });

  it('marks receipt IGNORED and returns STALE for terminal event, stale revision, and unavailable known face', async () => {
    const { db, clientQuery } = makeDb();
    const repo = new AiResultsRepository(db);

    // Terminal event (RESOLVED)
    clientQuery
      .mockResolvedValueOnce({ rows: [baseEventRow({ status: 'RESOLVED' })] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(repo.applyResult(makeSubmission(), 'h', {})).resolves.toMatchObject({
      disposition: 'STALE',
    });
    expect(clientQuery.mock.calls[2]?.[1]).toEqual([RESULT_ID, 'EVENT_TERMINAL']);

    // Stale revision
    clientQuery
      .mockResolvedValueOnce({ rows: [baseEventRow()] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [] })
      .mockResolvedValueOnce({ rows: [{ revision: 2 }] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(repo.applyResult(makeSubmission({ revision: 2 }), 'h', {})).resolves.toMatchObject(
      {
        disposition: 'STALE',
      },
    );
    expect(clientQuery.mock.calls[6]?.[1]).toEqual([RESULT_ID, 'STALE_REVISION']);

    // Known face not available (null camera_id)
    clientQuery
      .mockResolvedValueOnce({ rows: [baseEventRow({ camera_id: null })] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(
      repo.applyResult(
        makeSubmission({ personStatus: 'KNOWN', matchedKnownFaceId: KNOWN_FACE_ID }),
        'h',
        {},
      ),
    ).resolves.toMatchObject({ disposition: 'STALE' });
    expect(clientQuery.mock.calls[10]?.[1]).toEqual([RESULT_ID, 'KNOWN_FACE_NOT_AVAILABLE']);

    // Known face not owned/active
    clientQuery
      .mockResolvedValueOnce({ rows: [baseEventRow()] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ exists: false }] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(
      repo.applyResult(
        makeSubmission({ personStatus: 'KNOWN', matchedKnownFaceId: KNOWN_FACE_ID }),
        'h',
        {},
      ),
    ).resolves.toMatchObject({ disposition: 'STALE' });
    expect(clientQuery.mock.calls[15]?.[1]).toEqual([RESULT_ID, 'KNOWN_FACE_NOT_AVAILABLE']);
  });

  it('validates M4_ZONE scope, loitering evidence, and standard zone availability', async () => {
    const { db, clientQuery } = makeDb();
    const repo = new AiResultsRepository(db);

    const zoneSub = (metadata: Record<string, unknown>) =>
      makeSubmission({
        module: 'M4_ZONE',
        observationId: 'zone-1',
        personStatus: null,
        results: [
          {
            resultId: RESULT_ID,
            observationId: 'zone-1',
            revision: 1,
            module: 'M4_ZONE',
            label: 'RESTRICTED_ZONE',
            confidence: 0.9,
            modelVersion: 'frigate-zone',
            processedAt: '2026-12-01T10:00:00.000Z',
            status: 'SUCCESS',
            error: null,
            boundingBox: null,
            metadata,
          },
        ],
      });

    // Scope mismatch
    clientQuery
      .mockResolvedValueOnce({ rows: [baseEventRow()] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(
      repo.applyResult(
        zoneSub({ zoneId: ZONE_ID, cameraId: 'other', trackId: 'track-1' }),
        'h',
        {},
      ),
    ).resolves.toMatchObject({ disposition: 'STALE' });
    expect(clientQuery.mock.calls[3]?.[1]).toEqual([RESULT_ID, 'ZONE_SCOPE_MISMATCH']);

    // Frigate loitering stale
    clientQuery
      .mockResolvedValueOnce({ rows: [baseEventRow()] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ exists: false }] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(
      repo.applyResult(
        zoneSub({
          zoneId: ZONE_ID,
          cameraId: CAMERA_ID,
          trackId: 'track-1',
          dwellEvidence: 'FRIGATE_CURRENT_ZONE_LOITERING',
          zoneConfigVersion: 1,
          minDwellSeconds: 2,
          observedAt: '2026-12-01T10:00:00.000Z',
        }),
        'h',
        {},
      ),
    ).resolves.toMatchObject({ disposition: 'STALE' });
    expect(clientQuery.mock.calls[8]?.[1]).toEqual([RESULT_ID, 'ZONE_EVIDENCE_STALE']);

    // Standard zone unavailable
    clientQuery
      .mockResolvedValueOnce({ rows: [baseEventRow()] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ exists: false }] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(
      repo.applyResult(
        zoneSub({ zoneId: ZONE_ID, cameraId: CAMERA_ID, trackId: 'track-1' }),
        'h',
        {},
      ),
    ).resolves.toMatchObject({ disposition: 'STALE' });
    expect(clientQuery.mock.calls[13]?.[1]).toEqual([RESULT_ID, 'ZONE_NOT_AVAILABLE']);
  });

  it('applies ACCEPTED result, updates status history, writes wellness.identity outbox, and transitions AI_FAILED <-> DETECTED', async () => {
    const { db, clientQuery } = makeDb();
    const repo = new AiResultsRepository(db);

    // 1. KNOWN M1_FACE with sourceSessionId from AI_FAILED -> transitions to DETECTED and writes wellness.identity
    clientQuery
      .mockResolvedValueOnce({
        rows: [
          baseEventRow({
            status: 'AI_FAILED',
            confidence: '0.500',
            ai_processed_at: new Date('2026-12-01T09:59:00.000Z'),
            ai_results: [
              null,
              { resultId: 'bad' },
              {
                resultId: 'prev-1',
                observationId: 'other-obs',
                revision: 1,
                module: 'M2A_FALL',
                modelVersion: 'pose-1',
                processedAt: '2026-12-01T09:59:00.000Z',
                status: 'ERROR',
              },
            ],
          }),
        ],
      })
      .mockResolvedValueOnce({ rowCount: 1, rows: [] }) // insertReceipt
      .mockResolvedValueOnce({ rows: [] }) // revision check
      .mockResolvedValueOnce({ rows: [{ exists: true }] }) // knownFaceBelongsToEventOwner
      .mockResolvedValueOnce({ rows: [{ event_type: 'UNKNOWN_PERSON', priority: 'P2' }] }) // listRulePriorities
      .mockResolvedValueOnce({ rows: [{ aggregate_version: '2' }] }) // updateEvent
      .mockResolvedValue({ rows: [] });

    const knownSub = makeSubmission({
      personStatus: 'KNOWN',
      matchedKnownFaceId: KNOWN_FACE_ID,
      results: [
        {
          resultId: RESULT_ID,
          observationId: 'track:track-1:face',
          revision: 1,
          module: 'M1_FACE',
          label: 'KNOWN',
          confidence: 0.94,
          modelVersion: 'face-v1',
          processedAt: '2026-12-01T10:00:00.000Z',
          status: 'SUCCESS',
          error: null,
          boundingBox: null,
          metadata: {
            similarity: 0.94,
            confidencePolicyVersion: 'similarity-v1',
            sourceSessionId: 'cam:1',
          },
        },
      ],
    });

    await expect(repo.applyResult(knownSub, 'h1', {})).resolves.toEqual({
      resultId: RESULT_ID,
      disposition: 'ACCEPTED',
      aggregateVersion: 2,
      eventId: EVENT_ID,
      correlationId: 'corr-1',
    });
    expect(clientQuery.mock.calls.some(([sql]) => String(sql).includes('wellness.identity'))).toBe(
      true,
    );
    expect(
      clientQuery.mock.calls.some(([sql]) => String(sql).includes('event_status_history')),
    ).toBe(true);

    // 2. M1_FACE error on DETECTED with no candidates -> transitions to AI_FAILED
    clientQuery.mockReset();
    clientQuery
      .mockResolvedValueOnce({ rows: [baseEventRow({ status: 'DETECTED', ai_results: 'bad' })] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [] })
      .mockResolvedValueOnce({ rows: [] }) // revision check
      .mockResolvedValueOnce({ rows: [] }) // rules
      .mockResolvedValueOnce({ rows: [] }) // updateEvent (fallback aggregate_version)
      .mockResolvedValue({ rows: [] });

    await expect(
      repo.applyResult(
        makeSubmission({
          personStatus: null,
          results: [
            {
              resultId: RESULT_ID,
              observationId: 'track:track-1:face',
              revision: 1,
              module: 'M1_FACE',
              label: null,
              confidence: null,
              modelVersion: 'face-v1',
              processedAt: '2026-12-01T10:00:00.000Z',
              status: 'ERROR',
              error: { code: 'TIMEOUT', message: 'timeout' },
              boundingBox: null,
              metadata: {},
            },
          ],
          error: { code: 'TIMEOUT', message: 'timeout' },
        }),
        'h2',
        {},
      ),
    ).resolves.toMatchObject({ disposition: 'ACCEPTED', aggregateVersion: 2 });
    const updateParams = clientQuery.mock.calls[4]?.[1] as unknown[];
    expect(updateParams[2]).toBe('AI_FAILED');
  });

  it('covers outbox helpers: claimOutboxMessage, findEscalationSnapshot, markOutboxProcessed, releaseOutboxMessage', async () => {
    const { db, dbQuery, clientQuery } = makeDb();
    const repo = new AiResultsRepository(db);

    const outboxRow = {
      id: 'out-1',
      event_id: EVENT_ID,
      aggregate_version: '2',
      message_type: 'evaluate-escalation',
      payload: {},
    };
    clientQuery.mockResolvedValueOnce({ rows: [outboxRow] }).mockResolvedValueOnce({ rows: [] });
    await expect(repo.claimOutboxMessage(30)).resolves.toEqual(outboxRow);
    await expect(repo.claimOutboxMessage(30)).resolves.toBeNull();

    dbQuery
      .mockResolvedValueOnce({ rows: [{ event_type: 'UNKNOWN_PERSON' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });

    await expect(repo.findEscalationSnapshot(EVENT_ID)).resolves.toEqual({
      event_type: 'UNKNOWN_PERSON',
    });
    await expect(repo.findEscalationSnapshot(EVENT_ID)).resolves.toBeNull();
    await repo.markOutboxProcessed('out-1');
    const longError = 'x'.repeat(700);
    await repo.releaseOutboxMessage('out-1', 15, longError);
    expect(dbQuery.mock.calls[3]?.[1]?.[2]).toHaveLength(500);
  });
});
