import chalk from 'chalk';
import { getWaterFactors } from './config.js';
import {
  computeWaterUsage, formatWater, formatTokens, waterComparison, DEFAULT_FACTORS,
} from './water.js';

function block(label, data, metric) {
  const t = data.tokens;
  return [
    chalk.bold(label),
    `  ${chalk.cyan(formatWater(data.ml, { metric }).padEnd(10))} ${chalk.dim(`(${waterComparison(data.ml)})`)}`,
    chalk.dim(`  ${formatTokens(t.output)} out · ${formatTokens(t.input + t.cacheWrite)} in · ` +
      `${formatTokens(t.cacheRead)} cached · ${t.messages} responses · ${data.wh.toFixed(1)} Wh`),
  ];
}

export function showWater(opts = {}) {
  const factors = { ...DEFAULT_FACTORS, ...getWaterFactors() };
  const usage = computeWaterUsage({ sessionId: opts.session, factors });

  if (opts.json) {
    console.log(JSON.stringify({ ...usage, factors }, null, 2));
    return;
  }
  if (!usage.sessionCount) {
    console.log('No Claude Code transcripts found in ~/.claude/projects.');
    return;
  }

  const lines = [
    chalk.bold('💧 wtflag water'),
    '',
    ...block(`This session ${chalk.dim(usage.sessionId?.slice(0, 8) ?? '')}`, usage.session, opts.metric),
    '',
    ...block(`Total ${chalk.dim(`(${usage.sessionCount} sessions)`)}`, usage.total, opts.metric),
    '',
    chalk.dim('Rough estimate: tokens → energy → water (on-site cooling + power generation).'),
    chalk.dim('Tune factors under "water" in ~/.config/wtflag/config.json. Only covers'),
    chalk.dim('transcripts still on disk; Claude Code prunes old ones.'),
  ];
  console.log(lines.join('\n'));
}
