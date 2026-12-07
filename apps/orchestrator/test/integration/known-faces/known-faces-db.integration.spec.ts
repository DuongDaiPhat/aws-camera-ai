import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { DatabaseService } from '../../../src/database/database.service';
import { EventsRepository } from '../../../src/events/events.repository';
import { FaceCollectionSyncService } from '../../../src/known-faces/face-collection-sync.service';
import type {
  CollectionRequest,
  EmbeddingResult,
  IFaceInference,
} from '../../../src/known-faces/face-inference.interface';
import { KnownFacesRepository } from '../../../src/known-faces/known-faces.repository';
import { KnownFacesService } from '../../../src/known-faces/known-faces.service';
import type { IRekognitionFaceEnrollment } from '../../../src/known-faces/rekognition-face-enrollment.service';

const POSTGRES_PORT = 5432;
const CONTAINER_STARTUP_TIMEOUT_MS = 120_000;

interface HouseholdFixtures {
  ownerA: string;
  caregiverA: string;
  viewerA: string;
  inactiveViewerA: string;
  ownerB: string;
  viewerB: string;
}

async function runMigrations(pool: Pool): Promise<void> {
  const migrationsDirectory = resolve(__dirname, '../../../../../db/migrations');
  const migrationFiles = (await readdir(migrationsDirectory))
    .filter((fileName) => fileName.endsWith('.sql'))
    .sort();
  for (const migrationFile of migrationFiles) {
    await pool.query(await readFile(resolve(migrationsDirectory, migrationFile), 'utf8'));
  }
}

async function seedHouseholds(pool: Pool): Promise<HouseholdFixtures> {
  const ownerA = randomUUID();
  const caregiverA = randomUUID();
  const viewerA = randomUUID();
  const inactiveViewerA = randomUUID();
  const ownerB = randomUUID();
  const viewerB = randomUUID();

  await pool.query(
    `INSERT INTO users (id, email, password_hash, full_name, role, is_active, household_owner_id)
     VALUES
       ($1, 'kf-owner-a@example.test', 'hash', 'Owner A', 'CAREGIVER', TRUE, NULL),
       ($2, 'kf-owner-b@example.test', 'hash', 'Owner B', 'CAREGIVER', TRUE, NULL);`,
    [ownerA, ownerB],
  );

  await pool.query(
    `INSERT INTO users (id, email, password_hash, full_name, role, is_active, household_owner_id)
     VALUES
       ($1, 'kf-caregiver-a@example.test', 'hash', 'Caregiver A', 'CAREGIVER', TRUE, $5),
       ($2, 'kf-viewer-a@example.test', 'hash', 'Viewer A', 'VIEWER', TRUE, $5),
       ($3, 'kf-viewer-inactive-a@example.test', 'hash', 'Inactive Viewer A', 'VIEWER', FALSE, $5),
       ($4, 'kf-viewer-b@example.test', 'hash', 'Viewer B', 'VIEWER', TRUE, $6);`,
    [caregiverA, viewerA, inactiveViewerA, viewerB, ownerA, ownerB],
  );

  return { ownerA, caregiverA, viewerA, inactiveViewerA, ownerB, viewerB };
}

function makePackedEmbedding(dimension = 128, seed = 1): Buffer {
  const values = Array.from({ length: dimension }, (_, index) =>
    index === 0 ? seed : (index % 5) * 0.1,
  );
  const norm = Math.hypot(...values);
  const buf = Buffer.alloc(dimension * 4);
  values.forEach((value, index) => buf.writeFloatLE(value / norm, index * 4));
  return buf;
}

function makeEmbedResult(values: number[]): EmbeddingResult {
  const norm = Math.hypot(...values);
  const buf = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => buf.writeFloatLE(value / norm, index * 4));
  return {
    embeddingBase64: buf.toString('base64'),
    embeddingDim: values.length,
    modelVersion: 'sface-2021dec',
    provider: 'local',
    selectedFaceIndex: 0,
    faces: [{ x: 0.1, y: 0.1, width: 0.5, height: 0.5 }],
    error: null,
  };
}

