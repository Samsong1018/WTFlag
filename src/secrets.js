import { execSync } from 'node:child_process';
import { Chalk } from 'chalk';

const chalk = new Chalk({ level: 3 });

// For assignment-style rules (Generic API key, Secret or token assignment, Password
// assignment) the value may optionally be wrapped in quotes — plain `.env`-style
// unquoted assignments (`API_KEY=abc123...`) are one of the most common real leak
// shapes and were previously invisible to these rules. When the value is NOT quoted,
// `validateAssignmentValue()` below applies extra guardrails (no dots, must contain a
// digit) to avoid flagging ordinary unquoted code like `const x = process.env.API_KEY;`
// or `this.password = hashedPassword;` — see validateAssignmentValue() for details.
function isPlausibleUnquotedSecret(value) {
  // Dotted values are almost always property/method access chains
  // (process.env.X, os.environ.get, config.apiKey, ...), not literal secret values.
  if (value.includes('.')) return false;
  // Real secrets/tokens are near-certain to contain at least one digit (random
  // alphanumeric generation). Bare identifier names assigned to a keyword variable
  // (e.g. `password = hashedPassword`) usually don't — this is a heuristic, not a
  // guarantee, but it substantially cuts false positives from variable-to-variable
  // assignments once the quote requirement is relaxed.
  return /[0-9]/.test(value);
}

function validateAssignmentValue(m) {
  const quote = m[1];
  const value = m[2];
  if (quote) return true; // quoted values keep the original (already-shipped) behavior
  return isPlausibleUnquotedSecret(value);
}

