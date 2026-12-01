#!/usr/bin/env node
/**
 * Enforces diff coverage (>90% by default) on lines added or modified in a PR.
 *
 * Compares `git diff -U0 <base>...<head>` against LCOV reports produced by
 * Jest (`@cam/orchestrator`), Vitest (`@cam/web`), and pytest-cov (`ai-service`).
 *
 * Usage:
 *   node tools/scripts/check-diff-coverage.mjs --base origin/main --head HEAD
 *   node tools/scripts/check-diff-coverage.mjs --base <sha> --head <sha> --scope node
 *   node tools/scripts/check-diff-coverage.mjs --base <sha> --head <sha> --list-changed-scopes
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = resolve(join(dirname(fileURLToPath(import.meta.url)), '../..'));

export const COVERAGE_TARGETS = [
  {
    id: 'orchestrator',
    name: '@cam/orchestrator',
    sourceRoots: ['apps/orchestrator/src/'],
    extensions: ['.ts', '.js'],
    lcovPath: 'apps/orchestrator/coverage/lcov.info',
    basePrefix: 'apps/orchestrator/',
    ignorePatterns: [
      /\.(spec|test)\.(ts|js)$/,
      /\.d\.ts$/,
      /\.module\.ts$/,
      /\.types\.ts$/,
      /^apps\/orchestrator\/src\/main\.ts$/,
    ],
  },
  {
    id: 'web',
    name: '@cam/web',
    sourceRoots: ['apps/web/src/'],
    extensions: ['.ts', '.tsx', '.js', '.jsx'],
    lcovPath: 'apps/web/coverage/lcov.info',
    basePrefix: 'apps/web/',
    ignorePatterns: [
      /\.(spec|test)\.(ts|tsx|js|jsx)$/,
      /\.d\.ts$/,
      /\.types\.ts$/,
      /\/__tests__\//,
      /^apps\/web\/src\/types\//,
    ],
  },
  {
    id: 'ai',
    name: 'ai-service',
    sourceRoots: ['services/ai-service/app/'],
    extensions: ['.py'],
    lcovPath: 'services/ai-service/coverage.lcov',
    basePrefix: 'services/ai-service/',
    ignorePatterns: [/\/tests\//, /(?:^|\/)test_[^/]+\.py$/],
  },
];

export function normalizeRepoPath(filePath) {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Extracts added and modified 1-based line numbers per file from `git diff -U0`.
 * Pure deletions (`+start,0`) produce no lines and are ignored.
 */
export function parseGitDiffChangedLines(diffText) {
  const changed = new Map();
  let currentFile = null;

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith('+++ ')) {
      const target = rawLine.slice(4).trim();
      if (target === '/dev/null') {
        currentFile = null;
      } else {
        const cleaned = target.startsWith('b/') ? target.slice(2) : target;
        currentFile = normalizeRepoPath(cleaned);
        if (!changed.has(currentFile)) changed.set(currentFile, new Set());
      }
      continue;
    }

    if (!currentFile || !rawLine.startsWith('@@ ')) continue;
    const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(rawLine);
    if (!match) continue;

    const start = Number.parseInt(match[1], 10);
    const count = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
    if (count <= 0) continue;

    const lines = changed.get(currentFile);
    for (let line = start; line < start + count; line += 1) {
      lines.add(line);
    }
  }

  for (const [file, lines] of changed.entries()) {
    if (lines.size === 0) changed.delete(file);
  }
  return changed;
}

/**
 * Resolves an LCOV `SF:` path into a repo-relative POSIX path using `basePrefix`.
 */
export function resolveLcovFilePath(rawSfPath, basePrefix) {
  const normalized = normalizeRepoPath(rawSfPath.trim());
  const normalizedPrefix = normalizeRepoPath(basePrefix);

  if (normalized.startsWith(normalizedPrefix)) {
    return normalized;
  }

  const marker = `/${normalizedPrefix}`;
  const markerIndex = normalized.lastIndexOf(marker);
  if (markerIndex !== -1) {
    return normalized.slice(markerIndex + 1);
  }

  return `${normalizedPrefix}${normalized}`;
}

/**
 * Parses an LCOV report into a map of repo-relative file path -> Map<lineNumber, boolean>.
 */