function makeJpegUpload(): { buffer: Buffer; size: number } {
  const buffer = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  return { buffer, size: buffer.length };
}

describe('KnownFaces PostgreSQL integration (CRUD, collection version sync & RBAC)', () => {
  let container: StartedTestContainer;
  let pool: Pool;
  let db: DatabaseService;
  let repository: KnownFacesRepository;
  let eventsRepository: EventsRepository;
  let fixtures: HouseholdFixtures;

  jest.setTimeout(CONTAINER_STARTUP_TIMEOUT_MS);

  beforeAll(async () => {
    container = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'camerai_known_faces_test',
        POSTGRES_USER: 'camerai_test',
        POSTGRES_PASSWORD: 'camerai_test_password',
      })
      .withExposedPorts(POSTGRES_PORT)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .withStartupTimeout(CONTAINER_STARTUP_TIMEOUT_MS)
      .start();

    pool = new Pool({
      host: container.getHost(),
      port: container.getMappedPort(POSTGRES_PORT),
      database: 'camerai_known_faces_test',
      user: 'camerai_test',
      password: 'camerai_test_password',
      max: 5,
    });
    await runMigrations(pool);
    db = new DatabaseService(pool);
    repository = new KnownFacesRepository(db);
    eventsRepository = new EventsRepository(pool);
  });

  beforeEach(async () => {
    await pool.query(
      `DELETE FROM audit_logs;
       DELETE FROM cloud_face_mappings;
       DELETE FROM cloud_face_collections;
       DELETE FROM face_collection_sync;
       DELETE FROM known_faces;
       DELETE FROM users WHERE household_owner_id IS NOT NULL;
       DELETE FROM users;`,
    );
    fixtures = await seedHouseholds(pool);
  });

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  });

  it('KF-INT-01: LOCAL CRUD increments face_collection_sync.version, syncs synced_version, and updates EventsRepository', async () => {
    const syncedSnapshots: CollectionRequest[] = [];
    const inference: IFaceInference = {
      embed: jest.fn(),
      sync: jest.fn(async (snapshot) => {
        syncedSnapshots.push(snapshot);
      }),
    };
    const syncService = new FaceCollectionSyncService(
      repository,
      inference,
      new ConfigService({ FACE_PROVIDER: 'local' }),
    );

    expect(await eventsRepository.getSyncedFaceCollectionVersion(fixtures.ownerA)).toBe(1);
    expect(await repository.isReady(fixtures.ownerA)).toBe(true);

    const embedding = makePackedEmbedding(128, 2);
    const knownFaceId = await repository.create(
      fixtures.ownerA,
      { personName: 'Mẹ Lan', relationship: 'Mẹ', linkedUserId: fixtures.viewerA },
      embedding,
      128,
      'sface-v1',
      2,
    );

    expect(await repository.isReady(fixtures.ownerA)).toBe(false);
    let listed = await repository.list(fixtures.ownerA);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id: knownFaceId,
      personName: 'Mẹ Lan',
      relationship: 'Mẹ',
      linkedUserId: fixtures.viewerA,
      provider: 'LOCAL',
      modelVersion: 'sface-v1',
      sourceImageCount: 2,
      isActive: true,
      recognitionStatus: 'SYNC_PENDING',
    });

    const syncAfterCreate = await pool.query<{
      version: number;
      synced_version: number;
      last_synced_at: Date | null;
    }>(
      'SELECT version, synced_version, last_synced_at FROM face_collection_sync WHERE owner_user_id = $1 AND model_version = $2',
      [fixtures.ownerA, 'sface-v1'],
    );
    expect(syncAfterCreate.rows[0]).toMatchObject({
      version: 1,
      synced_version: 0,
      last_synced_at: null,
    });

    expect(await syncService.sync(fixtures.ownerA)).toBe(true);
    expect(syncedSnapshots).toHaveLength(1);
    expect(syncedSnapshots[0]).toMatchObject({
      ownerScopeId: fixtures.ownerA,
      modelVersion: 'sface-v1',
      embeddingDim: 128,
      version: 1,
    });
    expect(syncedSnapshots[0]?.faces).toEqual([
      {
        knownFaceId,
        personName: 'Mẹ Lan',
        embeddingBase64: embedding.toString('base64'),
      },
    ]);

    expect(await repository.isReady(fixtures.ownerA)).toBe(true);
    expect(await eventsRepository.getSyncedFaceCollectionVersion(fixtures.ownerA)).toBe(1);
    listed = await repository.list(fixtures.ownerA);
    expect(listed[0]?.recognitionStatus).toBe('READY');

    // Update triggers version=2 -> SYNC_PENDING while synced_version stays 1 until next sync
    await repository.update(
      fixtures.ownerA,
      knownFaceId,
      { personName: 'Mẹ Lan (Cập nhật)', relationship: 'Mẹ ruột' },
      fixtures.caregiverA,
    );

    expect(await repository.isReady(fixtures.ownerA)).toBe(false);
    expect(await eventsRepository.getSyncedFaceCollectionVersion(fixtures.ownerA)).toBe(1);
    listed = await repository.list(fixtures.ownerA);
    expect(listed[0]).toMatchObject({
      personName: 'Mẹ Lan (Cập nhật)',
      relationship: 'Mẹ ruột',
      recognitionStatus: 'SYNC_PENDING',
    });

    expect(await syncService.sync(fixtures.ownerA)).toBe(true);
    expect(await eventsRepository.getSyncedFaceCollectionVersion(fixtures.ownerA)).toBe(2);
    expect((await repository.list(fixtures.ownerA))[0]?.recognitionStatus).toBe('READY');

    // Remove hard-deletes known_faces row, logs KNOWN_FACE_DELETED, and increments version=3
    await repository.remove(fixtures.ownerA, knownFaceId, '127.0.0.1', 'jest-kf-int');
    expect(await repository.list(fixtures.ownerA)).toHaveLength(0);
    expect(await repository.isReady(fixtures.ownerA)).toBe(false);

    expect(await syncService.sync(fixtures.ownerA)).toBe(true);
    expect(syncedSnapshots.at(-1)).toMatchObject({
      ownerScopeId: fixtures.ownerA,
      version: 3,
      faces: [],
    });
    expect(await eventsRepository.getSyncedFaceCollectionVersion(fixtures.ownerA)).toBe(3);

    const audits = await pool.query<{ action: string; actor_user_id: string }>(
      'SELECT action, actor_user_id FROM audit_logs WHERE entity_id = $1 ORDER BY id ASC',
      [knownFaceId],
    );
    expect(audits.rows).toEqual([
      { action: 'KNOWN_FACE_UPDATED', actor_user_id: fixtures.caregiverA },
      { action: 'KNOWN_FACE_DELETED', actor_user_id: fixtures.ownerA },
    ]);
  });

  it('KF-INT-02: snapshots() isolates owners and excludes inactive and REKOGNITION rows', async () => {
    const activeId = await repository.create(
      fixtures.ownerA,
      { personName: 'Active Local A' },
      makePackedEmbedding(128, 1),
      128,
      'sface-v1',
      1,
    );
    const inactiveId = await repository.create(
      fixtures.ownerA,
      { personName: 'Inactive Local A' },
      makePackedEmbedding(128, 2),
      128,
      'sface-v1',
      1,
    );
    await pool.query('UPDATE known_faces SET is_active = FALSE WHERE id = $1', [inactiveId]);

    await repository.createRekognition(
      fixtures.ownerA,
      { personName: 'Rekognition A' },
      {
        collectionId: `argusai-staging-owner-${fixtures.ownerA}`,
        faceIds: ['rek-a-1'],
        modelVersion: 'rekognition-7.0',
        sourceImageCount: 1,
      },
    );

    const ownerBId = await repository.create(
      fixtures.ownerB,
      { personName: 'Active Local B' },
      makePackedEmbedding(128, 3),
      128,
      'sface-v1',
      1,
    );

    const ownerASnapshots = await repository.snapshots(fixtures.ownerA);
    expect(ownerASnapshots).toHaveLength(1);
    expect(ownerASnapshots[0]?.ownerScopeId).toBe(fixtures.ownerA);
    expect(ownerASnapshots[0]?.faces.map((face) => face.knownFaceId)).toEqual([activeId]);

    const allSnapshots = await repository.snapshots();
    expect(allSnapshots).toHaveLength(2);
    const byOwner = new Map(allSnapshots.map((snapshot) => [snapshot.ownerScopeId, snapshot]));
    expect(byOwner.get(fixtures.ownerA)?.faces.map((f) => f.knownFaceId)).toEqual([activeId]);
    expect(byOwner.get(fixtures.ownerB)?.faces.map((f) => f.knownFaceId)).toEqual([ownerBId]);
  });

  it('KF-INT-03: enforces PostgreSQL uniqueness, household VIEWER linking, and householdOwner resolution', async () => {
    expect(await repository.householdOwner(fixtures.caregiverA)).toBe(fixtures.ownerA);
    await expect(repository.householdOwner(randomUUID())).rejects.toMatchObject({ status: 401 });

    await repository.create(
      fixtures.ownerA,
      { personName: 'Trùng Tên' },
      makePackedEmbedding(128, 1),
      128,
      'sface-v1',
      1,
    );

    // Same personName in same owner -> 409 KNOWN_FACE_NAME_EXISTS
    await expect(
      repository.create(
        fixtures.ownerA,
        { personName: 'Trùng Tên' },
        makePackedEmbedding(128, 2),
        128,
        'sface-v1',
        1,
      ),
    ).rejects.toMatchObject({ status: 409 });

    // Same personName in Owner B -> allowed
    await expect(
      repository.create(
        fixtures.ownerB,
        { personName: 'Trùng Tên' },
        makePackedEmbedding(128, 3),
        128,
        'sface-v1',
        1,
      ),
    ).resolves.toBeTruthy();

    // Cross-household, inactive, or non-VIEWER linkedUserId -> 403 FORBIDDEN
    for (const badLinkedUserId of [
      fixtures.viewerB,
      fixtures.inactiveViewerA,
      fixtures.caregiverA,
    ]) {
      await expect(
        repository.precheckCreate(fixtures.ownerA, {
          personName: 'Hợp lệ',
          linkedUserId: badLinkedUserId,
        }),
      ).rejects.toMatchObject({ status: 403 });

      await expect(
        repository.create(
          fixtures.ownerA,
          { personName: `Bad-${badLinkedUserId}`, linkedUserId: badLinkedUserId },
          makePackedEmbedding(128, 4),
          128,
          'sface-v1',
          1,
        ),
      ).rejects.toMatchObject({ status: 403 });
    }

    // DB check constraint source_image_count BETWEEN 1 AND 5
    await expect(
      repository.create(
        fixtures.ownerA,
        { personName: 'Too Many Photos' },
        makePackedEmbedding(128, 5),
        128,
        'sface-v1',
        6,
      ),
    ).rejects.toThrow();
  });

  it('KF-INT-04: REKOGNITION replaceRekognitionFaces, findRekognitionTarget, and deactivateRekognition update mappings & version', async () => {
    const collectionId = `argusai-staging-owner-${fixtures.ownerA}`;
    const id = await repository.createRekognition(
      fixtures.ownerA,
      { personName: 'Ông Nội', relationship: 'Ông' },
      {
        collectionId,
        faceIds: ['rek-old-1', 'rek-old-2'],
        modelVersion: 'rekognition-7.0',
        sourceImageCount: 2,
      },
    );

    expect(await repository.findRekognitionTarget(fixtures.ownerB, id)).toBeNull();
    const initialTarget = await repository.findRekognitionTarget(fixtures.ownerA, id);
    expect(initialTarget).toEqual({
      id,
      provider: 'REKOGNITION',
      collectionId,
      faceIds: ['rek-old-1', 'rek-old-2'],
    });

    const replaced = await repository.replaceRekognitionFaces(fixtures.ownerA, id, {
      collectionId,
      faceIds: ['rek-old-2', 'rek-new-3'],
      modelVersion: 'rekognition-7.0',
      sourceImageCount: 2,
      actorId: fixtures.caregiverA,
    });
    expect(replaced).toEqual({
      previousCollectionId: collectionId,
      previousFaceIds: ['rek-old-1'],
    });

    const mappingsAfterReplace = await pool.query<{ face_id: string }>(
      'SELECT face_id FROM cloud_face_mappings WHERE owner_user_id = $1 AND known_face_id = $2 ORDER BY face_id',
      [fixtures.ownerA, id],
    );
    expect(mappingsAfterReplace.rows.map((row) => row.face_id)).toEqual(['rek-new-3', 'rek-old-2']);

    const versionAfterReplace = await pool.query<{ version: number }>(
      'SELECT version FROM cloud_face_collections WHERE owner_user_id = $1',
      [fixtures.ownerA],
    );
    expect(versionAfterReplace.rows[0]?.version).toBe(2);

    await repository.deactivateRekognition(fixtures.ownerA, id, collectionId, fixtures.caregiverA);

    const mappingsAfterDeactivate = await pool.query(
      'SELECT 1 FROM cloud_face_mappings WHERE owner_user_id = $1 AND known_face_id = $2',
      [fixtures.ownerA, id],
    );
    expect(mappingsAfterDeactivate.rows).toHaveLength(0);

    const versionAfterDeactivate = await pool.query<{ version: number }>(
      'SELECT version FROM cloud_face_collections WHERE owner_user_id = $1',
      [fixtures.ownerA],
    );
    expect(versionAfterDeactivate.rows[0]?.version).toBe(3);

    const listed = await repository.list(fixtures.ownerA);
    expect(listed[0]).toMatchObject({
      id,
      isActive: false,
      recognitionStatus: 'SYNC_PENDING',
    });

    const audits = await pool.query<{ action: string; actor_user_id: string }>(
      'SELECT action, actor_user_id FROM audit_logs WHERE entity_id = $1 ORDER BY id ASC',
      [id],
    );
    expect(audits.rows).toEqual([
      { action: 'KNOWN_FACE_UPDATED', actor_user_id: fixtures.caregiverA },
      { action: 'KNOWN_FACE_DEACTIVATED', actor_user_id: fixtures.caregiverA },
    ]);
  });

  it('KF-INT-05: KnownFacesService zeroes buffers, preserves SYNC_PENDING on sync failure, and compensates Rekognition on DB conflict', async () => {
    const inference: IFaceInference = {
      embed: jest.fn(async () => makeEmbedResult([1, 0, 0, 0])),
      sync: jest
        .fn()
        .mockRejectedValueOnce(new Error('AI service down'))
        .mockResolvedValue(undefined),
    };
    const localConfig = new ConfigService({
      FACE_PROVIDER: 'local',
      FACE_REGISTRATION_SIMILARITY: '0.6',
    });
    const syncService = new FaceCollectionSyncService(repository, inference, localConfig);
    const localService = new KnownFacesService(repository, inference, syncService, localConfig);

    const upload1 = makeJpegUpload();
    const createdPending = await localService.create(
      fixtures.caregiverA,
      { personName: 'Chú Hùng', relationship: 'Chú' },
      [upload1],
    );
    expect(upload1.buffer.every((byte) => byte === 0)).toBe(true);
    expect(createdPending).toMatchObject({
      personName: 'Chú Hùng',
      provider: 'LOCAL',
      recognitionStatus: 'SYNC_PENDING',
    });
    expect(await repository.isReady(fixtures.ownerA)).toBe(false);

    // Retry sync recovers to READY
    expect(await syncService.sync(fixtures.ownerA)).toBe(true);
    expect((await repository.list(fixtures.ownerA))[0]?.recognitionStatus).toBe('READY');

    // Rekognition compensating deleteFaces when DB insert fails with 23505 (race after precheck)
    const collectionId = `argusai-staging-owner-${fixtures.ownerA}`;
    const deleteFaces = jest.fn(async (_cid: string, faceIds: string[]) => faceIds);
    const rekognitionStub: IRekognitionFaceEnrollment = {
      collectionPrefix: 'argusai-staging-owner-',
      collectionIdForOwner: () => collectionId,
      ensureCollection: async () => collectionId,
      validateSingleFaces: jest.fn(async () => undefined),
      indexFaces: jest.fn(async () => {
        // Simulate concurrent insert of same personName between precheckCreate and createRekognition
        await repository.createRekognition(
          fixtures.ownerA,
          { personName: 'Tên Đua Ghi' },
          {
            collectionId,
            faceIds: ['rek-winner-1'],
            modelVersion: 'rekognition-7.0',
            sourceImageCount: 1,
          },
        );
        return {
          collectionId,
          faceIds: ['rek-orphan-1'],
          modelVersion: 'rekognition-7.0',
        };
      }),
      deleteFaces,
    };
    const rekConfig = new ConfigService({
      FACE_PROVIDER: 'rekognition',
      AWS_REGION: 'ap-southeast-1',
      REKOGNITION_COLLECTION_PREFIX: 'argusai-staging-owner-',
    });
    const rekService = new KnownFacesService(
      repository,
      inference,
      new FaceCollectionSyncService(repository, inference, rekConfig),
      rekConfig,
      rekognitionStub,
    );

    const upload2 = makeJpegUpload();
    await expect(
      rekService.create(fixtures.ownerA, { personName: 'Tên Đua Ghi' }, [upload2]),
    ).rejects.toMatchObject({ status: 409 });
    expect(upload2.buffer.every((byte) => byte === 0)).toBe(true);
    expect(deleteFaces).toHaveBeenCalledWith(collectionId, ['rek-orphan-1']);

    const mappings = await pool.query<{ face_id: string }>(
      'SELECT face_id FROM cloud_face_mappings WHERE owner_user_id = $1',
      [fixtures.ownerA],
    );
    expect(mappings.rows.map((row) => row.face_id)).toEqual(['rek-winner-1']);
  });

  it('KF-INT-06: preserves caregiver actor_user_id on remove() and upserts cloud_face_collections on update()', async () => {
    const inference: IFaceInference = {
      embed: jest.fn(),
      sync: jest.fn().mockResolvedValue(undefined),
    };
    const localConfig = new ConfigService({ FACE_PROVIDER: 'local' });
    const localService = new KnownFacesService(
      repository,
      inference,
      new FaceCollectionSyncService(repository, inference, localConfig),
      localConfig,
    );

    const localFaceId = await repository.create(
      fixtures.ownerA,
      { personName: 'Cô Tư' },
      makePackedEmbedding(128, 7),
      128,
      'sface-v1',
      1,
    );
    const localRowBefore = await pool.query<{ owner_user_id: string }>(
      'SELECT owner_user_id FROM known_faces WHERE id = $1',
      [localFaceId],
    );
    expect(localRowBefore.rows[0]?.owner_user_id).toBe(fixtures.ownerA);

    await expect(
      localService.remove(fixtures.caregiverA, localFaceId, '127.0.0.1', 'kf-int-06'),
    ).resolves.toBe(true);
    expect(await repository.list(fixtures.ownerA)).toHaveLength(0);

    const localAudit = await pool.query<{ action: string; actor_user_id: string }>(
      'SELECT action, actor_user_id FROM audit_logs WHERE entity_id = $1',
      [localFaceId],
    );
    expect(localAudit.rows).toEqual([
      { action: 'KNOWN_FACE_DELETED', actor_user_id: fixtures.caregiverA },
    ]);

    // REKOGNITION: known_faces row without cloud_face_collections row -> update() upserts version=1, second update() -> 2
    const collectionId = `argusai-staging-owner-${fixtures.ownerA}`;
    const insertedRek = await pool.query<{ id: string; owner_user_id: string }>(
      `INSERT INTO known_faces
       (owner_user_id, person_name, provider, rekognition_face_id, rekognition_collection_id, model_version, source_image_count)
       VALUES ($1, 'Bác Năm', 'REKOGNITION', 'rek-direct-1', $2, 'rekognition-7.0', 1)
       RETURNING id, owner_user_id`,
      [fixtures.ownerA, collectionId],
    );
    const rekFaceId = insertedRek.rows[0]!.id;
    expect(insertedRek.rows[0]?.owner_user_id).toBe(fixtures.ownerA);

    await repository.update(
      fixtures.ownerA,
      rekFaceId,
      { personName: 'Bác Năm (Đã sửa)' },
      fixtures.caregiverA,
    );
    const colAfterFirstUpdate = await pool.query<{ collection_id: string; version: number }>(
      'SELECT collection_id, version FROM cloud_face_collections WHERE owner_user_id = $1',
      [fixtures.ownerA],
    );
    expect(colAfterFirstUpdate.rows).toEqual([{ collection_id: collectionId, version: 1 }]);

    await repository.update(
      fixtures.ownerA,
      rekFaceId,
      { personName: 'Bác Năm (Sửa lần 2)' },
      fixtures.caregiverA,
    );
    const colAfterSecondUpdate = await pool.query<{ version: number }>(
      'SELECT version FROM cloud_face_collections WHERE owner_user_id = $1',
      [fixtures.ownerA],
    );
    expect(colAfterSecondUpdate.rows[0]?.version).toBe(2);

    // REKOGNITION remove() via caregiver preserves actor_user_id = caregiverA while scoping ownerA
    const rekognitionStub: IRekognitionFaceEnrollment = {
      collectionPrefix: 'argusai-staging-owner-',
      collectionIdForOwner: () => collectionId,
      ensureCollection: async () => collectionId,
      validateSingleFaces: jest.fn(async () => undefined),
      indexFaces: jest.fn(),
      deleteFaces: jest.fn(async (_cid: string, faceIds: string[]) => faceIds),
    };
    const rekConfig = new ConfigService({
      FACE_PROVIDER: 'rekognition',
      AWS_REGION: 'ap-southeast-1',
      REKOGNITION_COLLECTION_PREFIX: 'argusai-staging-owner-',
    });
    const rekService = new KnownFacesService(
      repository,
      inference,
      new FaceCollectionSyncService(repository, inference, rekConfig),
      rekConfig,
      rekognitionStub,
    );
    await expect(
      rekService.remove(fixtures.caregiverA, rekFaceId, '10.0.0.2', 'kf-int-06-rek'),
    ).resolves.toBe(true);

    const rekAudit = await pool.query<{ action: string; actor_user_id: string }>(
      'SELECT action, actor_user_id FROM audit_logs WHERE entity_id = $1 ORDER BY id ASC',
      [rekFaceId],
    );
    expect(rekAudit.rows).toEqual([
      { action: 'KNOWN_FACE_UPDATED', actor_user_id: fixtures.caregiverA },
      { action: 'KNOWN_FACE_UPDATED', actor_user_id: fixtures.caregiverA },
      { action: 'KNOWN_FACE_DELETED', actor_user_id: fixtures.caregiverA },
    ]);
    const colAfterDelete = await pool.query<{ version: number }>(
      'SELECT version FROM cloud_face_collections WHERE owner_user_id = $1',
      [fixtures.ownerA],
    );
    expect(colAfterDelete.rows[0]?.version).toBe(3);
  });
});
