import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { verify } from 'argon2';
import type { PoolClient } from 'pg';
import type { TokenClaims } from '../../../src/auth/auth.types';
import type { DatabaseService } from '../../../src/database/database.service';
import { HouseholdAccessService } from '../../../src/household/household-access.service';
import { HouseholdMembersService } from '../../../src/household/household-members.service';

const actor: TokenClaims = {
  sub: 'caregiver',
  email: 'caregiver@example.test',
  role: 'CAREGIVER',
  tokenType: 'access',
  jti: 'access-1',
};
const owner = 'household-root';
const member = { id: 'viewer', email: 'viewer@example.test', fullName: 'Viewer' };
const memberInput = { email: ' VIEWER@EXAMPLE.TEST ', fullName: ' Viewer ' };

function setup(settings: Record<string, string> = {}) {
  const query = jest.fn().mockResolvedValue({ rows: [{ owner }] });
  const write = jest.fn().mockResolvedValue({ rows: [] });
  const client = { query: write } as unknown as PoolClient;
  const transaction = jest.fn((work: (client: PoolClient) => Promise<unknown>) => work(client));
  const db = { query, transaction } as unknown as DatabaseService;
  const access = new HouseholdAccessService(db);
  const service = new HouseholdMembersService(db, access, new ConfigService(settings));
  return { access, service, query, write, transaction };
}

