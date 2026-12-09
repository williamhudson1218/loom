import type Database from 'better-sqlite3';
import type { ClaudeRunner } from './analyzer.ts';
import {
  BRIEF_MAX, MEMORY_CAP, REVIEW_AFTER_HOUR, checkHandle, createPersona, firstJsonObject, getPersona, listMemory, listPersonas, personaChats, updatePersona,
  type AvatarTraits, type ChatLite, type MemoryLine, type Persona,
} from './personas.ts';

// Agent suggestions: once a day Loom looks at the chats that belong to no agent, and at each agent's chats and
// memory, and may propose a new agent or a split of an overloaded one. One model call, parsed defensively, stored
// in persona_suggestions (table in src/personas.ts). Nothing here changes an agent until the user accepts.

export const SUGGEST_MODEL = 'sonnet';
export const SUGGEST_TIMEOUT_MS = 110_000;
export const SUGGEST_MAX_OPEN = 3;
export const SUGGEST_WINDOW_MS = 30 * 86_400_000;
export const SUGGEST_MAX_CHATS = 300;
export const SUGGEST_CHATS_BYTES = 36_000;
export const SUGGEST_AGENTS_BYTES = 30_000;
export const SUGGEST_MIN_CHATS = 5;
export const SUGGEST_MIN_MEMORY = 20;
export const SUGGEST_DAY_KEY = 'persona_suggest_day';
/** A failed look: `<day>|<tries>|<ms of the last try>`. */
export const SUGGEST_FAIL_KEY = 'persona_suggest_fail';
/** A failed daily look is tried again after an hour, at most this many times a day. */
export const SUGGEST_RETRY_MS = 3_600_000;
export const SUGGEST_MAX_TRIES = 3;
/** A dismissed split stops blocking new splits of that agent after this long. */
export const SPLIT_DISMISS_MS = 30 * 86_400_000;
export const WHY_MAX = 300;

export type SuggestionKind = 'new' | 'split';
export type SuggestionStatus = 'open' | 'dismissed' | 'accepted';

export interface NewPayload {
  name: string;
  handle: string;
  area: string;
  brief: string;
  chats: string[];
}

export interface SplitPayload {
  agent_id: string;
  keep: { area: string; brief: string };
  new: { name: string; handle: string; area: string; brief: string };
  move: number[];
}

export interface Suggestion {
  id: number;
  kind: SuggestionKind;
  key: string;
  payload: NewPayload | SplitPayload;
  why: string;
  status: SuggestionStatus;
  created_at: number;
  updated_at: number;
}

/** What the page shows: the suggestion plus the name of the agent a split is about. */
export interface SuggestionView {
  id: number;
  kind: SuggestionKind;
  why: string;
  payload: NewPayload | SplitPayload;
  agent_name: string;
  agent_handle: string;
  created_at: number;
}

type Result<T extends object> = ({ ok: true } & T) | { ok: false; error: string };

const oneLine = (s: unknown, max: number): string => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const localDay = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/* ------------------------------------------------------------ storage */

interface Row {
  id: number;
  kind: SuggestionKind;
  key: string;
  payload: string;
  why: string;
  status: SuggestionStatus;
  created_at: number;
  updated_at: number;
}

function fromRow(r: Row): Suggestion | null {
  try {
    const payload = JSON.parse(r.payload);
    if (!payload || typeof payload !== 'object') return null;
    return { ...r, payload };
  } catch {
    return null;
  }
}

export function getSuggestion(db: Database.Database, id: number): Suggestion | null {
  const r = db.prepare(`SELECT * FROM persona_suggestions WHERE id = ?`).get(id) as Row | undefined;
  return r ? fromRow(r) : null;
}

export function openSuggestions(db: Database.Database): Suggestion[] {
  return (db.prepare(`SELECT * FROM persona_suggestions WHERE status = 'open' ORDER BY id`).all() as Row[]).map(fromRow).filter((s): s is Suggestion => !!s);
}

