import chalk from 'chalk';
import { getWaterFactors } from './config.js';
import {
  computeWaterUsage, formatWater, formatTokens, waterComparison, DEFAULT_FACTORS,
  waterFromTokens,
} from './water.js';
import { syncLedger, ledgerTotals, LEDGER_PATH } from './water-ledger.js';

function block(label, data, metric) {
  const t = data.tokens;
  return [
    chalk.bold(label),
    `  ${chalk.cyan(formatWater(data.ml, { metric }).padEnd(10))} ${chalk.dim(`(${waterComparison(data.ml)})`)}`,
    chalk.dim(`  ${formatTokens(t.output)} out · ${formatTokens(t.input + t.cacheWrite)} in · ` +
      `${formatTokens(t.cacheRead)} cached · ${t.messages} responses · ${data.wh.toFixed(1)} Wh`),
  ];
}

function totalLabel(usage) {
  if (!usage.ledger) return `(${usage.sessionCount} sessions on disk)`;
  return `(all recorded · ${usage.sessionCount} sessions on disk)`;
}

export function showWater(opts = {}) {
  const factors = { ...DEFAULT_FACTORS, ...getWaterFactors() };
  const live = computeWaterUsage({ sessionId: opts.session, factors });

  // All-time total comes from the saved ledger, not just transcripts on disk.
  let ledgerInfo = null;
  let total = live.total;
  try {
    const { ledger, added } = syncLedger();
    const tokens = ledgerTotals(ledger);
    total = { tokens, ...waterFromTokens(tokens, factors) };
    ledgerInfo = { path: LEDGER_PATH, since: ledger.since, responses: tokens.messages, added };
  } catch (err) {
    console.error(chalk.yellow(`⚠ ${err.message}\n  Showing on-disk total only.`));
  }
  const usage = { ...live, total, ledger: ledgerInfo };

  if (opts.sync) {
    if (ledgerInfo) console.log(`water ledger: +${ledgerInfo.added} responses (${ledgerInfo.responses} total)`);
    return;
  }

  if (opts.json) {
    console.log(JSON.stringify({ ...usage, factors }, null, 2));
    return;
  }
  if (!usage.sessionCount && !ledgerInfo?.responses) {
    console.log('No Claude Code transcripts found in ~/.claude/projects.');
    return;
  }

  const lines = [
    chalk.bold('💧 wtflag water'),
    '',
    ...block(`This session ${chalk.dim(usage.sessionId?.slice(0, 8) ?? '')}`, usage.session, opts.metric),
    '',
    ...block(`Total ${chalk.dim(totalLabel(usage))}`, usage.total, opts.metric),
    '',
    chalk.dim('Rough estimate: tokens → energy → water (on-site cooling + power generation).'),
    chalk.dim('Tune factors under "water" in ~/.config/wtflag/config.json.'),
    chalk.dim(ledgerInfo
      ? 'Total is kept in ~/.config/wtflag/water-ledger.json, so it survives transcript pruning.'
      : 'Total only covers transcripts still on disk; Claude Code prunes old ones.'),
  ];
  console.log(lines.join('\n'));
}