describe('HouseholdAccessService and HouseholdMembersService', () => {
  it('rejects absent authentication and Viewer claims before querying the household', async () => {
    const { access, query } = setup();
    await expect(access.manager()).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(access.manager({ ...actor, role: 'VIEWER' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(query).not.toHaveBeenCalled();
  });

  it('requires an active database manager even when the token claims Caregiver', async () => {
    const { service, query, transaction } = setup();
    query.mockResolvedValueOnce({ rows: [] });

    await expect(service.remove(actor, member.id)).rejects.toBeInstanceOf(ForbiddenException);
    expect(query).toHaveBeenCalledWith(expect.stringMatching(/id=\$1 AND is_active AND role IN/), [
      actor.sub,
    ]);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('rejects a blank member name or missing local password before beginning a transaction', async () => {
    const { service, transaction } = setup({ AUTH_PROVIDER: 'jwt' });
    await expect(service.create(actor, { ...memberInput, fullName: '  ' })).rejects.toThrow(
      'Tên thành viên không được để trống.',
    );
    await expect(service.create(actor, memberInput)).rejects.toThrow(
      'Vui lòng cấp mật khẩu ít nhất 10 ký tự cho Viewer.',
    );
    expect(transaction).not.toHaveBeenCalled();
  });

  it('inserts a local Viewer under the resolved household with an Argon2 hash and audit entry', async () => {
    const { service, write } = setup({ AUTH_PROVIDER: 'jwt' });
    const password = 'viewer-test-password';
    write.mockResolvedValueOnce({ rows: [member] });
    await expect(service.create(actor, { ...memberInput, password })).resolves.toEqual(member);
    expect(write).toHaveBeenNthCalledWith(1, expect.stringContaining("'VIEWER'"), [
      member.email,
      member.fullName,
      expect.any(String),
      null,
      null,
      null,
      owner,
    ]);
    const passwordHash = write.mock.calls[0][1][2] as string;
    expect(passwordHash).not.toBe(password);
    await expect(verify(passwordHash, password)).resolves.toBe(true);
    expect(write).toHaveBeenNthCalledWith(2, expect.stringContaining('INSERT INTO audit_logs'), [
      actor.sub,
      'HOUSEHOLD_MEMBER_CREATED',
      member.id,
      '{}',
    ]);
  });

  it('requires a Cognito subject and writes the normalized Cognito identity without a local hash', async () => {
    const { service, write, transaction } = setup({
      AUTH_PROVIDER: 'cognito',
      COGNITO_USER_POOL_ID: 'ap-southeast-1_TestPool',
    });
    await expect(service.create(actor, memberInput)).rejects.toBeInstanceOf(BadRequestException);
    expect(transaction).not.toHaveBeenCalled();

    write.mockResolvedValueOnce({ rows: [member] });
    await expect(
      service.create(actor, { ...memberInput, cognitoSub: 'viewer-subject' }),
    ).resolves.toEqual(member);
    expect(write).toHaveBeenNthCalledWith(1, expect.stringContaining('cognito_issuer'), [
      member.email,
      member.fullName,
      null,
      'viewer-subject',
      'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_TestPool',
      member.email,
      owner,
    ]);
  });

  it('converts duplicate identity to a conflict and propagates other write failures', async () => {
    const { service, write } = setup({ AUTH_PROVIDER: 'cognito', COGNITO_USER_POOL_ID: 'x_pool' });
    const input = { ...memberInput, cognitoSub: 'viewer-subject' };
    const dbError = new Error('write failed');
    write.mockRejectedValueOnce({ code: '23505' }).mockRejectedValueOnce(dbError);

    await expect(service.create(actor, input)).rejects.toBeInstanceOf(ConflictException);
    await expect(service.create(actor, input)).rejects.toBe(dbError);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('does not change grants for a missing, inactive or foreign Viewer', async () => {
    const { service, write } = setup();
    await expect(service.grants(actor, 'foreign-viewer', { grants: [] })).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(
      expect.stringMatching(/role='VIEWER' AND household_owner_id=\$2 AND is_active FOR UPDATE/),
      ['foreign-viewer', owner],
    );
  });

  it('rejects a camera outside the household before replacing existing grants', async () => {
    const { service, write } = setup();
    write.mockResolvedValueOnce({ rows: [{ id: member.id }] });
    const grants = [{ cameraId: 'foreign-camera', canLive: true, canPlayback: false }];

    await expect(service.grants(actor, member.id, { grants })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(write).toHaveBeenNthCalledWith(
      2,
      expect.stringMatching(/shares_camera_household\(\$2,d.owner_user_id\) FOR SHARE/),
      [['foreign-camera'], actor.sub],
    );
    expect(write).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      caseName: 'replace',
      grants: [{ cameraId: 'own-camera', canLive: true, canPlayback: false }],
    },
    { caseName: 'clear', grants: [] },
  ])(
    'locks a Viewer and can $caseName camera grants in one audited transaction',
    async ({ grants }) => {
      const { service, write, transaction } = setup();
      write.mockResolvedValueOnce({ rows: [{ id: member.id }] }).mockResolvedValueOnce({
        rows: grants.map(({ cameraId }) => ({ id: cameraId })),
      });

      await expect(service.grants(actor, member.id, { grants })).resolves.toEqual({ saved: true });
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenNthCalledWith(
        3,
        expect.stringContaining('DELETE FROM camera_access_grants'),
        [member.id],
      );
      expect(write.mock.calls.slice(3, -1).map(([, args]) => args)).toEqual(
        grants.map((grant) => [member.id, grant.cameraId, grant.canLive, grant.canPlayback]),
      );
      expect(write).toHaveBeenLastCalledWith(expect.stringContaining('INSERT INTO audit_logs'), [
        actor.sub,
        'HOUSEHOLD_CAMERA_GRANTS_UPDATED',
        member.id,
        JSON.stringify({ grants }),
      ]);
    },
  );

  it('deactivates only the locked household Viewer and clears grants, sessions and schedules', async () => {
    const { service, write, transaction } = setup();
    write.mockResolvedValueOnce({ rows: [{ id: member.id }] });
    await expect(service.remove(actor, member.id)).resolves.toBeUndefined();

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(write.mock.calls.slice(1, -1)).toEqual([
      [expect.stringContaining('DELETE FROM camera_access_grants'), [member.id]],
      [expect.stringContaining('UPDATE users SET is_active=FALSE'), [member.id]],
      [expect.stringContaining('DELETE FROM auth_refresh_tokens'), [member.id]],
      [expect.stringContaining('UPDATE wellness_schedules SET is_enabled=FALSE'), [member.id]],
    ]);
    expect(write).toHaveBeenLastCalledWith(expect.stringContaining('INSERT INTO audit_logs'), [
      actor.sub,
      'HOUSEHOLD_MEMBER_REMOVED',
      member.id,
      '{}',
    ]);
  });
});