export function suggestionViews(db: Database.Database): SuggestionView[] {
  const out: SuggestionView[] = [];
  for (const s of openSuggestions(db)) {
    let agent: Persona | null = null;
    if (s.kind === 'split') {
      agent = getPersona(db, (s.payload as SplitPayload).agent_id);
      if (!agent) continue;
    }
    out.push({ id: s.id, kind: s.kind, why: s.why, payload: s.payload, agent_name: agent?.name ?? '', agent_handle: agent?.handle ?? '', created_at: s.created_at });
  }
  return out;
}

/** False when the key is already open or dismissed. A dismissed split only counts for SPLIT_DISMISS_MS. */
export function insertSuggestion(db: Database.Database, kind: SuggestionKind, key: string, payload: NewPayload | SplitPayload, why: string, now: number): boolean {
  const since = kind === 'split' ? now - SPLIT_DISMISS_MS : 0;
  if (db.prepare(`SELECT 1 FROM persona_suggestions WHERE key = ? AND (status = 'open' OR (status = 'dismissed' AND updated_at >= ?))`).get(key, since)) return false;
  db.prepare(`INSERT INTO persona_suggestions (kind, key, payload, why, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'open', ?, ?)`).run(kind, key, JSON.stringify(payload), why, now, now);
  return true;
}

export function dismissSuggestion(db: Database.Database, id: number, now: number): boolean {
  return db.prepare(`UPDATE persona_suggestions SET status = 'dismissed', updated_at = ? WHERE id = ? AND status = 'open'`).run(now, id).changes > 0;
}

/* ------------------------------------------------------------ what the model is shown */

export interface AgentFacts {
  persona: Persona;
  memory: MemoryLine[];
  chatTitles: string[];
  tooBig: number;
}

export interface SuggestInput {
  now: number;
  /** Chats that belong to no agent, newest first. */
  chats: ChatLite[];
  agents: AgentFacts[];
  /** One line per dismissed suggestion. */
  dismissed: string[];
}

/** Ordinary chats of the last 30 days, newest first, at most SUGGEST_MAX_CHATS. */
export function ordinaryChats(db: Database.Database, views: ChatLite[], now: number): ChatLite[] {
  const owned = new Set((db.prepare(`SELECT agent, session_id FROM persona_chats`).all() as { agent: string; session_id: string }[]).map((r) => `${r.agent}:${r.session_id}`));
  return views
    .filter((v) => v.agent === 'claude' && !owned.has(`${v.agent}:${v.session_id}`) && v.last_active_at >= now - SUGGEST_WINDOW_MS && (v.title || v.overview))
    .sort((a, b) => b.last_active_at - a.last_active_at)
    .slice(0, SUGGEST_MAX_CHATS);
}

export function agentFacts(db: Database.Database, views: ChatLite[], now: number): AgentFacts[] {
  return listPersonas(db).map((persona) => ({
    persona,
    memory: listMemory(db, persona.id),
    chatTitles: personaChats(db, persona.id, views, {})
      .filter((c) => c.title && c.last_active_at >= now - SUGGEST_WINDOW_MS)
      .slice(0, 30)
      .map((c) => oneLine(c.title, 100)),
    tooBig: (db.prepare(`SELECT COUNT(*) AS n FROM persona_decisions WHERE persona_id = ? AND rule = 'too_big' AND at >= ?`).get(persona.id, now - SUGGEST_WINDOW_MS) as { n: number }).n,
  }));
}

