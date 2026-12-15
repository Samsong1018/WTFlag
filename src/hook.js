import net from 'node:net';
import { existsSync } from 'node:fs';
import { explain, renderBlocked, renderConfigError, resolveRealCommands } from './explain.js';
import { SOCKET_PATH } from './ipc.js';
import { isWindows } from './platform.js';
import { matchesPattern } from './config.js';
import { getEffectiveConfig } from './project-config.js';
import { BUILTIN } from './profiles.js';
import { checkDanger } from './danger.js';
import { appendLog } from './log.js';
import { scanForSecrets, isGitCommit, isGitPush, renderSecretsBlocked, renderSecretsWarning, renderSecretScanSkipped } from './secrets.js';

export async function runHook({ dryRun = false } = {}) {
  const isDryRun = dryRun || process.env.WTFLAG_DRY_RUN === '1';
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    process.stdout.write(raw);
    return;
  }

  const command = data?.tool_input?.command;

  if (command) {
    let config;
    try {
      config = getEffectiveConfig(process.cwd());
    } catch (err) {
      // Fail CLOSED, not open: a corrupted/unreadable config must never silently disable
      // blocking. Fall back to the shipped 'safe' builtin profile (dd/mkfs/fdisk/parted +
      // rm -rf/force-push/curl-pipe-bash patterns) instead of an empty ruleset, and make
      // the failure loud — same visual treatment as a BLOCKED command, not a dim stderr line.
      const safe = BUILTIN.safe;
      config = {
        mutelist: new Set((safe.muted ?? []).map(c => c.toLowerCase())),
        blocklist: new Set((safe.blocked ?? []).map(c => c.toLowerCase())),
        blockPatterns: [...(safe.blockPatterns ?? [])],
      };
      const box = renderConfigError(`wtflag: config error — ${err.message}`, command);
      process.stderr.write('\n' + box + '\n\n');
      sendToWatcher(box);
      try {
        appendLog({ command, cwd: process.cwd(), blocked: false, configError: err.message, danger: [] });
      } catch {}
    }

    // 1. Block by command name — resolves through sudo, path/backslash forms, and known
    // wrapper/indirection commands (bash -c, xargs, find -exec, nohup, env, command, …)
    // so the block list can't be trivially bypassed by wrapping the real command.
    try {
      const names = resolveRealCommands(command);
      const hit = names.find(n => config.blocklist.has(n));
      if (hit) {
        const box = renderBlocked(hit, command, false);
        process.stderr.write('\n' + box + '\n\n');
        sendToWatcher(box);
        appendLog({ command, cwd: process.cwd(), blocked: true, blockedBy: hit, blockedType: 'command', danger: [] });
        process.exit(2);
      }
    } catch {
      // Never block Claude Code due to wtflag errors
    }

    // 2. Block by pattern
    try {
      const hit = config.blockPatterns.find(p => matchesPattern(p, command));
      if (hit) {
        const box = renderBlocked(hit, command, true);
        process.stderr.write('\n' + box + '\n\n');
        sendToWatcher(box);
        appendLog({ command, cwd: process.cwd(), blocked: true, blockedBy: hit, blockedType: 'pattern', danger: [] });
        process.exit(2);
      }
    } catch {
      // Never block Claude Code due to wtflag errors
    }

    // 3. Secret scan — block git push if secrets found, warn on git commit.
    // If the scan couldn't determine what's actually new (no upstream/origin/remote
    // resolved), that must be surfaced loudly, not treated as "no secrets found".
    let secretFindings = [];
    let secretScanSkipped = false;
    let secretScanSkippedReason = null;
    try {
      if (isGitCommit(command) || isGitPush(command)) {
        const result = scanForSecrets(command, process.cwd());
        secretFindings = result.findings;
        secretScanSkipped = result.skipped;
        secretScanSkippedReason = result.reason ?? null;

        if (secretFindings.length > 0 && isGitPush(command)) {
          const box = renderSecretsBlocked(secretFindings);
          process.stderr.write('\n' + box + '\n\n');
          sendToWatcher(box);
          appendLog({ command, cwd: process.cwd(), blocked: true, blockedBy: 'secrets', blockedType: 'secrets', secretsFound: secretFindings.map(({ file, line, type }) => ({ file, line, type })), danger: [] });
          process.exit(2);
        }

        if (secretScanSkipped && isGitPush(command)) {
          const box = renderSecretScanSkipped(secretScanSkippedReason);
          process.stderr.write('\n' + box + '\n\n');
          sendToWatcher(box);
          appendLog({ command, cwd: process.cwd(), blocked: false, blockedBy: null, secretScanSkipped: true, danger: [] });
        }
      }
    } catch {
      // Never block Claude Code due to secret scan errors
    }

    // 4. Explain (skips muted segments)
    try {
      const output = explain(command, { mutelist: config.mutelist });
      if (output) {
        process.stderr.write('\n' + output + '\n\n');
        sendToWatcher(output);
      }
    } catch {
      // Never block Claude Code due to explainer errors
    }

    // 5. Secrets warning for git commit (shown after explain so it's prominent at the bottom)
    if (secretFindings.length > 0) {
      try {
        const box = renderSecretsWarning(secretFindings);
        process.stderr.write('\n' + box + '\n\n');
        sendToWatcher(box);
      } catch {}
    }

    // 6. Dry-run — show explanation then block execution
    if (isDryRun) {
      const msg = '[wtflag] Dry-run mode is active — command blocked. Unset WTFLAG_DRY_RUN to allow.\n';
      process.stderr.write(msg);
      try {
        appendLog({ command, cwd: process.cwd(), blocked: true, blockedBy: 'dry-run', blockedType: 'dry-run', danger: [] });
      } catch {}
      process.exit(2);
    }

    // 7. Audit log
    try {
      const dangers = checkDanger(command);
      appendLog({
        command,
        cwd: process.cwd(),
        blocked: false,
        danger: dangers.map(d => d.message),
        dangerLevel: dangers[0]?.level ?? null,
        ...(secretFindings.length > 0 && { secretsFound: secretFindings.map(({ file, line, type }) => ({ file, line, type })) }),
      });
    } catch {}
  }

  process.stdout.write(JSON.stringify(data));
}

function sendToWatcher(output) {
  // On Windows, named pipes can't be checked with existsSync — just try to connect.
  // Wrap in try/catch because createConnection can throw synchronously on Windows
  // if the pipe doesn't exist before the error handler is attached.
  if (!isWindows && !existsSync(SOCKET_PATH)) return;
  try {
    const socket = net.createConnection(SOCKET_PATH);
    const timer = setTimeout(() => socket.destroy(), 300);
    socket.on('connect', () => { clearTimeout(timer); socket.end(output); });
    socket.on('error', () => clearTimeout(timer));
  } catch {
    // Watcher not running — silently skip
  }
}
