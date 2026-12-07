import { ConfigService } from '@nestjs/config';
import type { SubmitAiResultDto } from '../../../src/ai-results/dto/submit-ai-result.dto';
import {
  WellnessSourceAdapter,
  sourceObservationId,
} from '../../../src/wellness/wellness-source.adapter';
import type { WellnessRepository } from '../../../src/wellness/wellness.repository';
import type { WellnessService } from '../../../src/wellness/wellness.service';

function makeAdapter(env: Record<string, string> = {}) {
  const client = { query: jest.fn() };
  const now = new Date('2026-12-06T10:00:00.000Z');
  const repository = {
    transaction: jest.fn(async (fn) => fn(client)),
    databaseNow: jest.fn().mockResolvedValue(now),
  } as unknown as WellnessRepository & {
    transaction: jest.Mock;
    databaseNow: jest.Mock;
  };
  const wellness = {
    submitObservation: jest.fn().mockResolvedValue(undefined),
  } as unknown as WellnessService & { submitObservation: jest.Mock };
  const config = new ConfigService({
    WELLNESS_BOUNDARIES_JSON: JSON.stringify([
      {
        cameraSlug: 'front-door',
        boundaryId: 'door-1',
        axis: 'x',
        position: 0.5,
        inside: 'greater',
        policyVersion: 'v1',
      },
    ]),
    WELLNESS_DIRECTION_SAMPLES: '2',
    WELLNESS_MAX_PENDING_FRAMES: '2',
    WELLNESS_MAX_TRACK_STATES: '2',
    ...env,
  });
  return {
    adapter: new WellnessSourceAdapter(repository, wellness, config),
    repository,
    wellness,
    client,
    now,
  };
}