export function dismissedLines(db: Database.Database, now: number, limit = 20): string[] {
  const rows = db
    .prepare(`SELECT * FROM persona_suggestions WHERE status = 'dismissed' AND (kind = 'new' OR updated_at >= ?) ORDER BY id DESC LIMIT ?`)
    .all(now - SPLIT_DISMISS_MS, limit) as Row[];
  const out: string[] = [];
  for (const r of rows) {
    const s = fromRow(r);
    if (!s) continue;
    if (s.kind === 'new') {
      const p = s.payload as NewPayload;
      out.push(`new agent @${p.handle}: ${oneLine(p.area, 120)}`);
    } else {
      const p = s.payload as SplitPayload;
      const owner = getPersona(db, p.agent_id);
      out.push(`split of ${owner ? '@' + owner.handle : 'an agent'}: new agent @${p.new.handle} for ${oneLine(p.new.area, 120)}`);
    }
  }
  return out;
}

/** The prompt, and the ids it shows, so the parser knows what is real. */
export interface PromptFacts {
  prompt: string;
  sessionIds: Set<string>;
  memoryIds: Map<string, Set<number>>;
}

export function buildSuggestPrompt(input: SuggestInput): PromptFacts {
  const sessionIds = new Set<string>();
  const memoryIds = new Map<string, Set<number>>();

  const chatLines: string[] = [];
  let used = 0;
  for (const c of input.chats.slice(0, SUGGEST_MAX_CHATS)) {
    // Titles only: an overview per chat would fill the budget with two days of work, and a theme needs weeks.
    const line = `- ${c.session_id} | ${dayOf(c.last_active_at)} | ${oneLine(c.title || '(untitled)', 100)}`;
    if (used + line.length + 1 > SUGGEST_CHATS_BYTES) break;
    used += line.length + 1;
    chatLines.push(line);
    sessionIds.add(c.session_id);
  }

  const perAgent = input.agents.length ? Math.floor(SUGGEST_AGENTS_BYTES / input.agents.length) : 0;
  const agentBlocks = input.agents.map((a) => {
    const p = a.persona;
    const ids = new Set<number>();
    memoryIds.set(p.id, ids);
    const head = [
      `### ${p.name} (@${p.handle})`,
      `area: ${oneLine(p.area, 200) || '(none)'}`,
      `brief: ${oneLine(p.brief, 600) || '(none)'}`,
      `memory: ${a.memory.length} of ${MEMORY_CAP} lines; handoffs because a chat grew too big in the last 30 days: ${a.tooBig}`,
      `titles of its last chats: ${a.chatTitles.length ? a.chatTitles.join('; ') : '(none)'}`,
      'memory lines, newest first, as [id] text:',
    ];
    let left = perAgent - head.join('\n').length;
    const lines: string[] = [];
    for (const m of [...a.memory].reverse()) {
      const l = `[${m.id}] ${oneLine(m.text, 160)}`;
      if (left - l.length - 1 < 0) break;
      left -= l.length + 1;
      lines.push(l);
      ids.add(m.id);
    }
    return [...head, ...lines].join('\n');
  });

  const prompt = [
    'You help a person who works with many chats with an AI assistant. Some chats belong to a named agent: a long-lived helper that owns an area of work, with a brief and a memory of lessons. Other chats are ordinary and belong to no agent.',
    'You may suggest two kinds of change. Suggest nothing at all when nothing clearly deserves it; an empty list is a good answer.',
    '',
    "A. NEW AGENT. Suggest one only when at least 5 ordinary chats on at least 3 different days share one theme, and no existing agent's area already covers that theme. List the session ids of the chats that share it.",
    "B. SPLIT AN AGENT. Suggest one only when an existing agent's chats and memory fall into two clearly separate subjects, or it is overloaded. Say what the existing agent keeps (a narrowed area and brief), describe the new agent that takes the other subject, and list the ids of the memory lines that belong to the new agent.",
    '',
    'Never suggest an agent that already exists or that was dismissed before. A handle is one lower-case word of 2 to 20 letters and digits, starting with a letter. Write the name, area and brief in plain words.',
    '',
    `<ordinary_chats> (newest first: session id | day | title)\n${chatLines.length ? chatLines.join('\n') : '(none)'}\n</ordinary_chats>`,
    '',
    `<agents>\n${agentBlocks.length ? agentBlocks.join('\n\n') : '(none)'}\n</agents>`,
    '',
    `<dismissed_before>\n${input.dismissed.length ? input.dismissed.map((d) => '- ' + d).join('\n') : '(none)'}\n</dismissed_before>`,
    '',
    'Answer with one JSON object and nothing else:',
    '{"suggestions":[{"kind":"new","name":"...","handle":"...","area":"...","brief":"...","why":"one sentence","chats":["<session id>"]},{"kind":"split","agent":"<handle of the existing agent>","keep":{"area":"...","brief":"..."},"new":{"name":"...","handle":"...","area":"...","brief":"..."},"move":[<memory line ids>],"why":"one sentence"}]}',
    'Use {"suggestions":[]} when there is nothing to suggest.',
  ].join('\n');
  return { prompt, sessionIds, memoryIds };
}

