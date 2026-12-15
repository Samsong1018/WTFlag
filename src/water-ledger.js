import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { CONFIG_DIR } from './platform.js';
import { usageEntries, findTranscripts, PROJECTS_DIR } from './water.js';

// Persistent record of every Claude response `wtflag water` has seen, so the
// all-time total survives Claude Code pruning old transcripts (default: 30 days).
//
// Keyed by API message id, so a response is counted once no matter how many
// transcripts contain it (resumed/forked sessions copy earlier history), and
// pruning one copy can never cause the other to be counted again.
//
// Shape: { version: 1, since: ISO date, messages: { [id]: [input, output, cacheWrite, cacheRead] } }

export const LEDGER_PATH = join(CONFIG_DIR, 'water-ledger.json');
const VERSION = 1;

export function emptyLedger(now = new Date()) {
  return { version: VERSION, since: now.toISOString(), messages: {} };
}

function isValidRow(row) {
  return Array.isArray(row) && row.length === 4 &&
    row.every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0);
}

// Never silently replaces a damaged ledger: that would wipe history that can't
// be rebuilt once the transcripts are gone.
export function loadLedger(path = LEDGER_PATH) {
  if (!existsSync(path)) return emptyLedger();
  let data;
  try { data = JSON.parse(readFileSync(path, 'utf8')); }
  catch {
    throw new Error(`Water ledger is not valid JSON. Fix or move it aside:\n  Path: ${path}`);
  }
  if (data?.version !== VERSION || typeof data.messages !== 'object' || data.messages === null) {
    throw new Error(`Water ledger has an unrecognized format. Fix or move it aside:\n  Path: ${path}`);
  }
  const messages = Object.fromEntries(
    Object.entries(data.messages).filter(([, row]) => isValidRow(row))
  );
  return { version: VERSION, since: data.since ?? null, messages };
}

// Write to a temp file then rename, so a crash mid-write can't truncate it.
export function saveLedger(ledger, path = LEDGER_PATH) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(ledger) + '\n');
  renameSync(tmp, path);
}

// Returns a new ledger with every keyed response from the given transcript
// files added. Responses already recorded keep their first-seen values.
export function mergeTranscripts(ledger, files) {
  const additions = {};
  for (const file of files) {
    let text;
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    for (const { key, usage } of usageEntries(text)) {
      if (!key || key in ledger.messages || key in additions) continue;
      additions[key] = [usage.input, usage.output, usage.cacheWrite, usage.cacheRead];
    }
  }
  return {
    ledger: { ...ledger, messages: { ...ledger.messages, ...additions } },
    added: Object.keys(additions).length,
  };
}

// Load the ledger, fold in every transcript still on disk, and save it if
// anything new was found.
export function syncLedger({ root = PROJECTS_DIR, path = LEDGER_PATH } = {}) {
  const files = [...findTranscripts(root).values()].flat();
  const { ledger, added } = mergeTranscripts(loadLedger(path), files);
  if (added > 0 || !existsSync(path)) saveLedger(ledger, path);
  return { ledger, added };
}

export function ledgerTotals(ledger) {
  let input = 0, output = 0, cacheWrite = 0, cacheRead = 0, messages = 0;
  for (const [i, o, cw, cr] of Object.values(ledger.messages)) {
    input += i; output += o; cacheWrite += cw; cacheRead += cr; messages += 1;
  }
  return { input, output, cacheWrite, cacheRead, messages };
}
