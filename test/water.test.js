import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  tokensFromTranscript, waterFromTokens, findTranscripts, pickSessionId,
  computeWaterUsage, formatWater, waterComparison,
} from '../src/water.js';

const line = (id, usage, role = 'assistant') =>
  JSON.stringify({ message: { id, role, usage } });

const U = { input_tokens: 10, output_tokens: 100, cache_creation_input_tokens: 1000, cache_read_input_tokens: 5000 };

test('tokensFromTranscript sums usage and de-dupes repeated message ids', () => {
  const text = [line('a', U), line('a', U), line('b', U), '{bad json', line('u', U, 'user'), ''].join('\n');
  const t = tokensFromTranscript(text);
  assert.deepEqual(t, { input: 20, output: 200, cacheWrite: 2000, cacheRead: 10000, messages: 2 });
});

test('tokensFromTranscript tolerates missing usage fields', () => {
  const t = tokensFromTranscript(line('x', { output_tokens: 5 }));
  assert.equal(t.output, 5);
  assert.equal(t.cacheRead, 0);
});

test('waterFromTokens converts Wh to mL via L/kWh', () => {
  const f = { whPerOutputToken: 1, whPerInputToken: 0, whPerCacheWriteToken: 0, whPerCacheReadToken: 0, litersPerKwh: 2 };
  const r = waterFromTokens({ input: 9, output: 3, cacheWrite: 9, cacheRead: 9, messages: 1 }, f);
  assert.equal(r.wh, 3);
  assert.equal(r.ml, 6);
});

test('findTranscripts groups subagent files under their session', () => {
  const root = join(tmpdir(), `wtflag-water-${process.pid}`);
  try {
    mkdirSync(join(root, 'proj', 's1', 'subagents'), { recursive: true });
    mkdirSync(join(root, 'proj2'), { recursive: true });
    writeFileSync(join(root, 'proj', 's1.jsonl'), line('m1', U));
    writeFileSync(join(root, 'proj', 's1', 'subagents', 'agent-1.jsonl'), line('m2', U));
    writeFileSync(join(root, 'proj2', 's2.jsonl'), [line('m3', U), line('m1', U)].join('\n'));

    const sessions = findTranscripts(root);
    assert.equal(sessions.get('s1').length, 2);
    assert.equal(pickSessionId(sessions, 's2'), 's2');

    const usage = computeWaterUsage({ root, sessionId: 's1' });
    assert.equal(usage.session.tokens.messages, 2);
    // m1 appears in both sessions (resume copy) but counts once in the total
    assert.equal(usage.total.tokens.messages, 3);
    assert.ok(usage.total.ml > usage.session.ml);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('computeWaterUsage handles a missing projects dir', () => {
  const usage = computeWaterUsage({ root: '/nonexistent/wtflag' });
  assert.equal(usage.sessionCount, 0);
  assert.equal(usage.total.ml, 0);
});

test('formatting helpers', () => {
  assert.equal(formatWater(0.5, { metric: true }), '0.50 mL');
  assert.equal(formatWater(42, { metric: true }), '42 mL');
  assert.equal(formatWater(2500, { metric: true }), '2.50 L');
  assert.equal(formatWater(80), '2.7 fl oz');
  assert.equal(formatWater(29.5735 * 32), '32 fl oz');
  assert.equal(formatWater(3785.41 * 14.7), '14.70 gal');
  assert.equal(waterComparison(0.3), 'a few drops');
  assert.equal(waterComparison(260), 'about a cup');
  assert.equal(waterComparison(1500), 'about 1.5× a liter bottle');
});
