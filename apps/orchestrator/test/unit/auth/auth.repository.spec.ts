import type { Pool } from 'pg';
import { PostgresAuthRepository } from '../../../src/auth/auth.repository';
import { DatabaseService } from '../../../src/database/database.service';

const ID = '11111111-1111-4111-8111-111111111111';
const CURRENT_TOKEN_ID = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2026-12-06T02:00:00Z');
const LOCK_END = new Date('2026-12-06T02:15:00Z');
const USER = {
  id: ID,
  email: 'member@example.test',
  password_hash: 'password-hash',
  full_name: 'Test Member',
  role: 'CAREGIVER',
  is_active: true,
  failed_login_count: 3,
  locked_until: LOCK_END,
  last_login_at: NOW,
  created_at: new Date('2026-12-01T00:00:00Z'),
};
const CONTEXT = { ipAddress: '127.0.0.1', userAgent: 'Jest' };
const NEXT = {
  id: '33333333-3333-4333-8333-333333333333',
  userId: ID,
  tokenHash: 'next-token-digest',
  expiresAt: new Date('2026-12-13T02:00:00Z'),
};

function fixture(): {
  query: jest.Mock;
  transactionQuery: jest.Mock;
  release: jest.Mock;
  repository: PostgresAuthRepository;
} {
  const query = jest.fn();
  const transactionQuery = jest.fn();
  const release = jest.fn();
  const database = new DatabaseService({
    query,
    connect: jest.fn().mockResolvedValue({ query: transactionQuery, release }),
  } as unknown as Pool);
  return { query, transactionQuery, release, repository: new PostgresAuthRepository(database) };
}

