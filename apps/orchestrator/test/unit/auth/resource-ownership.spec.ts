import type { INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { of } from 'rxjs';
import type { Pool } from 'pg';
import { TOKEN_SERVICE } from '../../../src/auth/auth.types';
import { JwtAuthGuard } from '../../../src/auth/jwt-auth.guard';
import { ResourceAccessGuard } from '../../../src/auth/resource-access.guard';
import { CamerasController } from '../../../src/cameras/cameras.controller';
import { CamerasService } from '../../../src/cameras/cameras.service';
import { DatabaseService } from '../../../src/database/database.service';
import { MediaController } from '../../../src/media/media.controller';
import type { TokenClaims, TokenService } from '../../../src/auth/auth.types';
import { CamerasRepository } from '../../../src/cameras/cameras.repository';
import type { EscalationEngineService } from '../../../src/escalation/escalation-engine.service';
import type { EventSummaryDto } from '../../../src/events/dto/event-summary-response.dto';
import { EventsRepository } from '../../../src/events/events.repository';
import { EventsService } from '../../../src/events/events.service';
import { MediaService } from '../../../src/media/media.service';
import type { IStorageService } from '../../../src/storage/storage.interface';

const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const member = '55555555-5555-4555-8555-555555555555';

describe('Quyền sở hữu camera', () => {
  it('dùng ID chủ sở hữu ứng dụng để giới hạn phạm vi danh sách camera', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [] });
    const cameras = new CamerasRepository({ query } as unknown as Pool);
    const filter = { isEnabled: true, ownerUserId: owner };

    await cameras.findAll(filter);

    expect(query).toHaveBeenCalledWith(expect.stringContaining('can_access_camera($2, c.id)'), [
      true,
      owner,
    ]);
  });

  it('kiểm tra các kết quả quyền truy cập từng camera cho ALLOWED, FORBIDDEN và NOT_FOUND', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce({ rows: [{ allowed: true }] })
      .mockResolvedValueOnce({ rows: [{ allowed: false }] })
      .mockResolvedValueOnce({ rows: [] });
    const cameras = new CamerasRepository({ query } as unknown as Pool);

    await expect(cameras.checkCameraAccess(owner, 'cam-1')).resolves.toBe('ALLOWED');
    await expect(cameras.checkCameraAccess(other, 'cam-1')).resolves.toBe('FORBIDDEN');
    await expect(cameras.checkCameraAccess(owner, 'missing')).resolves.toBe('NOT_FOUND');
  });

  it('giới hạn phạm vi kết quả sự kiện và tổng số lượng trước khi phân trang', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [] });
    const events = new EventsRepository({ query } as unknown as Pool);

    await events.listEvents({ page: 1, pageSize: 20, actorId: owner });

    expect(query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('can_access_camera($1, camera.id)'),
      [owner],
    );
    expect(query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('can_access_camera($1, camera.id)'),
      [owner, 20, 0],
    );
  });

  it('gửi sự kiện camera tới các thành viên của hộ gia đình sở hữu và system admin', async () => {
    let isAdmin = true;
    const verifyAccessToken = (sub: string) =>
      ({
        sub,
        role: sub === member ? 'VIEWER' : 'ADMIN',
      }) as TokenClaims;
    const events = new EventsService(
      {
        canReceiveEvent: async (sub: string, recipients: string[]) =>
          sub === 'admin'
            ? isAdmin
            : (sub === owner || sub === member) && recipients.includes(owner),
      } as unknown as EventsRepository,
      {} as MediaService,
      {} as EscalationEngineService,
      {} as IStorageService,
      { verifyAccessToken } as TokenService,
    );
    const receiveOwner = jest.fn();
    const receiveOther = jest.fn();
    const receiveAdmin = jest.fn();
    const receiveMember = jest.fn();
    const subscriptions = [
      (await events.streamEvents(owner)).subscribe(receiveOwner),
      (await events.streamEvents(other)).subscribe(receiveOther),
      (await events.streamEvents('admin')).subscribe(receiveAdmin),
      (await events.streamEvents(member)).subscribe(receiveMember),
    ];

    const event = {
      id: 'event',
      camera: { id: 'camera' },
      eventType: 'PERSON_DETECTED',
    } as EventSummaryDto;
    try {
      events.emitEvent(event, 'event.created', [owner]);
      events.emitEvent(event, 'event.created');
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(receiveOwner).toHaveBeenCalledTimes(1);
      expect(receiveMember).toHaveBeenCalledTimes(1);
      expect(receiveOther).not.toHaveBeenCalled();
      expect(receiveAdmin).toHaveBeenCalledTimes(2);

      isAdmin = false;
      events.emitEvent(event, 'event.created', [owner]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(receiveOwner).toHaveBeenCalledTimes(2);
      expect(receiveAdmin).toHaveBeenCalledTimes(2);
    } finally {
      subscriptions.forEach((subscription) => subscription.unsubscribe());
    }
  });
});

