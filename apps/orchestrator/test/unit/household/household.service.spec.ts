import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { hash, verify } from 'argon2';
import type { PoolClient } from 'pg';
import type { TokenClaims } from '../../../src/auth/auth.types';
import type { CamerasService } from '../../../src/cameras/cameras.service';
import type { DatabaseService } from '../../../src/database/database.service';
import type { EscalationRulesService } from '../../../src/escalation-rules/escalation-rules.service';
import { AccountService } from '../../../src/household/account.service';
import { HouseholdAccessService } from '../../../src/household/household-access.service';
import { HouseholdRulesService } from '../../../src/household/household-rules.service';
import { HouseholdService } from '../../../src/household/household.service';

const actor: TokenClaims = {
  sub: 'caregiver',
  email: 'caregiver@example.test',
  role: 'CAREGIVER',
  tokenType: 'access',
  jti: 'access-1',
};
const owner = 'household-root';
const contact = { name: ' Contact ', phone: '+84901234567', priority: 2, isEnabled: true };
const date = new Date('2026-01-01T00:00:00Z');

function setup(settings: Record<string, string> = {}) {
  const config = new ConfigService(settings);
  const query = jest.fn().mockResolvedValue({ rows: [{ owner }] });
  const write = jest.fn().mockResolvedValue({ rows: [] });
  const client = { query: write } as unknown as PoolClient;
  const transaction = jest.fn((work: (client: PoolClient) => Promise<unknown>) => work(client));
  const db = { query, transaction } as unknown as DatabaseService;
  const access = new HouseholdAccessService(db);
  const updateCamera = jest.fn();
  const getCamera = jest.fn();
  const cameras = { updateCamera, getCamera } as unknown as CamerasService;
  const getRuleByEventType = jest.fn();
  const listRules = jest.fn();
  const baseRules = { getRuleByEventType, listRules } as unknown as EscalationRulesService;
  return {
    account: new AccountService(db, config),
    household: new HouseholdService(db, access, cameras, config),
    rules: new HouseholdRulesService(db, access, baseRules),
    query,
    write,
    transaction,
    updateCamera,
    getCamera,
    getRuleByEventType,
    listRules,
  };
}