/* ------------------------------------------------------------ the answer */

export interface Draft {
  kind: SuggestionKind;
  key: string;
  payload: NewPayload | SplitPayload;
  why: string;
}

const briefOf = (v: unknown): string => (typeof v === 'string' ? v.trim().slice(0, Math.min(BRIEF_MAX, 2000)) : '');

/**
 * The suggestions in the model's answer that hold up. Bad JSON gives none; a bad item is dropped on its own: a handle that
 * fails checkHandle or is taken (by an agent or by another item of the same answer), an unknown agent, memory ids that
 * are not that agent's (dropped one by one) and session ids that were not shown (dropped one by one; a new-agent item
 * left with none is dropped). Text is trimmed and length-capped.
 */
export function parseSuggestions(out: string, facts: Pick<PromptFacts, 'sessionIds' | 'memoryIds'>, agents: Persona[]): Draft[] {
  const obj = firstJsonObject(out);
  if (!obj || !Array.isArray(obj.suggestions)) return [];
  const taken = new Set(agents.map((a) => a.handle));
  const drafts: Draft[] = [];
  const handle = (v: unknown): string | null => {
    const h = checkHandle(v);
    return h.ok && !taken.has(h.handle) ? h.handle : null;
  };
  for (const e of obj.suggestions) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
    const x = e as Record<string, unknown>;
    const why = oneLine(x.why, WHY_MAX);
    if (x.kind === 'new') {
      const h = handle(x.handle);
      const name = oneLine(x.name, 60);
      const area = oneLine(x.area, 200);
      if (!h || !name || !area) continue;
      const chats = [...new Set(Array.isArray(x.chats) ? x.chats.filter((c): c is string => typeof c === 'string' && facts.sessionIds.has(c)) : [])];
      if (!chats.length) continue;
      taken.add(h);
      drafts.push({ kind: 'new', key: `new:${h}`, why, payload: { name, handle: h, area, brief: briefOf(x.brief), chats } });
    } else if (x.kind === 'split') {
      const want = typeof x.agent === 'string' ? x.agent.trim().toLowerCase().replace(/^@/, '') : '';
      const owner = agents.find((a) => a.handle === want);
      const keep = x.keep && typeof x.keep === 'object' ? (x.keep as Record<string, unknown>) : null;
      const nu = x.new && typeof x.new === 'object' ? (x.new as Record<string, unknown>) : null;
      if (!owner || !keep || !nu) continue;
      const h = handle(nu.handle);
      const name = oneLine(nu.name, 60);
      const area = oneLine(nu.area, 200);
      const keepArea = oneLine(keep.area, 200);
      if (!h || !name || !area || !keepArea) continue;
      const known = facts.memoryIds.get(owner.id) ?? new Set<number>();
      const move = [...new Set(Array.isArray(x.move) ? x.move.filter((m): m is number => typeof m === 'number' && Number.isInteger(m) && known.has(m)) : [])];
      taken.add(h);
      drafts.push({ kind: 'split', key: `split:${owner.id}`, why, payload: { agent_id: owner.id, keep: { area: keepArea, brief: briefOf(keep.brief) }, new: { name, handle: h, area, brief: briefOf(nu.brief) }, move } });
    }
  }
  // One suggestion per key within an answer.
  const seen = new Set<string>();
  return drafts.filter((d) => (seen.has(d.key) ? false : (seen.add(d.key), true)));
}

