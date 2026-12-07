import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { checkFileName, checkContentLines } from '../check-secrets.mjs';

const SCRIPT_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'check-secrets.mjs');

describe('check-secrets scanner', () => {
  it('cho phép chạy quét --all thành công trên repository hiện tại', () => {
    const res = spawnSync('node', [SCRIPT_PATH, '--all'], { encoding: 'utf8' });
    assert.equal(res.status, 0, `Quét thất bại: ${res.stderr || res.stdout}`);
    assert.match(res.stdout, /HOÀN TOÀN SẠCH/);
  });

  it('chặn file Postman environment/globals/dump thật nhưng cho phép collection và file example', () => {
    assert.ok(checkFileName('postman/environments/local.postman_environment.json'));
    assert.ok(checkFileName('staging.postman_environment.json'));
    assert.ok(checkFileName('postman/globals.postman_globals.json'));
    assert.ok(checkFileName('backup.postman_dump.json'));

    assert.equal(checkFileName('postman/environments/local.example.postman_environment.json'), null);
    assert.equal(checkFileName('postman/collections/auth.postman_collection.json'), null);
  });

  it('cho phép collection và environment mẫu dùng biến {{...}} hoặc giá trị rỗng', () => {
    const cleanCollectionLines = [
      { lineNumber: 1, line: '"key": "Authorization",' },
      { lineNumber: 2, line: '"value": "Bearer {{accessToken}}",' },
      { lineNumber: 3, line: '"key": "password",' },
      { lineNumber: 4, line: '"value": "{{testUserPassword}}",' },
      { lineNumber: 5, line: '"key": "Authorization",' },
      { lineNumber: 6, line: '"value": "Bearer local.invalid.signature",' },
    ];
    assert.deepEqual(
      checkContentLines(cleanCollectionLines, 'postman/collections/auth.postman_collection.json'),
      [],
    );

    const cleanEnvExampleLines = [
      { lineNumber: 1, line: '"key": "testUserPassword",' },
      { lineNumber: 2, line: '"value": "",' },
      { lineNumber: 3, line: '"key": "cognitoClientSecret",' },
      { lineNumber: 4, line: '"value": "<your-client-secret>",' },
    ];
    assert.deepEqual(
      checkContentLines(
        cleanEnvExampleLines,
        'postman/environments/local.example.postman_environment.json',
      ),
      [],
    );
  });

  it('phát hiện JWT, Bearer hardcode và mật khẩu thật trong file Postman', () => {
    const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.sIgNaTuReVaLuE123456';
    const jwtViolations = checkContentLines(
      [{ lineNumber: 10, line: `"value": "Bearer ${fakeJwt}"` }],
      'postman/collections/camera.postman_collection.json',
    );
    assert.ok(jwtViolations.length >= 1);

    const bearerViolations = checkContentLines(
      [{ lineNumber: 12, line: '"value": "Bearer realHardcodedTokenValue12345"' }],
      'postman/collections/camera.postman_collection.json',
    );
    assert.equal(bearerViolations.length, 1);

    const envPasswordViolations = checkContentLines(
      [
        { lineNumber: 5, line: '"key": "testUserPassword",' },
        { lineNumber: 6, line: '"value": "SuperSecretPass!99",' },
      ],
      'postman/environments/local.example.postman_environment.json',
    );
    assert.equal(envPasswordViolations.length, 1);
  });
});