describe('HouseholdService', () => {
  it.each([undefined, { retentionDays: 14, storageQuotaGb: 40 }])(
    'chỉ trả về các dòng tóm tắt đúng phạm vi cùng cài đặt đã lưu hoặc mặc định (%j)',
    async (settings) => {
      const { household, query } = setup({ AUTH_PROVIDER: 'cognito' });
      const members = [{ id: 'viewer' }];
      const cameras = [{ id: 'camera' }];
      const contacts = [{ id: 'contact' }];
      const storage = { alertMediaBytes: '2500' };
      for (const rows of [
        [{ owner }],
        members,
        cameras,
        contacts,
        settings ? [settings] : [],
        [storage],
      ]) {
        query.mockResolvedValueOnce({ rows });
      }

      await expect(household.summary(actor)).resolves.toEqual({
        ownerId: owner,
        members,
        cameras,
        contacts,
        storage,
        authProvider: 'cognito',
        settings: settings ?? { retentionDays: 30, storageQuotaGb: 100 },
      });
      expect(query.mock.calls.slice(1).map(([, args]) => args)).toEqual([
        [owner],
        [actor.sub],
        [owner],
        [owner],
        [actor.sub],
      ]);
    },
  );

  it('tạo liên hệ khẩn cấp trong household và ghi audit log cho ID trả về', async () => {
    const { household, write } = setup();
    write.mockResolvedValueOnce({ rows: [{ id: 'contact' }] });
    await expect(household.contact(actor, contact)).resolves.toEqual({ id: 'contact' });
    expect(write).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('INSERT INTO emergency_contacts'),
      [owner, 'Contact', contact.phone, contact.priority, contact.isEnabled],
    );
    expect(write).toHaveBeenNthCalledWith(2, expect.stringContaining('INSERT INTO audit_logs'), [
      actor.sub,
      'HOUSEHOLD_CONTACT_SAVED',
      'contact',
      '{}',
    ]);
  });

  it('dùng cập nhật liên hệ theo phạm vi owner và xóa trạng thái xác minh khi đổi số điện thoại', async () => {
    const { household, write } = setup();
    write.mockResolvedValueOnce({ rows: [{ id: 'contact' }] });
    await expect(household.contact(actor, contact, 'contact')).resolves.toEqual({ id: 'contact' });
    expect(write).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining(
        'CASE WHEN phone_e164=$2 THEN is_verified ELSE FALSE END WHERE id=$5 AND owner_user_id=$6',
      ),
      ['Contact', contact.phone, contact.priority, contact.isEnabled, 'contact', owner],
    );
  });

  it('từ chối thay đổi liên hệ không tồn tại hoặc thuộc household khác mà không ghi audit log', async () => {
    const { household, write } = setup();
    await expect(household.contact(actor, contact, 'foreign')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(household.removeContact(actor, 'foreign')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith(
      expect.stringMatching(/WHERE id=\$1 AND owner_user_id=\$2/),
      ['foreign', owner],
    );
  });

  it('ánh xạ lỗi trùng mức ưu tiên liên hệ thành Conflict và trả về các lỗi khác cho người gọi', async () => {
    const { household, write } = setup();
    const dbError = new Error('write failed');
    write.mockRejectedValueOnce({ code: '23505' }).mockRejectedValueOnce(dbError);
    await expect(household.contact(actor, contact)).rejects.toBeInstanceOf(ConflictException);
    await expect(household.contact(actor, contact)).rejects.toBe(dbError);
  });

  it('chỉ ghi audit log xóa liên hệ sau khi đã xóa thành công trong household đã xác định', async () => {
    const { household, write } = setup();
    write.mockResolvedValueOnce({ rows: [{ id: 'contact' }] });
    await household.removeContact(actor, 'contact');
    expect(write.mock.calls.map(([, args]) => args)).toEqual([
      ['contact', owner],
      [actor.sub, 'HOUSEHOLD_CONTACT_REMOVED', 'contact', '{}'],
    ]);
  });

  it('lưu cài đặt household và chỉ báo cáo các camera đồng bộ thất bại', async () => {
    const { household, query, write, updateCamera } = setup();
    query.mockResolvedValueOnce({ rows: [{ owner }] }).mockResolvedValueOnce({
      rows: [{ id: 'ok' }, { id: 'failed' }, { id: 'rejected' }, { id: 'removed' }],
    });
    updateCamera
      .mockResolvedValueOnce({ syncStatus: 'SYNCED' })
      .mockResolvedValueOnce({ syncStatus: 'FAILED' })
      .mockRejectedValueOnce(new Error('sync error'))
      .mockResolvedValueOnce(undefined);
    const settings = { retentionDays: 20, storageQuotaGb: 50 };

    await expect(household.settings(actor, settings)).resolves.toEqual({
      ...settings,
      syncFailures: ['failed', 'rejected'],
    });
    expect(write.mock.calls.map(([, args]) => args)).toEqual([
      [owner, 20, 50],
      [actor.sub, 'HOUSEHOLD_SETTINGS_UPDATED', owner, JSON.stringify(settings)],
    ]);
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('shares_camera_household'), [
      actor.sub,
    ]);
    expect(updateCamera.mock.calls).toEqual(
      ['ok', 'failed', 'rejected', 'removed'].map((id) => [
        id,
        { retentionDays: 20, detectionRetentionDays: 20 },
        actor.role,
      ]),
    );
  });

  it.each(['  ', 'x'.repeat(121)])(
    'từ chối tên camera ngoài khoảng 1–120 ký tự sau khi cắt khoảng trắng (%s)',
    async (name) => {
      const { household, transaction } = setup();
      await expect(household.createCamera(actor, name)).rejects.toBeInstanceOf(BadRequestException);
      expect(transaction).not.toHaveBeenCalled();
    },
  );

  it('tạo camera ở trạng thái tắt cùng nguồn mặc định, cài đặt và audit log dưới quyền owner', async () => {
    const { household, write, getCamera } = setup();
    write.mockResolvedValueOnce({ rows: [{ id: 'device' }] });
    getCamera.mockImplementation(async (id: string) => ({ id }));
    const result = await household.createCamera(actor, ' ' + 'x'.repeat(120) + ' ');

    const id = result!.id;
    const slug = 'cam_' + id.replaceAll('-', '');
    expect(write).toHaveBeenNthCalledWith(1, expect.stringContaining('INSERT INTO devices'), [
      owner,
      'Camera ' + 'x'.repeat(120),
    ]);
    expect(write).toHaveBeenNthCalledWith(2, expect.stringContaining('FALSE,COALESCE'), [
      id,
      'device',
      'x'.repeat(120),
      slug,
      'rtsp://mediamtx:8554/' + slug,
      owner,
    ]);
    expect(write).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining("'BROWSER_WEBCAM','NOT_CONFIGURED'"),
      [id],
    );
    expect(write).toHaveBeenNthCalledWith(
      4,
      expect.stringContaining('INSERT INTO camera_frigate_settings'),
      [id],
    );
    expect(write).toHaveBeenLastCalledWith(expect.stringContaining('INSERT INTO audit_logs'), [
      actor.sub,
      'CAMERA_CREATED',
      id,
      '{}',
    ]);
    expect(getCamera).toHaveBeenCalledWith(id, actor.role);
  });
});