/* ------------------------------------------------------------ the run */

export interface SuggestDeps {
  runner: ClaudeRunner;
  now(): number;
  /** The board's chats. */
  chats(): ChatLite[];
  timeoutMs?: number;
}

export type SuggestSkip = 'open' | 'little' | 'day' | 'busy' | 'failed';

let inFlight = false;

const getDay = (db: Database.Database) => (db.prepare(`SELECT value FROM settings WHERE key = ?`).get(SUGGEST_DAY_KEY) as { value: string } | undefined)?.value;
const setKey = (db: Database.Database, key: string, value: string) =>
  db.prepare(`INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value);
const setDay = (db: Database.Database, day: string) => setKey(db, SUGGEST_DAY_KEY, day);
/** Today's failed looks: how many, and when the last one was. */
function failsToday(db: Database.Database, day: string): { tries: number; at: number } {
  const v = (db.prepare(`SELECT value FROM settings WHERE key = ?`).get(SUGGEST_FAIL_KEY) as { value: string } | undefined)?.value ?? '';
  const [d, tries, at] = v.split('|');
  return d === day ? { tries: Number(tries) || 0, at: Number(at) || 0 } : { tries: 0, at: 0 };
}

/**
 * One look: skips (no model call) when three suggestions are already open or there is too little to look at; otherwise
 * one model call and the new suggestions are stored. `force` ignores the day gate and the hour (the "Look now" button).
 * The day is recorded once the model has answered. A call that fails or times out is tried again after SUGGEST_RETRY_MS,
 * at most SUGGEST_MAX_TRIES times a day. Never throws.
 */
export async function suggestRun(db: Database.Database, deps: SuggestDeps, opts: { force?: boolean } = {}): Promise<{ added: number; skipped?: SuggestSkip }> {
  const now = deps.now();
  if (!opts.force) {
    if (new Date(now).getHours() < REVIEW_AFTER_HOUR) return { added: 0, skipped: 'day' };
    if (getDay(db) === localDay(now)) return { added: 0, skipped: 'day' };
    const f = failsToday(db, localDay(now));
    if (f.tries >= SUGGEST_MAX_TRIES || (f.tries > 0 && now - f.at < SUGGEST_RETRY_MS)) return { added: 0, skipped: 'day' };
  }
  if (inFlight) return { added: 0, skipped: 'busy' };
  const open = openSuggestions(db).length;
  if (open >= SUGGEST_MAX_OPEN) return { added: 0, skipped: 'open' };
  let views: ChatLite[];
  try {
    views = deps.chats();
  } catch {
    return { added: 0, skipped: 'failed' };
  }
  const chats = ordinaryChats(db, views, now);
  const agents = agentFacts(db, views, now);
  if (chats.length < SUGGEST_MIN_CHATS && !agents.some((a) => a.memory.length >= SUGGEST_MIN_MEMORY)) return { added: 0, skipped: 'little' };

  inFlight = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const facts = buildSuggestPrompt({ now, chats, agents, dismissed: dismissedLines(db, now) });
    const out = await Promise.race([
      deps.runner(facts.prompt, { model: SUGGEST_MODEL }),
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error('timed out')), deps.timeoutMs ?? SUGGEST_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    setDay(db, localDay(now));
    // The agents may have changed while the model thought: read them again for the handles that are taken.
    const drafts = parseSuggestions(out, facts, listPersonas(db));
    let added = 0;
    for (const d of drafts) {
      if (open + added >= SUGGEST_MAX_OPEN) break;
      if (insertSuggestion(db, d.kind, d.key, d.payload, d.why, deps.now())) added++;
    }
    return { added };
  } catch {
    try {
      setKey(db, SUGGEST_FAIL_KEY, `${localDay(now)}|${failsToday(db, localDay(now)).tries + 1}|${deps.now()}`);
    } catch {
      // The database went away mid-call: the next tick simply tries again.
    }
    return { added: 0, skipped: 'failed' };
  } finally {
    if (timer) clearTimeout(timer);
    inFlight = false;
  }
}

/** The 5-minute tick: the daily look. A no-op until there is something to look at. */
export async function suggestTick(db: Database.Database, deps: SuggestDeps): Promise<void> {
  await suggestRun(db, deps);
}

/* ------------------------------------------------------------ accepting */

export interface AcceptEdits {
  name?: unknown;
  handle?: unknown;
  area?: unknown;
  brief?: unknown;
  project_dir?: unknown;
}

/** The new agent's fields: the suggestion's, with whatever the user typed over them. A split's agent starts in its parent's folder. */
export function resolveNewAgent(s: Suggestion, db: Database.Database, edits: AcceptEdits): { name: string; handle: string; area: string; brief: string; project_dir: string } {
  const base = s.kind === 'new' ? (s.payload as NewPayload) : (s.payload as SplitPayload).new;
  const pick = (e: unknown, fallback: string) => (typeof e === 'string' ? e.trim() : fallback);
  const inherited = s.kind === 'split' ? (getPersona(db, (s.payload as SplitPayload).agent_id)?.project_dir ?? '') : '';
  return {
    name: pick(edits.name, base.name),
    handle: pick(edits.handle, base.handle),
    area: pick(edits.area, base.area),
    brief: pick(edits.brief, base.brief),
    project_dir: pick(edits.project_dir, inherited),
  };
}

class Abort extends Error {}

/**
 * Creates the agent. A new agent adopts the ordinary chats the suggestion was based on (so it learns from them); a split
 * narrows the old agent and re-owns the listed memory lines (its chats stay). Then marks
 * the suggestion accepted: all in one transaction, so any failure leaves everything as it was.
 */
export function acceptSuggestion(db: Database.Database, id: number, edits: AcceptEdits, avatar: AvatarTraits, now: number): Result<{ persona: Persona; moved: number; adopted: number }> {
  const s = getSuggestion(db, id);
  if (!s || s.status !== 'open') return { ok: false, error: 'no such suggestion' };
  const f = resolveNewAgent(s, db, edits);
  try {
    return db.transaction((): Result<{ persona: Persona; moved: number; adopted: number }> => {
      const made = createPersona(db, { ...f, avatar }, now);
      if (!made.ok) throw new Abort(made.error);
      let moved = 0;
      let adopted = 0;
      if (s.kind === 'new') {
        // Only chats Loom knows and no agent owns: the primary key keeps another agent's chat where it is.
        for (const sid of (s.payload as NewPayload).chats) {
          adopted += db
            .prepare(
              `INSERT OR IGNORE INTO persona_chats (persona_id, agent, session_id, created_at, origin)
               SELECT ?, 'claude', session_id, last_active_at, 'adopted' FROM chats WHERE agent = 'claude' AND session_id = ?`,
            )
            .run(made.persona.id, sid).changes;
        }
      }
      if (s.kind === 'split') {
        const p = s.payload as SplitPayload;
        const upd = updatePersona(db, p.agent_id, { area: p.keep.area, brief: p.keep.brief }, now);
        if (!upd.ok) throw new Abort(upd.error);
        for (const m of p.move) moved += db.prepare(`UPDATE persona_memory SET persona_id = ? WHERE id = ? AND persona_id = ?`).run(made.persona.id, m, p.agent_id).changes;
      }
      db.prepare(`UPDATE persona_suggestions SET status = 'accepted', updated_at = ? WHERE id = ?`).run(now, id);
      return { ok: true, persona: made.persona, moved, adopted };
    })();
  } catch (e) {
    if (e instanceof Abort) return { ok: false, error: e.message };
    throw e;
  }
}