export function parseLcov(lcovText, basePrefix) {
  const files = new Map();
  let currentLines = null;

  for (const rawLine of lcovText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('SF:')) {
      const repoPath = resolveLcovFilePath(line.slice(3), basePrefix);
      if (!files.has(repoPath)) files.set(repoPath, new Map());
      currentLines = files.get(repoPath);
      continue;
    }

    if (line === 'end_of_record') {
      currentLines = null;
      continue;
    }

    if (!currentLines || !line.startsWith('DA:')) continue;
    const parts = line.slice(3).split(',');
    const lineNum = Number.parseInt(parts[0], 10);
    const hits = Number.parseInt(parts[1], 10);
    if (!Number.isFinite(lineNum) || !Number.isFinite(hits)) continue;

    const prev = currentLines.get(lineNum) ?? false;
    currentLines.set(lineNum, prev || hits > 0);
  }

  return files;
}

export function isTargetSourceFile(filePath, target) {
  const normalized = normalizeRepoPath(filePath);
  const inRoot = target.sourceRoots.some((root) => normalized.startsWith(root));
  if (!inRoot) return false;
  const hasExt = target.extensions.some((ext) => normalized.endsWith(ext));
  if (!hasExt) return false;
  return !target.ignorePatterns.some((pattern) => pattern.test(normalized));
}

export function passesStrictThreshold(covered, total, threshold) {
  if (total === 0) return true;
  return covered * 100 > total * threshold;
}

/**
 * Groups consecutive line numbers into compact ranges (e.g. "12-15, 19").
 */
export function formatLineRanges(lineNumbers) {
  if (lineNumbers.length === 0) return '';
  const sorted = [...lineNumbers].sort((a, b) => a - b);
  const ranges = [];
  let start = sorted[0];
  let end = sorted[0];

  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i] === end + 1) {
      end = sorted[i];
    } else {
      ranges.push(start === end ? `${start}` : `${start}-${end}`);
      start = sorted[i];
      end = sorted[i];
    }
  }
  ranges.push(start === end ? `${start}` : `${start}-${end}`);
  return ranges.join(', ');
}

export function evaluateTargetDiffCoverage({ target, changedLinesByFile, lcovText, threshold }) {
  const changedFiles = [];
  for (const [filePath, changedLines] of changedLinesByFile.entries()) {
    if (isTargetSourceFile(filePath, target)) {
      changedFiles.push({ filePath, changedLines });
    }
  }

  if (changedFiles.length === 0) {
    return {
      id: target.id,
      name: target.name,
      status: 'skipped',
      totalLines: 0,
      coveredLines: 0,
      percentage: null,
      files: [],
      error: null,
    };
  }

  if (lcovText === null) {
    return {
      id: target.id,
      name: target.name,
      status: 'failed',
      totalLines: 0,
      coveredLines: 0,
      percentage: 0,
      files: [],
      error: `Missing LCOV report at ${target.lcovPath}. Run coverage tests for ${target.name}.`,
    };
  }

  const lcovMap = parseLcov(lcovText, target.basePrefix);
  let totalLines = 0;
  let coveredLines = 0;
  const fileResults = [];

  for (const { filePath, changedLines } of changedFiles) {
    const lineHits = lcovMap.get(filePath);
    if (!lineHits) {
      fileResults.push({
        filePath,
        totalLines: 0,
        coveredLines: 0,
        uncoveredLines: [],
        note: 'not in LCOV (type-only or uninstrumented)',
      });
      continue;
    }

    let fileTotal = 0;
    let fileCovered = 0;
    const uncoveredLines = [];

    for (const lineNum of changedLines) {
      if (!lineHits.has(lineNum)) continue;
      fileTotal += 1;
      if (lineHits.get(lineNum)) {
        fileCovered += 1;
      } else {
        uncoveredLines.push(lineNum);
      }
    }

    totalLines += fileTotal;
    coveredLines += fileCovered;
    if (fileTotal > 0) {
      fileResults.push({
        filePath,
        totalLines: fileTotal,
        coveredLines: fileCovered,
        uncoveredLines,
        note: null,
      });
    }
  }

  const passed = passesStrictThreshold(coveredLines, totalLines, threshold);
  const percentage = totalLines === 0 ? 100 : (coveredLines / totalLines) * 100;

  return {
    id: target.id,
    name: target.name,
    status: passed ? 'passed' : 'failed',
    totalLines,
    coveredLines,
    percentage,
    files: fileResults,
    error: passed
      ? null
      : `${target.name} diff coverage ${percentage.toFixed(2)}% (${coveredLines}/${totalLines}) is not strictly > ${threshold}%.`,
  };
}