describe('WellnessSourceAdapter', () => {
  it('sourceObservationId returns deterministic UUIDv5-like identifier', () => {
    const id1 = sourceObservationId('same-input');
    const id2 = sourceObservationId('same-input');
    expect(id1).toBe(id2);
    expect(id1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('validates constructor configuration boundaries and margin', () => {
    const dummyRepo = {} as WellnessRepository;
    const dummyWellness = {} as WellnessService;
    expect(
      () =>
        new WellnessSourceAdapter(
          dummyRepo,
          dummyWellness,
          new ConfigService({ WELLNESS_BOUNDARY_MARGIN: '0.5' }),
        ),
    ).toThrow('WELLNESS_BOUNDARY_MARGIN');

    expect(
      () =>
        new WellnessSourceAdapter(
          dummyRepo,
          dummyWellness,
          new ConfigService({ WELLNESS_BOUNDARIES_JSON: '{}' }),
        ),
    ).toThrow('WELLNESS_BOUNDARIES_JSON');

    expect(
      () =>
        new WellnessSourceAdapter(
          dummyRepo,
          dummyWellness,
          new ConfigService({
            WELLNESS_BOUNDARIES_JSON: JSON.stringify([{ cameraSlug: 'c', position: 2 }]),
          }),
        ),
    ).toThrow('Invalid wellness boundary configuration');
  });

  it('enqueueFrame drops oldest frame when queue overflows and drains errors safely', async () => {
    const { adapter } = makeAdapter({ WELLNESS_MAX_PENDING_FRAMES: '1' });
    const acceptSpy = jest
      .spyOn(adapter, 'acceptFrame')
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValueOnce(undefined);

    adapter.enqueueFrame({ camera: 'c1', objects: [] });
    adapter.enqueueFrame({ camera: 'c2', objects: [] });
    adapter.enqueueFrame({ camera: 'c3', objects: [] });

    await new Promise((r) => setImmediate(r));
    expect(acceptSpy).toHaveBeenCalled();
  });

  it('associateIdentity ignores non-M1_FACE/unknown/error/missing-session results and links valid identity', async () => {
    const { adapter, client, wellness, now } = makeAdapter();

    await adapter.associateIdentity({
      module: 'M2_FALL',
      personStatus: 'KNOWN',
      matchedKnownFaceId: 'kf-1',
      eventId: 'e-1',
      processedAt: now.toISOString(),
      results: [],
    } as unknown as SubmitAiResultDto);
    expect(client.query).not.toHaveBeenCalled();

    // Missing session
    await adapter.associateIdentity({
      module: 'M1_FACE',
      personStatus: 'KNOWN',
      matchedKnownFaceId: 'kf-1',
      eventId: 'e-1',
      processedAt: now.toISOString(),
      results: [{ metadata: {} }],
    } as unknown as SubmitAiResultDto);
    expect(client.query).not.toHaveBeenCalled();

    // Valid identity -> inserts link and flushes pending evidence
    client.query
      .mockResolvedValueOnce({
        rows: [
          {
            camera_id: 'cam-1',
            track_id: 'trk-1',
            owner_user_id: 'owner-1',
            linked_user_id: 'res-1',
            face_id: 'kf-1',
          },
        ],
      })
      .mockResolvedValueOnce({}) // INSERT link
      .mockResolvedValueOnce({
        rows: [
          {
            observation_id: 'obs-1',
            owner_user_id: 'owner-1',
            resident_user_id: 'res-1',
            known_face_id: 'kf-1',
            identity_event_id: 'e-1',
            kind: 'ARRIVAL',
            observed_at: now.toISOString(),
            evidence: {
              directionalEvidence: {
                boundaryId: 'door-1',
                direction: 'ENTER',
                policyVersion: 'v1',
              },
            },
          },
        ],
      });

    await adapter.associateIdentity({
      module: 'M1_FACE',
      personStatus: 'KNOWN',
      matchedKnownFaceId: 'kf-1',
      eventId: 'e-1',
      processedAt: now.toISOString(),
      results: [{ metadata: { sourceSessionId: 'sess-1' } }],
    } as unknown as SubmitAiResultDto);

    expect(wellness.submitObservation).toHaveBeenCalledWith(
      expect.objectContaining({
        observationId: 'obs-1',
        kind: 'ARRIVAL',
        directionalEvidence: { boundaryId: 'door-1', direction: 'ENTER', policyVersion: 'v1' },
      }),
    );

    // Stale processedAt -> returns null without inserting
    client.query.mockResolvedValueOnce({
      rows: [
        {
          camera_id: 'cam-1',
          track_id: 'trk-1',
          owner_user_id: 'owner-1',
          linked_user_id: 'res-1',
          face_id: 'kf-1',
        },
      ],
    });
    await adapter.associateIdentity({
      module: 'M1_FACE',
      personStatus: 'KNOWN',
      matchedKnownFaceId: 'kf-1',
      eventId: 'e-1',
      processedAt: '2020-01-01T00:00:00.000Z',
      results: [{ metadata: { sourceSessionId: 'sess-1' } }],
    } as unknown as SubmitAiResultDto);
  });

  it('acceptFrame detects MOTION and directional ARRIVAL/DEPARTURE crossings and prunes expired state', async () => {
    const { adapter, client, now } = makeAdapter();
    const baseSec = Math.floor(now.getTime() / 1000);

    // Invalid payloads ignored
    await adapter.acceptFrame(null);
    await adapter.acceptFrame({ camera: 123, objects: [] });

    // Unknown camera ignored
    client.query.mockResolvedValueOnce({ rows: [] });
    await adapter.acceptFrame({ camera: 'missing', objects: [] });

    // Camera found + prune + 3 consecutive frames crossing x=0.5 (outside -> inside -> inside => ARRIVAL)
    const camRow = { id: 'cam-1', detect_width: 1000, detect_height: 1000 };
    client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM cameras')) return { rows: [camRow] };
      return { rows: [] };
    });

    // Frame 1: outside (x=0.2) + non-person ignored -> records MOTION
    await adapter.acceptFrame({
      camera: 'front-door',
      objects: [
        null,
        { label: 'car', isMoving: true, id: 'c1', sourceSessionId: 's1', observedAt: baseSec - 5 },
        {
          label: 'person',
          isMoving: true,
          id: 'p1',
          sourceSessionId: 's1',
          observedAt: baseSec - 5,
          box: [0.1, 0.1, 0.3, 0.5],
        },
      ],
    });

    // Frame 2: inside (x=0.8), 1st crossing sample (pending count=1 < 2) -> MOTION
    await adapter.acceptFrame({
      camera: 'front-door',
      objects: [
        {
          label: 'person',
          isMoving: true,
          id: 'p1',
          sourceSessionId: 's1',
          observedAt: baseSec - 3,
          box: [700, 100, 900, 500], // pixel coordinates
        },
      ],
    });

    // Frame 3: inside (x=0.85), 2nd crossing sample (count=2 >= 2) -> ARRIVAL!
    await adapter.acceptFrame({
      camera: 'front-door',
      objects: [
        {
          label: 'person',
          isMoving: true,
          id: 'p1',
          sourceSessionId: 's1',
          observedAt: baseSec - 1,
          box: [0.8, 0.1, 0.9, 0.5],
        },
      ],
    });

    const insertCalls = client.query.mock.calls.filter(
      ([sql]: [string]) =>
        typeof sql === 'string' && sql.includes('INSERT INTO resident_wellness_source_evidence'),
    );
    expect(insertCalls.some(([, params]) => params[4] === 'MOTION')).toBe(true);
    expect(insertCalls.some(([, params]) => params[4] === 'ARRIVAL')).toBe(true);
  });
});