describe('HouseholdRulesService', () => {
  const base = { eventType: 'FALL_DETECTED', version: 4, highWaitSeconds: 16 };
  const local = {
    event_type: 'FALL_DETECTED',
    version: 7,
    t_low: '0.40',
    t_high: '0.80',
    t_wait_seconds: 40,
    high_wait_seconds: 8,
    updated_at: date,
    updated_by_name: 'Caregiver',
  };
  const input = { tLow: 0.4, tHigh: 0.8, tWaitSeconds: 40, expectedVersion: 7 };

  it('hợp nhất ngưỡng của riêng household và giữ nguyên quy tắc toàn cục khi chưa có cấu hình ghi đè', async () => {
    const { rules, query, listRules } = setup();
    const fire = { eventType: 'FIRE_SMOKE_DETECTED', version: 2 };
    const wellness = { eventType: 'WELLNESS_TIMEOUT', version: 1 };
    listRules.mockResolvedValue([base, fire, wellness]);
    query.mockResolvedValueOnce({ rows: [{ owner }] }).mockResolvedValueOnce({
      rows: [
        local,
        {
          ...local,
          event_type: 'WELLNESS_TIMEOUT',
          t_low: null,
          t_high: null,
          high_wait_seconds: null,
        },
      ],
    });

    await expect(rules.list(actor)).resolves.toEqual({
      data: [
        {
          ...base,
          tLow: 0.4,
          tHigh: 0.8,
          tWaitSeconds: 40,
          highWaitSeconds: 8,
          effectiveHighWaitSeconds: 8,
          version: 7,
          updatedAt: date.toISOString(),
          updatedByName: 'Caregiver',
        },
        fire,
        {
          ...wellness,
          tLow: null,
          tHigh: null,
          tWaitSeconds: 40,
          highWaitSeconds: null,
          effectiveHighWaitSeconds: 40,
          version: 7,
          updatedAt: date.toISOString(),
          updatedByName: 'Caregiver',
        },
      ],
    });
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('h.owner_user_id=$1'), [owner]);
  });

  it('từ chối các ngưỡng quy tắc không hợp lệ trước khi mở transaction', async () => {
    const { rules, transaction, getRuleByEventType } = setup();
    await expect(rules.save(actor, base.eventType, { ...input, tLow: 0.9 })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(getRuleByEventType).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('từ chối phiên bản cũ và giá trị thời gian chờ kế thừa không hợp lệ trước khi ghi quy tắc', async () => {
    const { rules, write, getRuleByEventType } = setup();
    getRuleByEventType.mockResolvedValue(base);
    write.mockResolvedValueOnce({ rows: [{ id: owner }] }).mockResolvedValueOnce({ rows: [local] });
    await expect(
      rules.save(actor, base.eventType, { ...input, expectedVersion: 6 }),
    ).rejects.toBeInstanceOf(ConflictException);
    write.mockResolvedValueOnce({ rows: [{ id: owner }] }).mockResolvedValueOnce({ rows: [local] });
    await expect(
      rules.save(actor, base.eventType, { ...input, tWaitSeconds: 8 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(write).toHaveBeenCalledTimes(4);
  });

  it.each([
    { previous: undefined, expectedVersion: 4, high: undefined, savedHigh: 16 },
    { previous: local, expectedVersion: 7, high: undefined, savedHigh: 8 },
    { previous: local, expectedVersion: 7, high: null, savedHigh: null },
  ])(
    'lưu cấu hình ghi đè của household có đánh số phiên bản với thời gian chờ hiệu lực $savedHigh',
    async ({ previous, expectedVersion, high, savedHigh }) => {
      const { rules, query, write, getRuleByEventType, listRules } = setup();
      getRuleByEventType.mockResolvedValue(base);
      listRules.mockResolvedValue([base]);
      write.mockResolvedValueOnce({ rows: [{ id: owner }] }).mockResolvedValueOnce({
        rows: previous ? [previous] : [],
      });
      query
        .mockResolvedValueOnce({ rows: [{ owner }] })
        .mockResolvedValueOnce({ rows: [{ owner }] })
        .mockResolvedValueOnce({
          rows: [{ ...local, version: expectedVersion + 1, high_wait_seconds: savedHigh }],
        });

      await expect(
        rules.save(actor, base.eventType, {
          ...input,
          expectedVersion,
          highWaitSeconds: high,
        }),
      ).resolves.toMatchObject({
        version: expectedVersion + 1,
        highWaitSeconds: savedHigh,
        effectiveHighWaitSeconds: savedHigh ?? input.tWaitSeconds,
      });
      expect(write).toHaveBeenNthCalledWith(1, expect.stringContaining('FOR UPDATE'), [owner]);
      expect(write).toHaveBeenNthCalledWith(
        3,
        expect.stringContaining('ON CONFLICT(owner_user_id,event_type)'),
        [
          owner,
          base.eventType,
          input.tLow,
          input.tHigh,
          input.tWaitSeconds,
          savedHigh,
          expectedVersion + 1,
          actor.sub,
        ],
      );
      expect(write).toHaveBeenLastCalledWith(expect.stringContaining('INSERT INTO audit_logs'), [
        actor.sub,
        'HOUSEHOLD_RULE_UPDATED',
        owner,
        JSON.stringify({ eventType: base.eventType, version: expectedVersion + 1 }),
      ]);
    },
  );
});

describe('AccountService', () => {
  const profile = { id: actor.sub, fullName: 'Caregiver', phone: null };
  const preferences = { inAppAlerts: false, soundAlerts: true, telegramAlerts: false };
  const passwords = { currentPassword: 'old-test-password', newPassword: 'new-test-password' };

  it('trả về tài khoản đang hoạt động kèm nhà cung cấp xác thực và từ chối tài khoản bị vô hiệu hóa trước khi ghi tùy chọn', async () => {
    const { account, query } = setup({ AUTH_PROVIDER: 'cognito' });
    query.mockResolvedValueOnce({ rows: [profile] }).mockResolvedValueOnce({ rows: [] });
    await expect(account.get(actor.sub)).resolves.toEqual({ ...profile, authProvider: 'cognito' });
    await expect(account.preferences(actor.sub, preferences)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(query.mock.calls).toEqual([
      [expect.stringContaining('WHERE u.id=$1 AND u.is_active'), [actor.sub]],
      [expect.stringContaining('WHERE u.id=$1 AND u.is_active'), [actor.sub]],
    ]);
  });

  it('upsert tường minh các tùy chọn false và true cho người dùng đã xác thực', async () => {
    const { account, query } = setup({ AUTH_PROVIDER: 'jwt' });
    query.mockResolvedValueOnce({ rows: [profile] });
    await expect(account.preferences(actor.sub, preferences)).resolves.toEqual(preferences);
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('ON CONFLICT(user_id)'), [
      actor.sub,
      false,
      true,
      false,
    ]);
  });

  it.each([undefined, '+84901234567'])(
    'cập nhật hồ sơ và đồng bộ cài đặt số điện thoại liên kết (%s)',
    async (phone) => {
      const { account, query, write } = setup({ AUTH_PROVIDER: 'jwt' });
      write.mockResolvedValueOnce({ rows: [{ id: actor.sub }] });
      query.mockResolvedValueOnce({ rows: [{ ...profile, phone: phone ?? null }] });
      await expect(account.profile(actor.sub, { fullName: ' Caregiver ', phone })).resolves.toEqual(
        {
          ...profile,
          phone: phone ?? null,
          authProvider: 'jwt',
        },
      );
      expect(write).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining('WHERE id=$1 AND is_active'),
        [actor.sub, 'Caregiver', phone ?? null],
      );
      expect(write).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining(
          phone ? 'UPDATE user_phone_alert_settings' : 'DELETE FROM user_phone_alert_settings',
        ),
        phone ? [actor.sub, phone] : [actor.sub],
      );
    },
  );

  it('từ chối tên hồ sơ trống và ngăn ghi vào cài đặt số điện thoại của người dùng không hoạt động', async () => {
    const { account, write, transaction } = setup();
    await expect(account.profile(actor.sub, { fullName: ' ' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(transaction).not.toHaveBeenCalled();
    await expect(account.profile(actor.sub, { fullName: 'Caregiver' })).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('từ chối đổi mật khẩu cục bộ với tài khoản Cognito và từ chối dùng lại mật khẩu cũ với tài khoản JWT', async () => {
    const cognito = setup({ AUTH_PROVIDER: 'cognito' });
    await expect(cognito.account.password(actor.sub, passwords)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(cognito.transaction).not.toHaveBeenCalled();
    const jwt = setup({ AUTH_PROVIDER: 'jwt' });
    await expect(
      jwt.account.password(actor.sub, {
        ...passwords,
        newPassword: passwords.currentPassword,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(jwt.transaction).not.toHaveBeenCalled();
  });

  it('từ chối mật khẩu hiện tại bị thiếu hoặc không đúng trước khi đổi mã băm hay thu hồi phiên đăng nhập', async () => {
    const { account, write } = setup({ AUTH_PROVIDER: 'jwt' });
    write.mockResolvedValueOnce({ rows: [{ password_hash: null }] }).mockResolvedValueOnce({
      rows: [{ password_hash: await hash('different-password') }],
    });
    await expect(account.password(actor.sub, passwords)).rejects.toThrow(
      'Mật khẩu hiện tại không đúng.',
    );
    await expect(account.password(actor.sub, passwords)).rejects.toThrow(
      'Mật khẩu hiện tại không đúng.',
    );
    expect(write.mock.calls).toEqual([
      [expect.stringContaining('AND is_active FOR UPDATE'), [actor.sub]],
      [expect.stringContaining('AND is_active FOR UPDATE'), [actor.sub]],
    ]);
  });

  it('thay thế mã băm mật khẩu cục bộ, thu hồi refresh token và ghi audit log trong cùng transaction', async () => {
    const { account, write, transaction } = setup({ AUTH_PROVIDER: 'jwt' });
    write.mockResolvedValueOnce({
      rows: [{ password_hash: await hash(passwords.currentPassword) }],
    });

    await expect(account.password(actor.sub, passwords)).resolves.toEqual({ saved: true });
    expect(transaction).toHaveBeenCalledTimes(1);
    const newHash = write.mock.calls[1][1][1] as string;
    await expect(verify(newHash, passwords.newPassword)).resolves.toBe(true);
    expect(write).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('UPDATE users SET password_hash=$2'),
      [actor.sub, newHash],
    );
    expect(write).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining('DELETE FROM auth_refresh_tokens'),
      [actor.sub],
    );
    expect(write).toHaveBeenNthCalledWith(4, expect.stringContaining("'PASSWORD_CHANGED'"), [
      actor.sub,
    ]);
  });
});