export function selectTargets(scope) {
  if (scope === 'all') return COVERAGE_TARGETS;
  if (scope === 'node') return COVERAGE_TARGETS.filter((t) => t.id !== 'ai');
  const found = COVERAGE_TARGETS.filter((t) => t.id === scope);
  if (found.length === 0) {
    throw new Error(`Invalid --scope "${scope}". Expected one of: all, node, orchestrator, web, ai.`);
  }
  return found;
}

export function parseArgs(argv) {
  const options = {
    base: 'origin/main',
    head: 'HEAD',
    threshold: 90,
    scope: 'all',
    listChangedScopes: false,
    root: DEFAULT_ROOT,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--list-changed-scopes') {
      options.listChangedScopes = true;
      continue;
    }
    const next = argv[i + 1];
    if (!next) throw new Error(`Missing value for argument ${arg}`);
    if (arg === '--base') {
      options.base = next;
      i += 1;
    } else if (arg === '--head') {
      options.head = next;
      i += 1;
    } else if (arg === '--threshold') {
      options.threshold = Number(next);
      if (!Number.isFinite(options.threshold) || options.threshold < 0 || options.threshold >= 100) {
        throw new Error(`Invalid --threshold "${next}". Must be in [0, 100).`);
      }
      i += 1;
    } else if (arg === '--scope') {
      options.scope = next;
      i += 1;
    } else if (arg === '--root') {
      options.root = resolve(next);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function getGitDiffText(root, base, head) {
  return execFileSync(
    'git',
    ['-c', 'core.quotepath=false', 'diff', '--no-color', '-U0', `${base}...${head}`],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
}

function formatSummary(results, threshold) {
  const lines = [`Diff coverage gate (strict > ${threshold}% on changed executable lines):`];
  for (const r of results) {
    if (r.status === 'skipped') {
      lines.push(`- ${r.name}: SKIPPED (no changed source files)`);
      continue;
    }
    if (r.error && r.files.length === 0) {
      lines.push(`- ${r.name}: FAILED - ${r.error}`);
      continue;
    }
    const pctText = r.totalLines === 0 ? 'N/A (0 executable lines)' : `${r.percentage.toFixed(2)}%`;
    lines.push(
      `- ${r.name}: ${r.status.toUpperCase()} - ${pctText} (${r.coveredLines}/${r.totalLines} lines)`,
    );
    for (const f of r.files) {
      if (f.note) {
        lines.push(`  * ${f.filePath}: ${f.note}`);
        continue;
      }
      const filePct = ((f.coveredLines / f.totalLines) * 100).toFixed(2);
      const missing = f.uncoveredLines.length
        ? ` | uncovered lines: ${formatLineRanges(f.uncoveredLines)}`
        : '';
      lines.push(`  * ${f.filePath}: ${filePct}% (${f.coveredLines}/${f.totalLines})${missing}`);
    }
  }
  return lines.join('\n');
}

export function runCli(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  const targets = selectTargets(options.scope);
  const diffText = getGitDiffText(options.root, options.base, options.head);
  const changedLinesByFile = parseGitDiffChangedLines(diffText);

  if (options.listChangedScopes) {
    const activeIds = targets
      .filter((t) => [...changedLinesByFile.keys()].some((file) => isTargetSourceFile(file, t)))
      .map((t) => t.id);
    console.log(activeIds.join(','));
    return 0;
  }

  const results = targets.map((target) => {
    const fullLcovPath = join(options.root, target.lcovPath);
    const lcovText = existsSync(fullLcovPath) ? readFileSync(fullLcovPath, 'utf8') : null;
    return evaluateTargetDiffCoverage({
      target,
      changedLinesByFile,
      lcovText,
      threshold: options.threshold,
    });
  });

  console.log(formatSummary(results, options.threshold));
  const failed = results.some((r) => r.status === 'failed');
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runCli();
}
