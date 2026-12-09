import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import type { AuthSettings } from '../../../src/auth/auth.config';
import type { AuthenticatedRequest } from '../../../src/auth/jwt-auth.guard';
import { UsersController } from '../../../src/auth/users.controller';
import { UsersRepository } from '../../../src/auth/users.repository';
import { UsersService } from '../../../src/auth/users.service';
import type { DatabaseService } from '../../../src/database/database.service';

const AUTHORITY = 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_TestPool';
const SETTINGS: AuthSettings = {
  provider: 'cognito',
  cognito: {
    userPoolId: 'ap-southeast-1_TestPool',
    clientId: 'test-client',
    domain: 'https://cognito.example.test',
    authority: AUTHORITY,
    scope: 'openid email profile',
  },
};
const ACTOR_ID = '11111111-1111-4111-8111-111111111111';
const HOUSEHOLD_ID = '22222222-2222-4222-8222-222222222222';
const MEMBER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INPUT = {
  email: 'new@example.test',
  fullName: 'New Member',
  role: 'VIEWER' as const,
  cognitoSub: 'new-sub',
};
const MEMBER = {
  id: MEMBER_ID,
  email: 'member@example.test',
  fullName: 'Test Member',
  isActive: true,
  role: 'VIEWER' as const,
  createdAt: '2026-12-01T00:00:00Z',
  householdOwnerId: HOUSEHOLD_ID,
};
const ACTOR = {
  ...MEMBER,
  id: ACTOR_ID,
  email: 'household-admin@example.test',
  role: 'ADMIN' as const,
};

function fixture(settings: AuthSettings = SETTINGS): {
  query: jest.Mock;
  transaction: jest.Mock;
  service: UsersService;
} {
  const query = jest.fn();
  const transaction = jest.fn((work: (client: { query: typeof query }) => Promise<unknown>) =>
    work({ query }),
  );
  const users = new UsersRepository({ query, transaction } as unknown as DatabaseService);
  return { query, transaction, service: new UsersService(users, settings) };
}