describe('Truy cập tài nguyên qua HTTP', () => {
  const cameraId = '33333333-3333-4333-8333-333333333333';
  const eventId = '44444444-4444-4444-8444-444444444444';
  const privateUrl = 'https://storage.example.test/private.jpg';
  const getPreview = jest.fn().mockResolvedValue({ url: privateUrl });
  const listEventMediaWithUrls = jest.fn().mockResolvedValue([{ url: privateUrl }]);
  const listCameras = jest.fn().mockResolvedValue({ data: [] });
  const streamCameraDebug = jest.fn(async (_id: string, token?: string) => {
    if (!token) throw new UnauthorizedException();
    if (token === other) throw new ForbiddenException();
    return of({ type: 'debug.frame', data: JSON.stringify({ cameraId }) });
  });
  const query = jest.fn(async (_sql: string, [id, actor]: [string, string]) => ({
    rows: [cameraId, eventId].includes(id)
      ? [{ allowed: actor === owner || actor === member }]
      : [],
  }));

  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [CamerasController, MediaController],
      providers: [
        { provide: CamerasService, useValue: { getPreview, listCameras, streamCameraDebug } },
        { provide: MediaService, useValue: { listEventMediaWithUrls } },
        { provide: DatabaseService, useValue: { query } },
        {
          provide: TOKEN_SERVICE,
          useValue: {
            verifyAccessToken: (sub: string) => ({
              sub,
              role: sub === member ? 'VIEWER' : 'ADMIN',
              email: sub === 'admin' ? 'admin@camerai.local' : 'household@example.test',
            }),
          },
        },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: ResourceAccessGuard },
      ],
    }).compile();

    app = module.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  afterAll(async () => app?.close());

  function get(path: string, sub?: string): Promise<Response> {
    return fetch(baseUrl + path, { headers: sub ? { Authorization: `Bearer ${sub}` } : {} });
  }

  it('xác thực trước khi trả về danh sách camera và giới hạn phạm vi theo người dùng hiện tại', async () => {
    expect((await get('/cameras')).status).toBe(401);
    expect((await get('/cameras', owner)).status).toBe(200);
    expect(listCameras).toHaveBeenLastCalledWith({}, 'ADMIN', owner);
    expect((await get('/cameras', 'admin')).status).toBe(200);
    expect(listCameras).toHaveBeenLastCalledWith({}, 'ADMIN', undefined);
  });

  it('từ chối các yêu cầu snapshot và event media trực tiếp trước khi tạo URL của chúng', async () => {
    const snapshot = `/cameras/${cameraId}/snapshot`;
    const media = `/events/${eventId}/media`;

    for (const path of [snapshot, media]) {
      const denied = await get(path, other);
      expect(denied.status).toBe(403);
      expect(await denied.text()).not.toContain(privateUrl);
    }
    expect(getPreview).not.toHaveBeenCalled();
    expect(listEventMediaWithUrls).not.toHaveBeenCalled();

    expect(await (await get(snapshot, owner)).json()).toEqual({ url: privateUrl });
    expect(await (await get(snapshot, member)).json()).toEqual({ url: privateUrl });
    expect(await (await get(media, owner)).json()).toEqual({ data: [{ url: privateUrl }] });

    query.mockClear();
    expect((await get(snapshot, 'admin')).status).toBe(200);
    expect((await get(media, 'admin')).status).toBe(200);
    expect(query).not.toHaveBeenCalled();
  });

  it('định tuyến SSE debug-stream qua kiểm tra token/quyền sở hữu ở handler thay vì chỉ guard Bearer', async () => {
    const sseBase = `/cameras/${cameraId}/debug-stream/sse`;
    expect((await get(sseBase)).status).toBe(401);
    expect((await get(`${sseBase}?token=${other}`)).status).toBe(403);
    const allowed = await get(`${sseBase}?token=${owner}&intervalMs=250`);
    expect(allowed.status).toBe(200);
    expect(streamCameraDebug).toHaveBeenLastCalledWith(cameraId, owner, 250);
  });
});
