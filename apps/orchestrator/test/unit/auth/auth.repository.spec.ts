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
  it('ánh xạ tài khoản lưu trữ và trả về null khi tìm theo email không có kết quả', async () => {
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

  it('chỉ xóa khóa đã hết hạn và tăng bộ đếm thất bại đúng cho tài khoản mục tiêu', async () => {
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

  it('ghi trạng thái khóa tài khoản và sự kiện audit trong cùng một transaction', async () => {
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

  it('đặt lại số lần đăng nhập thất bại và trả về thời điểm đăng nhập sau khi audit commit', async () => {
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

  it('rollback audit đăng nhập nếu không thể lưu thời điểm đăng nhập của tài khoản', async () => {
    const { transactionQuery, release, repository } = fixture();
    transactionQuery.mockResolvedValue({ rows: [] });

    await expect(repository.recordSuccessfulLogin(ID, CONTEXT)).rejects.toThrow();
    expect(transactionQuery).toHaveBeenLastCalledWith('ROLLBACK');
    expect(transactionQuery).not.toHaveBeenCalledWith('COMMIT');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('chỉ tải và ánh xạ refresh token chưa thu hồi, còn hạn của người dùng đang hoạt động', async () => {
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

  it('không chèn token thay thế khi xoay vòng thua trong cuộc đua thu hồi (revoke race)', async () => {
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

  it('chèn mã băm thay thế và liên kết nguyên tử với token vừa bị thu hồi', async () => {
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

  it('rollback thao tác thu hồi nếu chèn token thay thế thất bại', async () => {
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

  it('lưu mã băm refresh token và giới hạn phạm vi thu hồi theo ID tài khoản khi có tham số', async () => {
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
