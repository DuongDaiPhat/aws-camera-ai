import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  COVERAGE_TARGETS,
  evaluateTargetDiffCoverage,
  formatLineRanges,
  isTargetSourceFile,
  parseArgs,
  parseGitDiffChangedLines,
  parseLcov,
  passesStrictThreshold,
  selectTargets,
} from '../check-diff-coverage.mjs';

describe('check-diff-coverage', () => {
  it('parses added/modified lines and ignores deletions from git diff -U0', () => {
    const diff = [
      'diff --git a/apps/orchestrator/src/auth/auth.service.ts b/apps/orchestrator/src/auth/auth.service.ts',
      'index 1111111..2222222 100644',
      '--- a/apps/orchestrator/src/auth/auth.service.ts',
      '+++ b/apps/orchestrator/src/auth/auth.service.ts',
      '@@ -10,2 +10,3 @@ export class AuthService {',
      '+  line10();',
      '+  line11();',
      '+  line12();',
      '@@ -30,1 +31,0 @@ export class AuthService {',
      '-  removedOnly();',
      '@@ -40 +41 @@ export class AuthService {',
      '+  singleLine();',
      'diff --git a/apps/web/src/old.ts b/apps/web/src/old.ts',
      'deleted file mode 100644',
      '--- a/apps/web/src/old.ts',
      '+++ /dev/null',
      '@@ -1,3 +0,0 @@',
      '-export const old = 1;',
    ].join('\n');

    const changed = parseGitDiffChangedLines(diff);
    assert.deepEqual(
      [...changed.get('apps/orchestrator/src/auth/auth.service.ts')],
      [10, 11, 12, 41],
    );
    assert.equal(changed.has('apps/web/src/old.ts'), false);
  });

  it('normalizes Windows, POSIX, and absolute runner paths in LCOV reports', () => {
    const lcov = [
      'TN:',
      'SF:src\\auth\\auth.controller.ts',
      'DA:10,1',
      'DA:11,0',
      'end_of_record',
      'TN:',
      'SF:/home/runner/work/aws-camera-ai/aws-camera-ai/apps/orchestrator/src/auth/auth.controller.ts',
      'DA:11,2',
      'DA:12,0',
      'end_of_record',
    ].join('\n');

    const parsed = parseLcov(lcov, 'apps/orchestrator/');
    const hits = parsed.get('apps/orchestrator/src/auth/auth.controller.ts');
    assert.equal(hits.get(10), true);
    assert.equal(hits.get(11), true);
    assert.equal(hits.get(12), false);
  });

  it('filters source files per target and skips tests, modules, styles, and docs', () => {
    const [orch, web, ai] = COVERAGE_TARGETS;
    assert.equal(isTargetSourceFile('apps/orchestrator/src/auth/cognito.service.ts', orch), true);
    assert.equal(isTargetSourceFile('apps/orchestrator/src/auth/auth.module.ts', orch), false);
    assert.equal(isTargetSourceFile('apps/orchestrator/src/main.ts', orch), false);
    assert.equal(isTargetSourceFile('apps/orchestrator/test/auth.spec.ts', orch), false);

    assert.equal(isTargetSourceFile('apps/web/src/lib/cognito-login.ts', web), true);
    assert.equal(isTargetSourceFile('apps/web/src/app/login/LoginForm.spec.tsx', web), false);
    assert.equal(isTargetSourceFile('apps/web/src/app/login/login.module.css', web), false);
    assert.equal(isTargetSourceFile('apps/web/src/types/index.ts', web), false);

    assert.equal(isTargetSourceFile('services/ai-service/app/services/fall_tracker.py', ai), true);
    assert.equal(isTargetSourceFile('services/ai-service/tests/test_fall_tracker.py', ai), false);
  });

  it('enforces strictly > 90% threshold (90.00% fails, 91.00% passes)', () => {
    assert.equal(passesStrictThreshold(9, 10, 90), false);
    assert.equal(passesStrictThreshold(90, 100, 90), false);
    assert.equal(passesStrictThreshold(91, 100, 90), true);
    assert.equal(passesStrictThreshold(0, 0, 90), true);
  });

  it('evaluates target diff coverage, reports uncovered ranges, and fails closed on missing LCOV', () => {
    const [orch] = COVERAGE_TARGETS;
    const changedLinesByFile = new Map([
      [
        'apps/orchestrator/src/auth/cognito.service.ts',
        new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
      ],
    ]);

    const missingResult = evaluateTargetDiffCoverage({
      target: orch,
      changedLinesByFile,
      lcovText: null,
      threshold: 90,
    });
    assert.equal(missingResult.status, 'failed');
    assert.match(missingResult.error, /Missing LCOV report/);

    const lcovFail = [
      'SF:src/auth/cognito.service.ts',
      ...Array.from({ length: 9 }, (_, i) => `DA:${i + 1},1`),
      'DA:10,0',
      'end_of_record',
    ].join('\n');
    const failResult = evaluateTargetDiffCoverage({
      target: orch,
      changedLinesByFile,
      lcovText: lcovFail,
      threshold: 90,
    });
    assert.equal(failResult.status, 'failed');
    assert.equal(failResult.coveredLines, 9);
    assert.equal(failResult.totalLines, 10);
    assert.deepEqual(failResult.files[0].uncoveredLines, [10]);

    const lcovPass = [
      'SF:src/auth/cognito.service.ts',
      ...Array.from({ length: 10 }, (_, i) => `DA:${i + 1},1`),
      'end_of_record',
    ].join('\n');
    const passResult = evaluateTargetDiffCoverage({
      target: orch,
      changedLinesByFile,
      lcovText: lcovPass,
      threshold: 90,
    });
    assert.equal(passResult.status, 'passed');
    assert.equal(passResult.coveredLines, 10);
    assert.equal(passResult.totalLines, 10);
  });

  it('skips untouched targets and passes when only non-executable lines changed', () => {
    const [, web] = COVERAGE_TARGETS;
    const skipped = evaluateTargetDiffCoverage({
      target: web,
      changedLinesByFile: new Map([['docs/README.md', new Set([1, 2])]]),
      lcovText: null,
      threshold: 90,
    });
    assert.equal(skipped.status, 'skipped');

    const commentsOnly = evaluateTargetDiffCoverage({
      target: web,
      changedLinesByFile: new Map([['apps/web/src/lib/helper.ts', new Set([1, 2])]]),
      lcovText: 'SF:src/lib/helper.ts\nDA:10,1\nend_of_record\n',
      threshold: 90,
    });
    assert.equal(commentsOnly.status, 'passed');
    assert.equal(commentsOnly.totalLines, 0);
  });

  it('formats line ranges, selects scopes, and parses CLI args', () => {
    assert.equal(formatLineRanges([15, 10, 11, 12, 14]), '10-12, 14-15');
    assert.equal(selectTargets('node').length, 2);
    assert.equal(selectTargets('ai').length, 1);
    assert.throws(() => selectTargets('invalid'), /Invalid --scope/);

    const parsed = parseArgs(['--base', 'abc', '--head', 'def', '--threshold', '90', '--scope', 'ai']);
    assert.equal(parsed.base, 'abc');
    assert.equal(parsed.head, 'def');
    assert.equal(parsed.threshold, 90);
    assert.equal(parsed.scope, 'ai');
  });
});