const PATTERNS = [
  { name: 'AWS Access Key ID',           re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'AWS Secret Access Key',       re: /(?:aws[_-]?secret[_-]?(?:access[_-]?)?key)\s*[=:]\s*['"]?[A-Za-z0-9/+=]{40}/i },
  { name: 'GitHub Personal Access Token', re: /\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{36}\b|github_pat_[A-Za-z0-9_]{59}/ },
  { name: 'Anthropic API Key',           re: /\bsk-ant-[A-Za-z0-9_-]{32,}\b/ },
  { name: 'OpenAI API Key',              re: /\bsk-(?!ant)[A-Za-z0-9_-]{32,}\b/ },
  { name: 'Stripe Secret Key',           re: /\bsk_live_[0-9a-zA-Z]{24,}\b/ },
  { name: 'Stripe Restricted Key',       re: /\brk_live_[0-9a-zA-Z]{24,}\b/ },
  { name: 'SendGrid API Key',            re: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/ },
  { name: 'Slack Token',                 re: /\bxox[bpoa]-[0-9A-Za-z-]{10,}\b/ },
  { name: 'Slack Webhook URL',           re: /https:\/\/hooks\.slack\.com\/services\/T[A-Za-z0-9_]+\/B[A-Za-z0-9_]+\/[A-Za-z0-9_]+/ },
  { name: 'Database URL with credentials', re: /(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|amqp|rabbitmq):\/\/[^:@\s]+:[^@\s]{6,}@/ },
  { name: 'Private key',                 re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/ },
  { name: 'Google API Key',              re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'JWT',                         re: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/ },
  { name: 'npm token',                   re: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { name: 'Generic API key',             re: /(?:api[_-]?key|apikey)\s*[=:]\s*(['"]?)([A-Za-z0-9_.\\-]{20,})\1/i, validate: validateAssignmentValue },
  { name: 'Secret or token assignment',  re: /(?<![a-zA-Z0-9])(?:secret|private_key)\s*[=:]\s*(['"]?)([A-Za-z0-9_.\\-]{20,})\1/i, validate: validateAssignmentValue },
  { name: 'Password assignment',         re: /(?<![a-zA-Z0-9])(?:password|passwd)\s*[=:]\s*(['"]?)([^\s'"]{8,})\1/i, validate: validateAssignmentValue },
];

const SKIP_FILENAMES = new Set([
  '.env.example', '.env.sample', '.env.template', '.env.test', '.env.ci',
]);

// Directory segments that indicate test/fixture content
const SKIP_DIR_SEGMENTS = new Set([
  'test', 'tests', 'spec', 'specs', '__tests__', '__mocks__', 'fixtures', '__fixtures__', 'mocks',
]);

function isSkipped(filename) {
  if (!filename) return false;
  const parts = filename.split('/');
  const base = parts[parts.length - 1];
  if (SKIP_FILENAMES.has(base)) return true;
  if (/\.lock$/.test(base)) return true;
  // Skip test files by name pattern
  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(base)) return true;
  // Skip files inside test/spec/fixture directories
  if (parts.some(p => SKIP_DIR_SEGMENTS.has(p.toLowerCase()))) return true;
  return false;
}

function redact(value) {
  if (value.length <= 8) return '***';
  return value.slice(0, 6) + '***';
}

export function parseDiff(diffText) {
  const findings = [];
  let file = null;
  let lineNum = 0;

  for (const line of diffText.split('\n')) {
    if (line.startsWith('+++ b/')) {
      file = line.slice(6).trim();
      lineNum = 0;
      continue;
    }
    if (line.startsWith('--- ') || line.startsWith('+++ ')) continue;

    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      lineNum = parseInt(hunk[1], 10) - 1;
      continue;
    }

    if (line.startsWith('+')) {
      lineNum++;
      if (isSkipped(file)) continue;
      const content = line.slice(1);
      for (const { name, re, validate } of PATTERNS) {
        const m = re.exec(content);
        if (m && (!validate || validate(m))) {
          findings.push({ file, line: lineNum, type: name, redacted: redact(m[0]) });
          break;
        }
      }
    } else if (!line.startsWith('-')) {
      lineNum++;
    }
  }

  return findings;
}

// Returns { ok, output } instead of swallowing failure into an indistinguishable ''.
// This matters for the push comparison-base search below: `git log @{u}..HEAD` can
// legitimately succeed with EMPTY output (branch is up to date, nothing new to push) —
// that must not be conflated with the command FAILING (no upstream/ref configured at
// all), which is what previously caused H1 (silent no-op secret scan on push).
function runGit(args, cwd) {
  try {
    const output = execSync(`git ${args}`, {
      cwd,
      encoding: 'utf8',
      timeout: 8000,
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 10 * 1024 * 1024,
    });
    return { ok: true, output };
  } catch {
    return { ok: false, output: '' };
  }
}

function listRemotes(cwd) {
  const { ok, output } = runGit('remote', cwd);
  if (!ok) return [];
  return output.split('\n').map(r => r.trim()).filter(Boolean);
}

export const NO_COMPARISON_BASE_WARNING =
  "could not determine what's new — secret scan skipped, review manually before pushing";

// Determines the diff of commits that `git push` would actually send, trying
// progressively broader fallbacks before giving up. Returns:
//   { findings, skipped: false }              — diff resolved (possibly empty, i.e. nothing new)
//   { findings: [], skipped: true, reason }    — no comparison base could be determined at all
function scanPushDiff(cwd) {
  // 1. Configured upstream tracking branch (the common case).
  let res = runGit('log @{u}..HEAD -p --no-merges', cwd);
  if (res.ok) return { findings: parseDiff(res.output), skipped: false };

  // 2. Explicit origin/HEAD (no upstream set, but 'origin' exists and has been fetched).
  res = runGit('log origin/HEAD..HEAD -p --no-merges', cwd);
  if (res.ok) return { findings: parseDiff(res.output), skipped: false };

  // 3. Any other configured remote (upstream, github, gitlab, ...) — try its HEAD, then
  // common default branch names, in case the remote-tracking HEAD ref isn't set locally.
  const remotes = listRemotes(cwd);
  for (const remote of remotes) {
    for (const ref of [`${remote}/HEAD`, `${remote}/main`, `${remote}/master`]) {
      const remoteRes = runGit(`log ${ref}..HEAD -p --no-merges`, cwd);
      if (remoteRes.ok) return { findings: parseDiff(remoteRes.output), skipped: false };
    }
  }

  // 4. Genuinely no remote configured at all — likely a first push. Scan the entire
  // local history that would be sent, rather than silently treating it as empty.
  if (remotes.length === 0) {
    const historyRes = runGit('log HEAD -p --no-merges', cwd);
    if (historyRes.ok) return { findings: parseDiff(historyRes.output), skipped: false };
  }

  // 5. Nothing worked — don't stay silent. Surface this loudly so the caller can warn.
  return { findings: [], skipped: true, reason: NO_COMPARISON_BASE_WARNING };
}

export function isGitCommit(cmd) {
  return /\bgit\s+commit\b/.test(cmd);
}

export function isGitPush(cmd) {
  return /\bgit\s+push\b/.test(cmd);
}

// Returns { findings, skipped, reason? }. `skipped: true` means the scan could not run
// at all (no comparison base found) — callers MUST surface this to the user rather than
// treating it the same as `findings: []` (which means the scan ran and found nothing).
export function scanForSecrets(command, cwd) {
  try {
    if (isGitCommit(command)) {
      const { output } = runGit('diff --cached', cwd);
      return { findings: output ? parseDiff(output) : [], skipped: false };
    }
    if (isGitPush(command)) {
      return scanPushDiff(cwd);
    }
    return { findings: [], skipped: false };
  } catch {
    return { findings: [], skipped: false };
  }
}

export function renderSecretScanSkipped(reason) {
  const W = Math.max(Math.min((process.stdout.columns ?? 80) - 4, 110), 58);
  const dim = chalk.dim;
  const label = ' SECRET SCAN SKIPPED ';
  const lines = [];
  lines.push(dim('┌') + chalk.bgYellow.black.bold(label) + dim('─'.repeat(W + 1 - label.length) + '┐'));
  lines.push(dim('│ ') + chalk.yellow.bold(reason ?? NO_COMPARISON_BASE_WARNING));
  lines.push(dim('│'));
  lines.push(dim('│ ') + chalk.dim('wtflag could not find a base to diff against (no upstream, no'));
  lines.push(dim('│ ') + chalk.dim('origin, and no other remote resolved). The push was NOT scanned'));
  lines.push(dim('│ ') + chalk.dim('for secrets — review the commits manually before pushing.'));
  lines.push(dim('└' + '─'.repeat(W + 1) + '┘'));
  return lines.join('\n');
}

export function renderSecretsBlocked(findings) {
  const W = Math.max(Math.min((process.stdout.columns ?? 80) - 4, 110), 58);
  const dim = chalk.dim;
  const label = ' SECRETS DETECTED — PUSH BLOCKED ';
  const lines = [];
  lines.push(dim('┌') + chalk.bgRed.white.bold(label) + dim('─'.repeat(W + 1 - label.length) + '┐'));
  lines.push(dim('│ ') + chalk.red.bold(`${findings.length} potential secret${findings.length !== 1 ? 's' : ''} found in commits — push blocked`));
  lines.push(dim('│'));
  for (const { file, line, type, redacted } of findings) {
    lines.push(dim('│ ') + chalk.red('✖ ') + chalk.bold(type));
    if (file) lines.push(dim('│   ') + chalk.dim(`${file}:${line}`) + chalk.dim(` (${redacted}…)`));
  }
  lines.push(dim('│'));
  lines.push(dim('│ ') + chalk.dim('Move secrets to environment variables or a secrets manager.'));
  lines.push(dim('│ ') + chalk.dim('To rewrite history: git rebase -i, or use BFG Repo Cleaner.'));
  lines.push(dim('└' + '─'.repeat(W + 1) + '┘'));
  return lines.join('\n');
}

export function renderSecretsWarning(findings) {
  const W = Math.max(Math.min((process.stdout.columns ?? 80) - 4, 110), 58);
  const dim = chalk.dim;
  const label = ' SECRET SCAN ';
  const lines = [];
  lines.push(dim('┌') + chalk.bgYellow.black.bold(label) + dim('─'.repeat(W + 1 - label.length) + '┐'));
  lines.push(dim('│ ') + chalk.yellow.bold(`${findings.length} potential secret${findings.length !== 1 ? 's' : ''} found in staged changes`));
  lines.push(dim('│'));
  for (const { file, line, type, redacted } of findings) {
    lines.push(dim('│ ') + chalk.yellow('⚠ ') + chalk.bold(type));
    if (file) lines.push(dim('│   ') + chalk.dim(`${file}:${line}`) + chalk.dim(` (${redacted}…)`));
  }
  lines.push(dim('│'));
  lines.push(dim('│ ') + chalk.dim('Commit will proceed. Remove secrets before pushing to a remote.'));
  lines.push(dim('└' + '─'.repeat(W + 1) + '┘'));
  return lines.join('\n');
}
