import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';

// Water footprint estimate for Claude Code usage, computed from the token
// counts Claude Code writes into its session transcripts.
//
// There is no published per-token water figure for Claude, so this is a
// rough model: tokens -> energy (Wh) -> water (mL). The defaults come from:
//   - Energy: ~0.3 Wh per ~500-output-token chat reply for a frontier model
//     (Epoch AI, 2025), rounded up for a larger model => ~1 mWh/output token.
//     Prefill (input) is far cheaper per token; cache reads cheaper still.
//   - Water: Li et al., "Making AI Less Thirsty" (2023): ~0.55 L/kWh on-site
//     cooling (WUE) + ~3.14 L/kWh off-site for electricity generation.
// Every factor can be overridden via the "water" key in config.json.

export const DEFAULT_FACTORS = Object.freeze({
  whPerOutputToken: 0.001,
  whPerInputToken: 0.0001,
  whPerCacheWriteToken: 0.0001,
  whPerCacheReadToken: 0.00001,
  litersPerKwh: 3.69, // 0.55 on-site + 3.14 off-site
});

export const PROJECTS_DIR = join(homedir(), '.claude', 'projects');

const EMPTY_TOTALS = Object.freeze({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0, messages: 0 });

// Every assistant response with usage in one transcript's JSONL text, as
// { key, usage }. key is the API message id (or a fallback id; may be null).
export function* usageEntries(text) {
  for (const line of text.split('\n')) {
    if (!line.includes('"usage"')) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const msg = entry?.message;
    const u = msg?.usage;
    if (!u || msg.role !== 'assistant') continue;
    yield {
      key: msg.id ?? entry.requestId ?? entry.uuid ?? null,
      usage: {
        input: u.input_tokens ?? 0,
        output: u.output_tokens ?? 0,
        cacheWrite: u.cache_creation_input_tokens ?? 0,
        cacheRead: u.cache_read_input_tokens ?? 0,
      },
    };
  }
}

// Parse one transcript's JSONL text into token totals. Claude Code writes the
// same API response several times (one line per content block), each with
// identical usage, so responses are de-duplicated by message id.
export function tokensFromTranscript(text, seen = new Set()) {
  let totals = { ...EMPTY_TOTALS };
  for (const { key, usage } of usageEntries(text)) {
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    totals = addTotals(totals, { ...usage, messages: 1 });
  }
  return totals;
}

export function addTotals(a, b) {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    cacheRead: a.cacheRead + b.cacheRead,
    messages: a.messages + b.messages,
  };
}

export function waterFromTokens(t, factors = DEFAULT_FACTORS) {
  const f = { ...DEFAULT_FACTORS, ...factors };
  const wh =
    t.output * f.whPerOutputToken +
    t.input * f.whPerInputToken +
    t.cacheWrite * f.whPerCacheWriteToken +
    t.cacheRead * f.whPerCacheReadToken;
  return { wh, ml: wh * f.litersPerKwh }; // Wh * L/kWh = mL
}

// --- Transcript discovery ---

// Every transcript, keyed by session id. A session's main file lives at
// <project>/<id>.jsonl and its subagents at <project>/<id>/subagents/*.jsonl.
export function findTranscripts(root = PROJECTS_DIR) {
  const sessions = new Map();
  if (!existsSync(root)) return sessions;
  const add = (id, path) => {
    if (!sessions.has(id)) sessions.set(id, []);
    sessions.get(id).push(path);
  };
  for (const project of safeReaddir(root)) {
    const pdir = join(root, project);
    for (const name of safeReaddir(pdir)) {
      const full = join(pdir, name);
      if (name.endsWith('.jsonl')) {
        add(basename(name, '.jsonl'), full);
        continue;
      }
      const subdir = join(full, 'subagents');
      for (const sub of safeReaddir(subdir)) {
        if (sub.endsWith('.jsonl')) add(name, join(subdir, sub));
      }
    }
  }
  return sessions;
}

function safeReaddir(dir) {
  try { return readdirSync(dir); } catch { return []; }
}

function mtime(path) {
  try { return statSync(path).mtimeMs; } catch { return 0; }
}

// Current session: the id Claude Code exports to its child processes, else
// whichever session was written to most recently.
export function pickSessionId(sessions, envId = process.env.CLAUDE_CODE_SESSION_ID) {
  if (envId && sessions.has(envId)) return envId;
  let best = null;
  let bestTime = -1;
  for (const [id, files] of sessions) {
    const t = Math.max(...files.map(mtime));
    if (t > bestTime) { best = id; bestTime = t; }
  }
  return best;
}

function totalsForFiles(files, seen) {
  let totals = { ...EMPTY_TOTALS };
  for (const file of files) {
    let text;
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    totals = addTotals(totals, tokensFromTranscript(text, seen));
  }
  return totals;
}

export function computeWaterUsage({ root = PROJECTS_DIR, sessionId, factors } = {}) {
  const sessions = findTranscripts(root);
  const currentId = sessionId ?? pickSessionId(sessions);

  // One shared de-dup set so a resumed/forked session that copies earlier
  // messages into a new transcript isn't counted twice in the total.
  const seen = new Set();
  let total = { ...EMPTY_TOTALS };
  for (const files of sessions.values()) total = addTotals(total, totalsForFiles(files, seen));

  const session = currentId && sessions.has(currentId)
    ? totalsForFiles(sessions.get(currentId), new Set())
    : { ...EMPTY_TOTALS };

  return {
    sessionId: currentId,
    sessionCount: sessions.size,
    session: { tokens: session, ...waterFromTokens(session, factors) },
    total: { tokens: total, ...waterFromTokens(total, factors) },
  };
}

// --- Formatting ---

const ML_PER_FL_OZ = 29.5735;
const ML_PER_GALLON = 3785.41;

// US units by default: fl oz under a gallon, gallons above. metric=true for mL/L.
export function formatWater(ml, { metric = false } = {}) {
  if (metric) {
    if (ml < 1) return `${ml.toFixed(2)} mL`;
    if (ml < 1000) return `${ml.toFixed(ml < 10 ? 1 : 0)} mL`;
    return `${(ml / 1000).toFixed(2)} L`;
  }
  if (ml < ML_PER_GALLON) {
    const oz = ml / ML_PER_FL_OZ;
    return `${oz.toFixed(oz < 10 ? 1 : 0)} fl oz`;
  }
  return `${(ml / ML_PER_GALLON).toFixed(2)} gal`;
}

// Something physical to compare against.
export function waterComparison(ml) {
  const refs = [
    [1, 'a few drops'],
    [15, 'a tablespoon'],
    [250, 'a cup'],
    [500, 'a water bottle'],
    [1000, 'a liter bottle'],
    [9000, 'a 1-minute shower'],
    [60000, 'a short shower'],
    [150000, 'a bathtub'],
  ];
  let best = refs[0];
  for (const r of refs) if (ml >= r[0]) best = r;
  const [refMl, label] = best;
  const n = ml / refMl;
  if (refMl === 1) return label;
  if (n < 1.5) return `about ${label}`;
  return `about ${n.toFixed(n < 10 ? 1 : 0)}× ${label}`;
}

export function formatTokens(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}