describe('UsersService cùng UsersRepository', () => {
  it('từ chối đọc và ghi tài khoản chưa xác thực trước khi gọi repository', async () => {
    const { service, query, transaction } = fixture();

    expect(() => service.list(undefined, 1, 20)).toThrow(UnauthorizedException);
    await expect(service.changeRole(undefined, MEMBER_ID, 'ADMIN')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(service.create(INPUT)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(transaction).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('chặn tạo tài khoản và đổi vai trò trong chế độ JWT cục bộ trước khi ghi', async () => {
    const { service, query, transaction } = fixture({ provider: 'jwt' });

    await expect(service.create(INPUT, ACTOR_ID)).rejects.toBeInstanceOf(ConflictException);
    await expect(service.changeRole(ACTOR_ID, MEMBER_ID, 'CAREGIVER')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(query).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('phân trang danh sách JWT không lọc mà không đánh dấu Cognito issuer là hiện hành', async () => {
    const { service, query } = fixture({ provider: 'jwt' });
    query.mockResolvedValue({ rows: [{ data: [], total: 0 }] });

    await expect(service.list(ACTOR_ID, 3, 10)).resolves.toEqual({
      data: [],
      meta: { page: 3, pageSize: 10, total: 0 },
    });
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('shares_camera_household(actor.id, users.id)'),
      [null, null, 10, 20, ACTOR_ID, 'admin@camerai.local'],
    );
  });

  it('chấp nhận thành viên cùng hộ gia đình và không ghi DB khi vai trò yêu cầu không đổi', async () => {
    const { service, query } = fixture();
    query.mockResolvedValue({ rows: [ACTOR, MEMBER] });

    await expect(
      service.changeRole(ACTOR_ID, MEMBER_ID.toUpperCase(), 'VIEWER'),
    ).resolves.toMatchObject({
      id: MEMBER_ID,
      role: 'VIEWER',
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('FOR UPDATE'), [
      ACTOR_ID,
      MEMBER_ID,
    ]);
  });

  it('ẩn system administrator khỏi thao tác đổi vai trò của admin cùng hộ gia đình', async () => {
    const { service, query } = fixture();
    query.mockResolvedValue({
      rows: [ACTOR, { ...MEMBER, email: 'ADMIN@CAMERAI.LOCAL', role: 'ADMIN' }],
    });

    await expect(service.changeRole(ACTOR_ID, MEMBER_ID, 'VIEWER')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('chặn người dùng tự đổi vai trò của chính mình ngay cả khi target id viết hoa', async () => {
    const { service, query, transaction } = fixture();
    await expect(
      service.changeRole(MEMBER_ID, MEMBER_ID.toUpperCase(), 'ADMIN'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(query).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('trả về HTTP 409 Conflict khi thao tác chèn tài khoản không tạo ra người dùng nào', async () => {
    const { service, query } = fixture();
    query.mockResolvedValue({ rows: [] });
    await expect(service.create(INPUT, ACTOR_ID)).rejects.toBeInstanceOf(ConflictException);
  });

  it('trả về HTTP 404 khi system administrator chọn target không tồn tại', async () => {
    const { service, query } = fixture();
    query.mockResolvedValue({ rows: [{ ...ACTOR, email: 'admin@camerai.local' }] });
    await expect(service.changeRole(ACTOR_ID, MEMBER_ID, 'CAREGIVER')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('kiểm tra lại trạng thái active của administrator từ các dòng đã khóa khi đổi vai trò', async () => {
    const { service, query } = fixture();
    query.mockResolvedValue({ rows: [{ ...ACTOR, isActive: false }, MEMBER] });

    await expect(service.changeRole(ACTOR_ID, MEMBER_ID, 'ADMIN')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('từ chối đổi vai trò khi administrator đã xác thực trước đó không còn tồn tại', async () => {
    const { service, query } = fixture();
    query.mockResolvedValue({ rows: [MEMBER] });
    await expect(service.changeRole(ACTOR_ID, MEMBER_ID, 'ADMIN')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('cho phép chủ hộ cập nhật thành viên có owner id trỏ tới tài khoản đó', async () => {
    const { service, query } = fixture();
    query.mockResolvedValueOnce({
      rows: [
        { ...ACTOR, householdOwnerId: null },
        { ...MEMBER, householdOwnerId: ACTOR_ID },
      ],
    });
    query.mockResolvedValueOnce({ rows: [{ ...MEMBER, role: 'CAREGIVER' }] });
    await expect(service.changeRole(ACTOR_ID, MEMBER_ID, 'CAREGIVER')).resolves.toMatchObject({
      id: MEMBER_ID,
      role: 'CAREGIVER',
    });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('không gộp chung các tài khoản gốc không liên quan khi cả hai household owner id đều null', async () => {
    const { service, query } = fixture();
    query.mockResolvedValue({
      rows: [
        { ...ACTOR, householdOwnerId: null },
        { ...MEMBER, householdOwnerId: null },
      ],
    });
    await expect(service.changeRole(ACTOR_ID, MEMBER_ID, 'CAREGIVER')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('Ranh giới unit test của UsersController', () => {
  const request = {
    auth: { sub: ACTOR_ID, email: ACTOR.email, role: 'ADMIN', tokenType: 'access', jti: 'test-id' },
  } as AuthenticatedRequest;
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });

  it('đặt mặc định truy vấn phân trang khi bỏ trống và dùng application user id đã xác thực', async () => {
    const { service, query } = fixture();
    const controller = new UsersController(service);
    const [metatype] = Reflect.getMetadata('design:paramtypes', UsersController.prototype, 'list');
    query.mockResolvedValue({ rows: [{ data: [MEMBER], total: 1 }] });
    const input = await pipe.transform({}, { type: 'query', metatype });

    await expect(controller.list(input, request)).resolves.toEqual({
      data: [MEMBER],
      meta: { page: 1, pageSize: 20, total: 1 },
    });
    expect(query).toHaveBeenCalledWith(expect.any(String), [
      null,
      AUTHORITY,
      20,
      0,
      ACTOR_ID,
      'admin@camerai.local',
    ]);
  });

  it('xác thực và cắt khoảng trắng tên hiển thị trước khi tạo tài khoản theo issuer đã cấu hình', async () => {
    const { service, query } = fixture();
    const controller = new UsersController(service);
    const [metatype] = Reflect.getMetadata(
      'design:paramtypes',
      UsersController.prototype,
      'create',
    );
    const created = { ...MEMBER, email: INPUT.email, fullName: INPUT.fullName };
    query.mockResolvedValue({ rows: [created] });
    const input = await pipe.transform(
      { ...INPUT, fullName: `  ${INPUT.fullName}  ` },
      { type: 'body', metatype },
    );

    await expect(controller.create(input, request)).resolves.toEqual(created);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO audit_logs'), [
      INPUT.email,
      INPUT.fullName,
      'VIEWER',
      AUTHORITY,
      INPUT.cognitoSub,
      ACTOR_ID,
      'admin@camerai.local',
    ]);
  });

  it('từ chối tên hiển thị trống và Cognito issuer do client tự gửi lên ở ranh giới DTO', async () => {
    const [metatype] = Reflect.getMetadata(
      'design:paramtypes',
      UsersController.prototype,
      'create',
    );

    await expect(
      pipe.transform({ ...INPUT, fullName: '  ' }, { type: 'body', metatype }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      pipe.transform(
        { ...INPUT, cognitoIssuer: 'https://other.example.test' },
        { type: 'body', metatype },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('từ chối tên hiển thị không phải kiểu chuỗi trong bước kiểm tra DTO', async () => {
    const [metatype] = Reflect.getMetadata(
      'design:paramtypes',
      UsersController.prototype,
      'create',
    );
    await expect(
      pipe.transform({ ...INPUT, fullName: 42 }, { type: 'body', metatype }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('áp dụng thay đổi vai trò yêu cầu cho thành viên và ghi audit đúng vai trò trước đó', async () => {
    const { service, query } = fixture();
    const controller = new UsersController(service);
    const updated = { ...MEMBER, role: 'CAREGIVER' };
    query
      .mockResolvedValueOnce({ rows: [ACTOR, MEMBER] })
      .mockResolvedValueOnce({ rows: [updated] });

    await expect(
      controller.changeRole(MEMBER_ID.toUpperCase(), { role: 'CAREGIVER' }, request),
    ).resolves.toEqual(updated);
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('USER_ROLE_UPDATED'), [
      MEMBER_ID,
      'CAREGIVER',
      ACTOR_ID,
      'VIEWER',
    ]);
  });
});