describe('PostgresAuthRepository', () => {
  it('maps the stored account and returns null when an email lookup has no rows', async () => {
    const { query, repository } = fixture();
    query.mockResolvedValueOnce({ rows: [USER] }).mockResolvedValueOnce({ rows: [] });

    await expect(repository.findUserByEmail(USER.email)).resolves.toEqual({
      id: ID,
      email: USER.email,
      passwordHash: 'password-hash',
      fullName: 'Test Member',
      role: 'CAREGIVER',
      isActive: true,
      failedLoginCount: 3,
      lockedUntil: LOCK_END,
      lastLoginAt: NOW,
      createdAt: new Date('2026-12-01T00:00:00Z'),
    });
    await expect(repository.findUserByEmail('missing@example.test')).resolves.toBeNull();
    expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining('WHERE email = $1'), [
      USER.email,
    ]);
  });

  it('clears only expired locks and increments the failure counter for the intended account', async () => {
    const { query, repository } = fixture();
    query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ failed_login_count: 4 }] })
      .mockResolvedValueOnce({ rows: [] });

    await repository.clearExpiredLock(ID);
    await expect(repository.recordFailedLogin(ID)).resolves.toBe(4);
    await expect(repository.recordFailedLogin('unknown-user')).resolves.toBe(0);
    expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining('locked_until <= now()'), [
      ID,
    ]);
    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining('failed_login_count + 1'), [
      ID,
    ]);
  });

  it('writes a lock and its audit event in one transaction', async () => {
    const { transactionQuery, release, repository } = fixture();

    await repository.lockUser(ID, LOCK_END, CONTEXT);

    expect(transactionQuery).toHaveBeenNthCalledWith(1, 'BEGIN');
    expect(transactionQuery).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('SET locked_until = $2'),
      [ID, LOCK_END],
    );
    expect(transactionQuery).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining('INSERT INTO audit_logs'),
      [
        ID,
        'LOGIN_LOCKED',
        '127.0.0.1',
        '{"lockedUntil":"2026-12-06T02:15:00.000Z","userAgent":"Jest"}',
      ],
    );
    expect(transactionQuery).toHaveBeenNthCalledWith(4, 'COMMIT');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('resets login failures and returns the saved login timestamp after the audit commits', async () => {
    const { transactionQuery, repository } = fixture();
    transactionQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ last_login_at: NOW }] });

    await expect(repository.recordSuccessfulLogin(ID, CONTEXT)).resolves.toEqual(NOW);
    expect(transactionQuery).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('failed_login_count = 0, locked_until = NULL'),
      [ID],
    );
    expect(transactionQuery).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining('INSERT INTO audit_logs'),
      [ID, 'LOGIN_SUCCESS', CONTEXT.ipAddress, '{"userAgent":"Jest"}'],
    );
    expect(transactionQuery).toHaveBeenLastCalledWith('COMMIT');
  });

  it('rolls back the login audit if the account timestamp could not be saved', async () => {
    const { transactionQuery, release, repository } = fixture();
    transactionQuery.mockResolvedValue({ rows: [] });

    await expect(repository.recordSuccessfulLogin(ID, CONTEXT)).rejects.toThrow();
    expect(transactionQuery).toHaveBeenLastCalledWith('ROLLBACK');
    expect(transactionQuery).not.toHaveBeenCalledWith('COMMIT');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('loads and maps only an unrevoked, unexpired token belonging to an active user', async () => {
    const { query, repository } = fixture();
    query
      .mockResolvedValueOnce({
        rows: [
          {
            ...USER,
            token_id: CURRENT_TOKEN_ID,
            user_id: ID,
            token_hash: 'stored-digest',
            expires_at: LOCK_END,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });

    await expect(repository.findActiveRefreshToken('stored-digest')).resolves.toMatchObject({
      id: CURRENT_TOKEN_ID,
      userId: ID,
      tokenHash: 'stored-digest',
      expiresAt: LOCK_END,
      user: { id: ID, isActive: true, role: 'CAREGIVER' },
    });
    await expect(repository.findActiveRefreshToken('unavailable-digest')).resolves.toBeNull();
    const [sql, params] = query.mock.calls[0];
    expect(params).toEqual(['stored-digest']);
    expect(sql).toContain('rt.revoked_at IS NULL');
    expect(sql).toContain('rt.expires_at > now()');
    expect(sql).toContain('AND u.is_active');
  });

  it('does not insert a replacement when rotation loses the revoke race', async () => {
    const { transactionQuery, repository } = fixture();
    transactionQuery.mockResolvedValueOnce({}).mockResolvedValueOnce({ rowCount: 0 });

    await expect(repository.rotateRefreshToken(CURRENT_TOKEN_ID, NEXT)).resolves.toBe(false);
    expect(transactionQuery).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('WHERE id = $1 AND revoked_at IS NULL'),
      [CURRENT_TOKEN_ID],
    );
    expect(transactionQuery).toHaveBeenNthCalledWith(3, 'COMMIT');
    expect(transactionQuery).toHaveBeenCalledTimes(3);
  });

  it('inserts the replacement digest and links it atomically to the revoked token', async () => {
    const { transactionQuery, repository } = fixture();
    transactionQuery.mockResolvedValue({ rowCount: 1 });

    await expect(repository.rotateRefreshToken(CURRENT_TOKEN_ID, NEXT)).resolves.toBe(true);
    expect(transactionQuery).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining('INSERT INTO auth_refresh_tokens'),
      [NEXT.id, ID, NEXT.tokenHash, NEXT.expiresAt],
    );
    expect(transactionQuery).toHaveBeenNthCalledWith(
      4,
      expect.stringContaining('SET replaced_by_token_id = $2'),
      [CURRENT_TOKEN_ID, NEXT.id],
    );
    expect(transactionQuery).toHaveBeenLastCalledWith('COMMIT');
  });

  it('rolls back the revocation if the replacement insert fails', async () => {
    const { transactionQuery, release, repository } = fixture();
    const error = new Error('failed to insert replacement');
    transactionQuery
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ rowCount: 1 })
      .mockRejectedValueOnce(error);

    await expect(repository.rotateRefreshToken(CURRENT_TOKEN_ID, NEXT)).rejects.toBe(error);
    expect(transactionQuery).toHaveBeenLastCalledWith('ROLLBACK');
    expect(transactionQuery).not.toHaveBeenCalledWith('COMMIT');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('persists a refresh digest and optionally scopes revocation to the account id', async () => {
    const { query, repository } = fixture();

    await repository.saveRefreshToken(NEXT);
    await repository.revokeRefreshToken(NEXT.tokenHash, ID);
    await repository.revokeRefreshToken(NEXT.tokenHash);

    expect(query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('INSERT INTO auth_refresh_tokens'),
      [NEXT.id, ID, NEXT.tokenHash, NEXT.expiresAt],
    );
    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining('OR user_id = $2'), [
      NEXT.tokenHash,
      ID,
    ]);
    expect(query).toHaveBeenNthCalledWith(3, expect.stringContaining('OR user_id = $2'), [
      NEXT.tokenHash,
      null,
    ]);
  });
});
