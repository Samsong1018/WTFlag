import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  emptyLedger, loadLedger, saveLedger, mergeTranscripts, ledgerTotals, syncLedger,
} from '../src/water-ledger.js';

const line = (id, usage, role = 'assistant') => JSON.stringify({ message: { id, role, usage } });
const U = { input_tokens: 10, output_tokens: 100, cache_creation_input_tokens: 1000, cache_read_input_tokens: 5000 };

function withDir(fn) {
  const dir = join(tmpdir(), `wtflag-ledger-${process.pid}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('mergeTranscripts adds new responses once and does not mutate the input', () => withDir(dir => {
  const f = join(dir, 'a.jsonl');
  writeFileSync(f, [line('m1', U), line('m1', U), line('m2', U), line('u', U, 'user')].join('\n'));
  const start = emptyLedger();
  const { ledger, added } = mergeTranscripts(start, [f, f]);
  assert.equal(added, 2);
  assert.deepEqual(start.messages, {});
  assert.deepEqual(ledger.messages.m1, [10, 100, 1000, 5000]);
  assert.equal(mergeTranscripts(ledger, [f]).added, 0);
}));

test('ledgerTotals sums every recorded response', () => {
  const t = ledgerTotals({ messages: { a: [1, 2, 3, 4], b: [10, 20, 30, 40] } });
  assert.deepEqual(t, { input: 11, output: 22, cacheWrite: 33, cacheRead: 44, messages: 2 });
});

test('total survives pruning, including a pruned original whose messages live on in a fork', () => withDir(dir => {
  const root = join(dir, 'projects');
  const path = join(dir, 'ledger.json');
  mkdirSync(join(root, 'p'), { recursive: true });
  const orig = join(root, 'p', 'orig.jsonl');
  writeFileSync(orig, [line('m1', U), line('m2', U)].join('\n'));
  writeFileSync(join(root, 'p', 'fork.jsonl'), [line('m1', U), line('m2', U), line('m3', U)].join('\n'));

  assert.equal(syncLedger({ root, path }).added, 3);
  rmSync(orig); // Claude Code prunes the original
  const { ledger, added } = syncLedger({ root, path });
  assert.equal(added, 0);
  assert.equal(ledgerTotals(ledger).messages, 3);

  rmSync(join(root, 'p', 'fork.jsonl')); // everything pruned
  assert.equal(ledgerTotals(syncLedger({ root, path }).ledger).messages, 3);
}));

test('saveLedger/loadLedger round-trip and drop malformed rows', () => withDir(dir => {
  const path = join(dir, 'sub', 'ledger.json');
  saveLedger({ version: 1, since: '2026-12-15T00:00:00.000Z', messages: { a: [1, 2, 3, 4], bad: [1, 'x'] } }, path);
  const l = loadLedger(path);
  assert.deepEqual(Object.keys(l.messages), ['a']);
  assert.equal(l.since, '2026-12-15T00:00:00.000Z');
}));

test('loadLedger refuses a corrupt file instead of wiping it', () => withDir(dir => {
  const path = join(dir, 'ledger.json');
  writeFileSync(path, '{nope');
  assert.throws(() => loadLedger(path), /not valid JSON/);
  assert.throws(() => syncLedger({ root: join(dir, 'none'), path }), /not valid JSON/);
  assert.equal(readFileSync(path, 'utf8'), '{nope');
}));

test('syncLedger with no transcripts creates an empty ledger', () => withDir(dir => {
  const path = join(dir, 'ledger.json');
  const { ledger, added } = syncLedger({ root: join(dir, 'none'), path });
  assert.equal(added, 0);
  assert.equal(ledgerTotals(ledger).messages, 0);
  assert.ok(existsSync(path));
}));
