import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanForSecrets, NO_COMPARISON_BASE_WARNING } from '../src/secrets.js';

// Integration tests for H1: `scanForSecrets` on `git push` must not silently no-op when
// there's no upstream / no `origin` remote configured. These exercise real throwaway git
// repos rather than synthetic diff text, since the bug lives in how the comparison base
// is resolved (runGit / scanPushDiff), not in parseDiff itself.

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'wtflag-secrets-test-'));
  git(['init', '-q', '-b', 'main'], dir);
  git(['config', 'user.email', 'test@example.com'], dir);
  git(['config', 'user.name', 'Test'], dir);
  return dir;
}

function commit(dir, filename, content, message) {
  writeFileSync(join(dir, filename), content, 'utf8');
  git(['add', filename], dir);
  git(['commit', '-q', '-m', message], dir);
}

test('scanForSecrets(git push): no remote at all falls back to full history and finds a secret', () => {
  const dir = makeRepo();
  try {
    commit(dir, 'README.md', '# hello\n', 'initial commit');
    commit(dir, '.env', 'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE\n', 'add secret');

    const result = scanForSecrets('git push', dir);
    assert.equal(result.skipped, false, 'should not silently skip — should fall back to full history');
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].type, 'AWS Access Key ID');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scanForSecrets(git push): no remote at all, no secrets — clean result, not skipped', () => {
  const dir = makeRepo();
  try {
    commit(dir, 'README.md', '# hello\n', 'initial commit');
    const result = scanForSecrets('git push', dir);
    assert.equal(result.skipped, false);
    assert.deepEqual(result.findings, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scanForSecrets(git push): remote configured but never fetched (no ref resolves) — loud warning, not silent', () => {
  const dir = makeRepo();
  try {
    commit(dir, 'README.md', '# hello\n', 'initial commit');
    // A remote is configured (as if 'origin' or 'upstream'), but since it was never
    // fetched/pushed, none of origin/HEAD, <remote>/HEAD, <remote>/main, <remote>/master
    // exist as local refs — this must NOT be silently treated as "no findings".
    git(['remote', 'add', 'origin', 'https://example.invalid/does-not-exist.git'], dir);

    const result = scanForSecrets('git push', dir);
    assert.equal(result.skipped, true);
    assert.equal(result.reason, NO_COMPARISON_BASE_WARNING);
    assert.deepEqual(result.findings, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scanForSecrets(git push): non-origin remote name (e.g. "upstream") resolves via <remote>/<branch> fallback', () => {
  const bareDir = mkdtempSync(join(tmpdir(), 'wtflag-secrets-bare-'));
  const dir = makeRepo();
  try {
    git(['init', '-q', '--bare', '-b', 'main'], bareDir);
    git(['remote', 'add', 'upstream', bareDir], dir);

    commit(dir, 'README.md', '# hello\n', 'initial commit');
    git(['push', '-q', 'upstream', 'main'], dir); // no -u, so no @{u} tracking configured

    // New local commit (not pushed) containing a secret — this is what `git push` would send.
    commit(dir, 'config.js', 'const key = "AKIAIOSFODNN7EXAMPLE";\n', 'add config with secret');

    const result = scanForSecrets('git push', dir);
    assert.equal(result.skipped, false, 'should resolve via the upstream/main fallback, not skip');
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].type, 'AWS Access Key ID');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(bareDir, { recursive: true, force: true });
  }
});

test('scanForSecrets(git push): configured @{u} upstream tracking still works (regression guard)', () => {
  const bareDir = mkdtempSync(join(tmpdir(), 'wtflag-secrets-bare-'));
  const dir = makeRepo();
  try {
    git(['init', '-q', '--bare', '-b', 'main'], bareDir);
    git(['remote', 'add', 'origin', bareDir], dir);

    commit(dir, 'README.md', '# hello\n', 'initial commit');
    git(['push', '-q', '-u', 'origin', 'main'], dir); // sets up @{u} tracking

    commit(dir, 'config.js', 'const key = "AKIAIOSFODNN7EXAMPLE";\n', 'add config with secret');

    const result = scanForSecrets('git push', dir);
    assert.equal(result.skipped, false);
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].type, 'AWS Access Key ID');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(bareDir, { recursive: true, force: true });
  }
});
