import {
  BadRequestException,
  ForbiddenException,
  ValidationPipe,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { HEADERS_METADATA } from '@nestjs/common/constants';
import type { AuthenticatedRequest } from '../../../src/auth/jwt-auth.guard';
import { RolesGuard } from '../../../src/auth/roles.guard';
import type { AccountService } from '../../../src/household/account.service';
import { HouseholdAiModulesController } from '../../../src/household/household-ai-modules.controller';
import type { HouseholdAiModulesService } from '../../../src/household/household-ai-modules.service';
import type { HouseholdMembersService } from '../../../src/household/household-members.service';
import type { HouseholdRulesService } from '../../../src/household/household-rules.service';
import {
  AccountController,
  HouseholdController,
} from '../../../src/household/household.controller';
import {
  EmergencyContactDto,
  HouseholdAiModulesDto,
  ProfileDto,
  UpdateCameraGrantsDto,
} from '../../../src/household/household.dto';
import type { HouseholdService } from '../../../src/household/household.service';

const actor = {
  sub: '11111111-1111-4111-8111-111111111111',
  email: 'caregiver@example.test',
  role: 'CAREGIVER' as const,
  tokenType: 'access' as const,
  jti: 'access-1',
};
const request = { auth: actor } as AuthenticatedRequest;
const flags = { m1Face: false, m2aFall: true, m3Fire: false, m4Zone: true, m5Wellness: false };

describe('Ranh giới controller của module AI household', () => {
  it('yêu cầu Caregiver và gắn cả hai route cài đặt AI không lưu cache vào actor của request', async () => {
    const service = {
      get: jest.fn().mockResolvedValue(flags),
      update: jest.fn().mockResolvedValue(flags),
    };
    const controller = new HouseholdAiModulesController(
      service as unknown as HouseholdAiModulesService,
    );
    const guard = new RolesGuard(new Reflector());
    for (const handler of [controller.get, controller.update]) {
      const context = (auth?: AuthenticatedRequest['auth']): ExecutionContext =>
        ({
          getHandler: () => handler,
          getClass: () => HouseholdAiModulesController,
          switchToHttp: () => ({ getRequest: () => ({ auth }) }),
        }) as unknown as ExecutionContext;

      expect(guard.canActivate(context(actor))).toBe(true);
      expect(() => guard.canActivate(context({ ...actor, role: 'ADMIN' }))).toThrow(
        ForbiddenException,
      );
      expect(() => guard.canActivate(context({ ...actor, role: 'VIEWER' }))).toThrow(
        ForbiddenException,
      );
      expect(() => guard.canActivate(context())).toThrow(ForbiddenException);
      expect(Reflect.getMetadata(HEADERS_METADATA, handler)).toContainEqual({
        name: 'Cache-Control',
        value: 'no-store',
      });
    }
    await expect(controller.get(request)).resolves.toEqual(flags);
    await expect(controller.update(request, flags)).resolves.toEqual(flags);
    expect(service.get).toHaveBeenCalledWith(actor);
    expect(service.update).toHaveBeenCalledWith(actor, flags);
  });

  it('yêu cầu cả năm cài đặt AI phải là boolean và từ chối các trường ngoài hợp đồng API', async () => {
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    });
    const body = { type: 'body' as const, metatype: HouseholdAiModulesDto };
    const { m5Wellness, ...incomplete } = flags;
    await expect(pipe.transform(flags, body)).resolves.toEqual({ ...incomplete, m5Wellness });
    await expect(pipe.transform(incomplete, body)).rejects.toBeInstanceOf(BadRequestException);
    await expect(pipe.transform({ ...flags, m1Face: 'false' }, body)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(pipe.transform({ ...flags, ownerId: actor.sub }, body)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});

describe('Ranh giới controller của Household và Account', () => {
  it('chỉ cho phép Admin và Caregiver truy cập các thao tác household', () => {
    const guard = new RolesGuard(new Reflector());
    const context = (role: 'ADMIN' | 'CAREGIVER' | 'VIEWER') =>
      ({
        getHandler: () => HouseholdController.prototype.summary,
        getClass: () => HouseholdController,
        switchToHttp: () => ({ getRequest: () => ({ auth: { ...actor, role } }) }),
      }) as unknown as ExecutionContext;
    expect(guard.canActivate(context('ADMIN'))).toBe(true);
    expect(guard.canActivate(context('CAREGIVER'))).toBe(true);
    expect(() => guard.canActivate(context('VIEWER'))).toThrow(ForbiddenException);
  });

  it('gắn các thao tác đọc, cập nhật và xóa household vào actor đã xác thực và ID được yêu cầu', () => {
    const household = {
      summary: jest.fn(),
      contact: jest.fn(),
      removeContact: jest.fn(),
      settings: jest.fn(),
      createCamera: jest.fn(),
    };
    const members = { create: jest.fn(), grants: jest.fn(), remove: jest.fn() };
    const rules = { list: jest.fn(), save: jest.fn() };
    const controller = new HouseholdController(
      household as unknown as HouseholdService,
      members as unknown as HouseholdMembersService,
      rules as unknown as HouseholdRulesService,
    );
    const member = { email: 'viewer@example.test', fullName: 'Viewer' };
    const grants = { grants: [] };
    const contact = { name: 'Contact', phone: '+84901234567', priority: 1, isEnabled: true };
    const settings = { retentionDays: 14, storageQuotaGb: 40 };
    const rule = { tLow: 0.3, tHigh: 0.7, tWaitSeconds: 30, expectedVersion: 1 };

    controller.summary(request);
    controller.rulesList(request);
    controller.saveRule(request, 'FALL_DETECTED', rule);
    controller.createMember(request, member);
    controller.grants(request, 'viewer', grants);
    controller.removeMember(request, 'viewer');
    controller.contact(request, contact);
    controller.updateContact(request, 'selected-contact', contact);
    controller.removeContact(request, 'selected-contact');
    controller.settings(request, settings);
    controller.camera(request, { name: 'Hallway' });

    expect(household.summary).toHaveBeenCalledWith(actor);
    expect(rules.list).toHaveBeenCalledWith(actor);
    expect(rules.save).toHaveBeenCalledWith(actor, 'FALL_DETECTED', rule);
    expect(members.create).toHaveBeenCalledWith(actor, member);
    expect(members.grants).toHaveBeenCalledWith(actor, 'viewer', grants);
    expect(members.remove).toHaveBeenCalledWith(actor, 'viewer');
    expect(household.contact.mock.calls).toEqual([
      [actor, contact],
      [actor, contact, 'selected-contact'],
    ]);
    expect(household.removeContact).toHaveBeenCalledWith(actor, 'selected-contact');
    expect(household.settings).toHaveBeenCalledWith(actor, settings);
    expect(household.createCamera).toHaveBeenCalledWith(actor, 'Hallway');
  });

  it('gắn các thao tác cập nhật hồ sơ, tùy chọn và đổi mật khẩu vào tài khoản người gọi', () => {
    const account = {
      get: jest.fn(),
      profile: jest.fn(),
      preferences: jest.fn(),
      password: jest.fn(),
    };
    const controller = new AccountController(account as unknown as AccountService);
    const profile = { fullName: 'Caregiver' };
    const preferences = { soundAlerts: false, inAppAlerts: true, telegramAlerts: false };
    const password = { currentPassword: 'old-password', newPassword: 'new-password' };

    controller.get(request);
    controller.profile(request, profile);
    controller.preferences(request, preferences);
    controller.password(request, password);
    expect(account.get).toHaveBeenCalledWith(actor.sub);
    expect(account.profile).toHaveBeenCalledWith(actor.sub, profile);
    expect(account.preferences).toHaveBeenCalledWith(actor.sub, preferences);
    expect(account.password).toHaveBeenCalledWith(actor.sub, password);
  });
});

describe('Kiểm tra hợp lệ request cho Household', () => {
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });

  it('từ chối camera trùng lặp hoặc cờ quyền sai định dạng và cho phép xóa hết quyền', async () => {
    const body = { type: 'body' as const, metatype: UpdateCameraGrantsDto };
    const grant = { cameraId: actor.sub, canLive: true, canPlayback: false };
    await expect(pipe.transform({ grants: [grant] }, body)).resolves.toEqual({ grants: [grant] });
    await expect(pipe.transform({ grants: [] }, body)).resolves.toEqual({ grants: [] });
    await expect(pipe.transform({ grants: [grant, grant] }, body)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      pipe.transform({ grants: [{ ...grant, canPlayback: 'false' }] }, body),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('chuẩn hóa số điện thoại trong liên hệ và hồ sơ, đồng thời từ chối mức ưu tiên liên hệ không hợp lệ', async () => {
    const contactBody = { type: 'body' as const, metatype: EmergencyContactDto };
    const profileBody = { type: 'body' as const, metatype: ProfileDto };
    const contact = { name: 'Contact', phone: '0901 234 567', priority: 3, isEnabled: true };
    await expect(pipe.transform(contact, contactBody)).resolves.toEqual({
      ...contact,
      phone: '+84901234567',
    });
    await expect(
      pipe.transform(
        {
          fullName: 'Caregiver',
          phone: '0901 234 567',
        },
        profileBody,
      ),
    ).resolves.toEqual({ fullName: 'Caregiver', phone: '+84901234567' });
    await expect(pipe.transform({ ...contact, priority: 4 }, contactBody)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});
