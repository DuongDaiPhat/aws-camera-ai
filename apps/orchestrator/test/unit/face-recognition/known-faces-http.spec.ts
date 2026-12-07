import { EventEmitter } from 'node:events';
import { HttpException, type ArgumentsHost, type ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import type { Response as ExpressResponse } from 'express';
import sharp from 'sharp';
import type { AuthenticatedRequest } from '../../../src/auth/jwt-auth.guard';
import { CreateKnownFaceDto } from '../../../src/known-faces/dto/create-known-face.dto';
import { UpdateKnownFaceDto } from '../../../src/known-faces/dto/update-known-face.dto';
import { AiFaceInferenceService } from '../../../src/known-faces/ai-face-inference.service';
import { aggregate, validateImages } from '../../../src/known-faces/embedding';
import { cropSelectedFace, normalizeFaceImage } from '../../../src/known-faces/face-image';
import { isEmbeddingResult, isSyncAcknowledgement } from '../../../src/known-faces/face-response';
import { KnownFacesController } from '../../../src/known-faces/known-faces.controller';
import { KnownFacesFilter } from '../../../src/known-faces/known-faces.filter';
import { KnownFacesGuard } from '../../../src/known-faces/known-faces.guard';
import type { KnownFacesService } from '../../../src/known-faces/known-faces.service';

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const FACE_ID = '22222222-2222-4222-8222-222222222222';

function makeAuthReq(
  sub: string | null = OWNER_ID,
  ip: string | null = '127.0.0.1',
  userAgent: string | null = 'jest-agent',
): AuthenticatedRequest {
  return {
    auth: sub ? { sub, role: 'ADMIN' } : undefined,
    ip,
    get: jest.fn((header: string) =>
      header === 'user-agent' ? (userAgent ?? undefined) : undefined,
    ),
  } as unknown as AuthenticatedRequest;
}

describe('KnownFacesController', () => {
  it('delegates list, create, update, remove (204 READY and 202 SYNC_PENDING) and rejects missing auth', async () => {
    const service = {
      list: jest.fn().mockResolvedValue({ data: [] }),
      create: jest.fn().mockResolvedValue({ id: FACE_ID }),
      update: jest.fn().mockResolvedValue({ id: FACE_ID, personName: 'Updated' }),
      remove: jest.fn(),
    };
    const controller = new KnownFacesController(service as unknown as KnownFacesService);

    expect(() => controller.list(makeAuthReq(null))).toThrow(HttpException);

    await expect(controller.list(makeAuthReq())).resolves.toEqual({ data: [] });
    expect(service.list).toHaveBeenCalledWith(OWNER_ID);

    const file = { buffer: Buffer.from([255, 216, 255]), size: 3 };
    await controller.create(makeAuthReq(), { personName: 'Alice' }, [file]);
    expect(service.create).toHaveBeenCalledWith(OWNER_ID, { personName: 'Alice' }, [file]);

    await controller.create(
      makeAuthReq(),
      { personName: 'Alice' },
      undefined as unknown as Array<{ buffer: Buffer; size: number }>,
    );
    expect(service.create).toHaveBeenLastCalledWith(OWNER_ID, { personName: 'Alice' }, []);

    await controller.update(makeAuthReq(), FACE_ID, { personName: 'Bob' });
    expect(service.update).toHaveBeenCalledWith(OWNER_ID, FACE_ID, { personName: 'Bob' });

    const resReady = { status: jest.fn() } as unknown as ExpressResponse;
    service.remove.mockResolvedValueOnce(true);
    await expect(controller.remove(makeAuthReq(), FACE_ID, resReady)).resolves.toBeUndefined();
    expect(resReady.status).toHaveBeenCalledWith(204);
    expect(service.remove).toHaveBeenCalledWith(OWNER_ID, FACE_ID, '127.0.0.1', 'jest-agent');

    const resPending = { status: jest.fn() } as unknown as ExpressResponse;
    service.remove.mockResolvedValueOnce(false);
    await expect(
      controller.remove(makeAuthReq(OWNER_ID, null, null), FACE_ID, resPending),
    ).resolves.toEqual({ recognitionStatus: 'SYNC_PENDING' });
    expect(resPending.status).toHaveBeenCalledWith(202);
    expect(service.remove).toHaveBeenLastCalledWith(OWNER_ID, FACE_ID, null, null);
  });
});

describe('KnownFacesFilter', () => {
  function hostWithResponse() {
    const json = jest.fn();
    const status = jest.fn(() => ({ json }));
    const host = {
      switchToHttp: () => ({
        getResponse: () => ({ status }),
      }),
    } as unknown as ArgumentsHost;
    return { host, status, json };
  }

  it('passes through structured error responses untouched', () => {
    const filter = new KnownFacesFilter();
    const { host, status, json } = hostWithResponse();
    const payload = { error: { code: 'CUSTOM_ERR', message: 'msg', traceId: 't1' } };
    filter.catch(new HttpException(payload, 422), host);
    expect(status).toHaveBeenCalledWith(422);
    expect(json).toHaveBeenCalledWith(payload);
  });

  it('normalizes 413 PayloadTooLarge and generic string/object errors', () => {
    const filter = new KnownFacesFilter();

    const tooLarge = hostWithResponse();
    filter.catch(new HttpException('File too large', 413), tooLarge.host);
    expect(tooLarge.status).toHaveBeenCalledWith(413);
    expect(tooLarge.json).toHaveBeenCalledWith({
      error: {
        code: 'IMAGE_TOO_LARGE',
        message: 'Ảnh vượt giới hạn dung lượng.',
        traceId: expect.any(String),
      },
    });

    const badReq = hostWithResponse();
    filter.catch(new HttpException({ message: 'Validation failed' }, 400), badReq.host);
    expect(badReq.status).toHaveBeenCalledWith(400);
    expect(badReq.json).toHaveBeenCalledWith({
      error: {
        code: 'INVALID_IMAGE',
        message: 'Dữ liệu đăng ký không hợp lệ.',
        traceId: expect.any(String),
      },
    });
  });

  it('normalizes HttpException responses when body.error is null or body is null', () => {
    const filter = new KnownFacesFilter();

    const nullErrorBadRequest = hostWithResponse();
    filter.catch(new HttpException({ error: null }, 400), nullErrorBadRequest.host);
    expect(nullErrorBadRequest.status).toHaveBeenCalledWith(400);
    expect(nullErrorBadRequest.json).toHaveBeenCalledWith({
      error: {
        code: 'INVALID_IMAGE',
        message: 'Dữ liệu đăng ký không hợp lệ.',
        traceId: expect.any(String),
      },
    });

    const nullErrorTooLarge = hostWithResponse();
    filter.catch(new HttpException({ error: null }, 413), nullErrorTooLarge.host);
    expect(nullErrorTooLarge.status).toHaveBeenCalledWith(413);
    expect(nullErrorTooLarge.json).toHaveBeenCalledWith({
      error: {
        code: 'IMAGE_TOO_LARGE',
        message: 'Ảnh vượt giới hạn dung lượng.',
        traceId: expect.any(String),
      },
    });

    const nullBody = hostWithResponse();
    filter.catch(new HttpException(null as unknown as object, 400), nullBody.host);
    expect(nullBody.status).toHaveBeenCalledWith(400);
    expect(nullBody.json).toHaveBeenCalledWith({
      error: {
        code: 'INVALID_IMAGE',
        message: 'Dữ liệu đăng ký không hợp lệ.',
        traceId: expect.any(String),
      },
    });
  });
});

describe('KnownFacesGuard full branches', () => {
  function mockCtx(method: string, auth?: { sub: string; role: string }) {
    const response = new EventEmitter();
    const context = {
      switchToHttp: () => ({
        getRequest: () => ({ method, auth }),
        getResponse: () => response,
      }),
    } as unknown as ExecutionContext;
    return { context, response };
  }

  it('enforces auth, role checks, GET/PATCH bypass, concurrency limit, expired window cleanup, and close event', () => {
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(10_000);
    const guard = new KnownFacesGuard(
      new ConfigService({ FACE_REQUESTS_PER_MINUTE: '10', FACE_MAX_CONCURRENT: '1' }),
    );

    expect(() => guard.canActivate(mockCtx('GET').context)).toThrow(HttpException);
    expect(guard.canActivate(mockCtx('GET', { sub: 'viewer-1', role: 'VIEWER' }).context)).toBe(
      true,
    );
    expect(() =>
      guard.canActivate(mockCtx('POST', { sub: 'viewer-1', role: 'VIEWER' }).context),
    ).toThrow(HttpException);
    expect(guard.canActivate(mockCtx('PATCH', { sub: 'cg-1', role: 'CAREGIVER' }).context)).toBe(
      true,
    );

    const first = mockCtx('POST', { sub: 'admin-1', role: 'ADMIN' });
    expect(guard.canActivate(first.context)).toBe(true);

    // Second concurrent POST while first is still active -> 503
    const second = mockCtx('POST', { sub: 'admin-2', role: 'ADMIN' });
    expect(() => guard.canActivate(second.context)).toThrow(HttpException);

    // Emitting both close and finish releases slot only once
    first.response.emit('close');
    first.response.emit('finish');

    // Advance past 60s expiry so old attempt entry is cleaned up
    nowSpy.mockReturnValue(75_000);
    const third = mockCtx('POST', { sub: 'admin-1', role: 'ADMIN' });
    expect(guard.canActivate(third.context)).toBe(true);
    third.response.emit('finish');
    nowSpy.mockRestore();
  });
});

describe('KnownFaces DTO transforms', () => {
  it('trims string personName and preserves non-string values for validation', () => {
    const createValid = plainToInstance(CreateKnownFaceDto, { personName: '  Alice  ' });
    expect(createValid.personName).toBe('Alice');
    expect(validateSync(createValid)).toHaveLength(0);

    const createNonString = plainToInstance(CreateKnownFaceDto, { personName: 123 });
    expect(createNonString.personName).toBe(123);
    expect(validateSync(createNonString).length).toBeGreaterThan(0);

    const updateValid = plainToInstance(UpdateKnownFaceDto, { personName: '  Bob  ' });
    expect(updateValid.personName).toBe('Bob');
    expect(validateSync(updateValid)).toHaveLength(0);

    const updateNonString = plainToInstance(UpdateKnownFaceDto, { personName: 456 });
    expect(updateNonString.personName).toBe(456);
    expect(validateSync(updateNonString).length).toBeGreaterThan(0);
  });
});

describe('face-response guards', () => {
  const validBox = { x: 0.1, y: 0.2, width: 0.3, height: 0.4 };

  it('validates isEmbeddingResult for valid success, valid error, and invalid payloads', () => {
    expect(isEmbeddingResult(null)).toBe(false);
    expect(isEmbeddingResult({ provider: 'rekognition', modelVersion: 'm1' })).toBe(false);
    expect(
      isEmbeddingResult({
        provider: 'local',
        modelVersion: '',
        faces: [],
        error: null,
      }),
    ).toBe(false);
    expect(
      isEmbeddingResult({
        provider: 'local',
        modelVersion: 'm1',
        faces: [{ x: 1.5, y: 0, width: 0.2, height: 0.2 }],
        error: null,
      }),
    ).toBe(false);
    expect(
      isEmbeddingResult({
        provider: 'local',
        modelVersion: 'm1',
        faces: [validBox],
        error: { code: 123, message: 'err' },
      }),
    ).toBe(false);
    expect(
      isEmbeddingResult({
        provider: 'local',
        modelVersion: 'm1',
        faces: [validBox],
        error: null,
        embeddingBase64: 'AAAA',
        embeddingDim: 1,
        selectedFaceIndex: 0,
      }),
    ).toBe(true);
    expect(
      isEmbeddingResult({
        provider: 'local',
        modelVersion: 'm1',
        faces: [validBox],
        error: null,
        embeddingBase64: 'AAAA',
        embeddingDim: 1,
        selectedFaceIndex: 1, // out of bounds
      }),
    ).toBe(false);
    expect(
      isEmbeddingResult({
        provider: 'local',
        modelVersion: 'm1',
        faces: [validBox],
        error: { code: 'MULTIPLE_FACES', message: 'choose' },
        embeddingBase64: null,
        embeddingDim: null,
      }),
    ).toBe(true);
    expect(
      isEmbeddingResult({
        provider: 'local',
        modelVersion: 'm1',
        faces: [validBox],
        error: { code: 'MULTIPLE_FACES', message: 'choose' },
        embeddingBase64: 'AAAA',
        embeddingDim: null,
      }),
    ).toBe(false);
  });

  it('validates isSyncAcknowledgement', () => {
    expect(
      isSyncAcknowledgement(
        { ownerScopeId: 'o1', version: 2, loaded: 3, provider: 'local' },
        'o1',
        2,
        3,
      ),
    ).toBe(true);
    expect(
      isSyncAcknowledgement(
        { ownerScopeId: 'o1', version: 1, loaded: 3, provider: 'local' },
        'o1',
        2,
        3,
      ),
    ).toBe(false);
    expect(isSyncAcknowledgement(null, 'o1', 2, 3)).toBe(false);
  });
});

describe('AiFaceInferenceService', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('calls /face/embed and /face/collection/sync with headers and validates responses', async () => {
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          provider: 'local',
          modelVersion: 'arcface-r50',
          faces: [{ x: 0.1, y: 0.1, width: 0.3, height: 0.4 }],
          error: null,
          embeddingBase64: 'AAAA',
          embeddingDim: 1,
          selectedFaceIndex: 0,
        }),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ownerScopeId: OWNER_ID,
          version: 2,
          loaded: 1,
          provider: 'local',
        }),
      } as unknown as Response);

    const svc = new AiFaceInferenceService(
      new ConfigService({
        AI_INTERNAL_TOKEN: 'internal-token-1234',
        AI_SERVICE_URL: 'http://edge-ai:8000',
      }),
    );

    const embedded = await svc.embed(Buffer.from('img'), 0);
    expect(embedded.modelVersion).toBe('arcface-r50');
    expect(fetchSpy.mock.calls[0]?.[0]).toBe('http://edge-ai:8000/face/embed');

    await expect(
      svc.sync({
        ownerScopeId: OWNER_ID,
        modelVersion: 'arcface-r50',
        embeddingDim: 1,
        version: 2,
        faces: [{ knownFaceId: FACE_ID, personName: 'Alice', embeddingBase64: 'AAAA' }],
      }),
    ).resolves.toBeUndefined();
    expect(fetchSpy.mock.calls[1]?.[0]).toBe('http://edge-ai:8000/face/collection/sync');
    expect(fetchSpy.mock.calls[1]?.[1]?.headers).toEqual({
      'X-Internal-Token': 'internal-token-1234',
      'Content-Type': 'application/json',
    });
  });

  it('throws 503 on missing token, HTTP failure, fetch error, or invalid payload', async () => {
    const noTokenSvc = new AiFaceInferenceService(new ConfigService({}));
    await expect(noTokenSvc.embed(Buffer.from('img'), null)).rejects.toMatchObject({ status: 503 });

    const svc = new AiFaceInferenceService(new ConfigService({ AI_INTERNAL_TOKEN: 'tok' }));
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({ ok: false, status: 502 } as unknown as Response)
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ invalid: true }),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ownerScopeId: OWNER_ID, version: 1, loaded: 99, provider: 'local' }),
      } as unknown as Response);

    await expect(svc.embed(Buffer.from('img'), null)).rejects.toMatchObject({ status: 503 });
    await expect(svc.embed(Buffer.from('img'), null)).rejects.toMatchObject({ status: 503 });
    await expect(svc.embed(Buffer.from('img'), null)).rejects.toMatchObject({ status: 503 });
    await expect(
      svc.sync({
        ownerScopeId: OWNER_ID,
        modelVersion: 'm1',
        embeddingDim: 1,
        version: 1,
        faces: [],
      }),
    ).rejects.toMatchObject({ status: 503 });
  });
});

describe('face-image & embedding edge cases', () => {
  it('rejects corrupt buffers in normalizeFaceImage and invalid boxes in cropSelectedFace', async () => {
    await expect(normalizeFaceImage(Buffer.from('not-an-image'), 1000)).rejects.toMatchObject({
      status: 400,
      response: { error: { code: 'INVALID_IMAGE' } },
    });

    const validJpg = await sharp({
      create: { width: 100, height: 100, channels: 3, background: 'white' },
    })
      .jpeg()
      .toBuffer();

    await expect(
      cropSelectedFace(validJpg, { Width: 0, Height: 0.2, Left: 0.1, Top: 0.1 }),
    ).rejects.toMatchObject({
      status: 422,
      response: { error: { code: 'FACE_SELECTION_INVALID' } },
    });

    await expect(
      cropSelectedFace(validJpg, { Width: 0.1, Height: 0.1, Left: 2.0, Top: 0.1 }),
    ).rejects.toMatchObject({
      status: 422,
      response: { error: { code: 'FACE_SELECTION_INVALID' } },
    });
  });

  it('validates PNG/WebP headers and rejects embeddingDim > 4096', () => {
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
    const webp = Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'latin1');
    validateImages(
      [
        { buffer: png, size: png.length },
        { buffer: webp, size: webp.length },
      ],
      100,
      200,
    );

    expect(() =>
      aggregate(
        [
          {
            embeddingBase64: 'AAAA',
            embeddingDim: 4097,
            modelVersion: 'm1',
            provider: 'local',
            selectedFaceIndex: 0,
            faces: [{ x: 0, y: 0, width: 1, height: 1 }],
            error: null,
          },
        ],
        0.6,
      ),
    ).toThrow(HttpException);
  });
});
