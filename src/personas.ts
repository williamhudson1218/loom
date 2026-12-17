import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import { TOOL_DIR } from './paths.ts';
import type { ClaudeRunner } from './analyzer.ts';
import type { Agent } from './types.ts';
import { readTranscript } from './transcript.ts';

// Loom agents (named personas): a long-lived identity that owns an area of work.
// Code and tables say "persona" because "agent" already means claude/codex here.
//
//   personas          the identity: handle, name, area, brief, face, default folder
//   persona_chats     which chats an agent has had (one row per chat, written at launch)
//   persona_memory    its lessons, capped at MEMORY_CAP lines
//   persona_decisions every `@handle ...` send: continue or new, which rule, and why
//
// This file is pure data plus the face and the system prompt. The HTTP routes are
// src/routes/personas.ts; the new-or-continue decision is decideRoute() below.

export const PERSONAS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS personas (
  id          TEXT PRIMARY KEY,
  handle      TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  area        TEXT NOT NULL DEFAULT '',
  brief       TEXT NOT NULL DEFAULT '',
  project_dir TEXT NOT NULL DEFAULT '',
  avatar      TEXT NOT NULL DEFAULT '{}',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS persona_chats (
  persona_id      TEXT NOT NULL,
  agent           TEXT NOT NULL,
  session_id      TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  origin          TEXT NOT NULL DEFAULT 'new',
  from_session_id TEXT NOT NULL DEFAULT '',
  lessons_at      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (agent, session_id)
);
CREATE INDEX IF NOT EXISTS persona_chats_persona_idx ON persona_chats(persona_id);
CREATE TABLE IF NOT EXISTS persona_memory (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  persona_id        TEXT NOT NULL,
  text              TEXT NOT NULL,
  source            TEXT NOT NULL,
  source_session_id TEXT NOT NULL DEFAULT '',
  created_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS persona_memory_persona_idx ON persona_memory(persona_id);
CREATE TABLE IF NOT EXISTS persona_decisions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  persona_id      TEXT NOT NULL,
  at              INTEGER NOT NULL,
  message         TEXT NOT NULL,
  decision        TEXT NOT NULL,
  rule            TEXT NOT NULL,
  reason          TEXT NOT NULL,
  session_id      TEXT NOT NULL DEFAULT '',
  from_session_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS persona_decisions_persona_idx ON persona_decisions(persona_id, id);
CREATE TABLE IF NOT EXISTS persona_suggestions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL,
  key        TEXT NOT NULL,
  payload    TEXT NOT NULL,
  why        TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS persona_suggestions_key_idx ON persona_suggestions(key, status);
`;

export const MEMORY_CAP = 150;
export const MEMORY_TEXT_MAX = 300;
export const BRIEF_MAX = 8000;
export const RECENT_CHATS = 10;
export const SYSTEM_PROMPT_MAX = 6000;
/** The routed text kept on a decision in full, so "switch" can redo it; lists on the reading side show MESSAGE_LIST_MAX. */
export const MESSAGE_STORE_MAX = 20000;
export const MESSAGE_LIST_MAX = 500;
/** A resumable chat is refused above this share of its context window, or when idle longer than this. */
export const CONTEXT_REFUSE_FRACTION = 0.6;
export const IDLE_REFUSE_MS = 7 * 24 * 3600 * 1000;
export const HANDOFF_TAIL_MAX = 1500;
export const MODEL_TIMEOUT_MS = 8000;
// Memory upkeep (sweepLessons, reviewMemory): lessons for chats that ended without recording any, and the nightly tidy.
export const SWEEP_QUIET_MS = 15 * 60 * 1000;
export const SWEEP_MIN_MESSAGES = 6;
export const SWEEP_PER_TICK = 3;
export const SWEEP_TAIL_MAX = 12000;
export const LESSON_TIMEOUT_MS = 60_000;
export const REVIEW_MIN_LINES = 12;
export const REVIEW_AFTER_HOUR = 3;
export const REVIEW_TIMEOUT_MS = 90_000;

export type MemorySource = 'chat' | 'user' | 'review';
/** 'adopted': an ordinary chat given to an agent made from a suggestion. From then on it is the agent's like any other: resumed with the identity file, and read for lessons. */
export type Origin = 'new' | 'handoff' | 'adopted';
export type DecisionKind = 'new' | 'resume' | 'relay' | 'handoff';
export type DecisionRule = 'explicit' | 'work_item' | 'live_topic' | 'model' | 'default' | 'too_old' | 'too_big' | 'switch' | 'pane_name';

export interface Persona {
  id: string;
  handle: string;
  name: string;
  area: string;
  brief: string;
  project_dir: string;
  avatar: AvatarTraits;
  created_at: number;
  updated_at: number;
}

export interface MemoryLine {
  id: number;
  text: string;
  source: MemorySource;
  source_session_id: string;
  created_at: number;
}

export interface PersonaChat {
  persona_id: string;
  agent: Agent;
  session_id: string;
  created_at: number;
  origin: Origin;
  from_session_id: string;
  lessons_at: number;
}

export interface DecisionRow {
  id: number;
  persona_id: string;
  at: number;
  message: string;
  decision: DecisionKind;
  rule: DecisionRule;
  reason: string;
  session_id: string;
  from_session_id: string;
}

type Result<T extends object> = ({ ok: true } & T) | { ok: false; error: string };

/* ------------------------------------------------------------ handles */

const HANDLE_RE = /^[a-z][a-z0-9]{1,19}$/;
const RESERVED = new Set(['new', 'continue']);

export function checkHandle(h: unknown): Result<{ handle: string }> {
  const handle = typeof h === 'string' ? h.trim().toLowerCase().replace(/^@/, '') : '';
  if (!HANDLE_RE.test(handle)) return { ok: false, error: 'the handle is one word of 2 to 20 letters and digits, starting with a letter' };
  if (RESERVED.has(handle)) return { ok: false, error: `"${handle}" is reserved` };
  return { ok: true, handle };
}

/* ------------------------------------------------------------ CRUD */

interface PersonaRow {
  id: string;
  handle: string;
  name: string;
  area: string;
  brief: string;
  project_dir: string;
  avatar: string;
  created_at: number;
  updated_at: number;
}

function fromRow(r: PersonaRow): Persona {
  let raw: unknown = {};
  try {
    raw = JSON.parse(r.avatar);
  } catch {
    /* a bad blob reads as the seeded face */
  }
  return { ...r, avatar: normalizeAvatar(raw, seededAvatar(r.handle)) };
}

export function getPersona(db: Database.Database, id: string): Persona | null {
  const r = db.prepare(`SELECT * FROM personas WHERE id = ?`).get(id) as PersonaRow | undefined;
  return r ? fromRow(r) : null;
}

export function getPersonaByHandle(db: Database.Database, handle: string): Persona | null {
  const r = db.prepare(`SELECT * FROM personas WHERE handle = ?`).get(handle.trim().toLowerCase()) as PersonaRow | undefined;
  return r ? fromRow(r) : null;
}

export function listPersonas(db: Database.Database): Persona[] {
  return (db.prepare(`SELECT * FROM personas ORDER BY created_at, handle`).all() as PersonaRow[]).map(fromRow);
}

const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function checkDir(v: unknown): Result<{ dir: string }> {
  const dir = typeof v === 'string' ? v.trim() : '';
  if (dir && !path.isAbsolute(dir)) return { ok: false, error: 'the folder must be an absolute path' };
  return { ok: true, dir };
}

export interface CreateInput {
  name: unknown;
  handle: unknown;
  area?: unknown;
  brief?: unknown;
  project_dir?: unknown;
  avatar?: AvatarTraits;
}

export function createPersona(db: Database.Database, input: CreateInput, now: number = Date.now()): Result<{ persona: Persona }> {
  const name = text(input.name, 60);
  if (!name) return { ok: false, error: 'a name is required' };
  const h = checkHandle(input.handle);
  if (!h.ok) return h;
  if (db.prepare(`SELECT 1 FROM personas WHERE handle = ?`).get(h.handle)) return { ok: false, error: `@${h.handle} is taken` };
  const d = checkDir(input.project_dir);
  if (!d.ok) return d;
  const id = 'p_' + randomBytes(6).toString('hex');
  const avatar = normalizeAvatar(input.avatar, seededAvatar(h.handle));
  db.prepare(`INSERT INTO personas (id, handle, name, area, brief, project_dir, avatar, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, h.handle, name, text(input.area, 200), text(input.brief, BRIEF_MAX), d.dir, JSON.stringify(avatar), now, now,
  );
  return { ok: true, persona: getPersona(db, id)! };
}

export function updatePersona(db: Database.Database, id: string, patch: Record<string, unknown>, now: number = Date.now()): Result<{ persona: Persona }> {
  const p = getPersona(db, id);
  if (!p) return { ok: false, error: 'no such agent' };
  const next = { name: p.name, area: p.area, brief: p.brief, project_dir: p.project_dir };
  if (patch.name !== undefined) {
    next.name = text(patch.name, 60);
    if (!next.name) return { ok: false, error: 'a name is required' };
  }
  if (patch.area !== undefined) next.area = text(patch.area, 200);
  if (patch.brief !== undefined) next.brief = text(patch.brief, BRIEF_MAX);
  if (patch.project_dir !== undefined) {
    const d = checkDir(patch.project_dir);
    if (!d.ok) return d;
    next.project_dir = d.dir;
  }
  db.prepare(`UPDATE personas SET name = ?, area = ?, brief = ?, project_dir = ?, updated_at = ? WHERE id = ?`).run(next.name, next.area, next.brief, next.project_dir, now, id);
  return { ok: true, persona: getPersona(db, id)! };
}

export function setAvatar(db: Database.Database, id: string, avatar: AvatarTraits, now: number = Date.now()): boolean {
  return db.prepare(`UPDATE personas SET avatar = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify(normalizeAvatar(avatar, seededAvatar(id))), now, id).changes > 0;
}

/** Removes the agent, its memory, its decisions, its chat links and any open suggestion to split it. The chats themselves are ordinary chats again. */
export function deletePersona(db: Database.Database, id: string): boolean {
  const tx = db.transaction(() => {
    db.prepare(`DELETE FROM persona_memory WHERE persona_id = ?`).run(id);
    db.prepare(`DELETE FROM persona_decisions WHERE persona_id = ?`).run(id);
    db.prepare(`DELETE FROM persona_chats WHERE persona_id = ?`).run(id);
    db.prepare(`DELETE FROM persona_suggestions WHERE status = 'open' AND key = ?`).run('split:' + id);
    return db.prepare(`DELETE FROM personas WHERE id = ?`).run(id).changes > 0;
  });
  return tx();
}

/* ------------------------------------------------------------ memory */

export function listMemory(db: Database.Database, personaId: string): MemoryLine[] {
  return db.prepare(`SELECT id, text, source, source_session_id, created_at FROM persona_memory WHERE persona_id = ? ORDER BY id`).all(personaId) as MemoryLine[];
}

/** Drop lines past the cap: the oldest chat-sourced first, then review, then anything the user wrote. */
function trimMemory(db: Database.Database, personaId: string): void {
  let over = (db.prepare(`SELECT COUNT(*) AS n FROM persona_memory WHERE persona_id = ?`).get(personaId) as { n: number }).n - MEMORY_CAP;
  for (const source of ['chat', 'review', 'user']) {
    if (over <= 0) return;
    const rows = db.prepare(`SELECT id FROM persona_memory WHERE persona_id = ? AND source = ? ORDER BY id LIMIT ?`).all(personaId, source, over) as { id: number }[];
    for (const r of rows) db.prepare(`DELETE FROM persona_memory WHERE id = ?`).run(r.id);
    over -= rows.length;
  }
}

export function addMemory(db: Database.Database, personaId: string, line: unknown, source: MemorySource, sessionId = '', now: number = Date.now()): Result<{ memory: MemoryLine }> {
  const t = text(line, MEMORY_TEXT_MAX).replace(/\s*\n\s*/g, ' ');
  if (!t) return { ok: false, error: 'the line is empty' };
  if (!getPersona(db, personaId)) return { ok: false, error: 'no such agent' };
  const id = Number(db.prepare(`INSERT INTO persona_memory (persona_id, text, source, source_session_id, created_at) VALUES (?, ?, ?, ?, ?)`).run(personaId, t, source, sessionId, now).lastInsertRowid);
  trimMemory(db, personaId);
  const memory = db.prepare(`SELECT id, text, source, source_session_id, created_at FROM persona_memory WHERE id = ?`).get(id) as MemoryLine | undefined;
  // A user line can only be trimmed when the cap is all user lines and it is the oldest: say so rather than lie.
  return memory ? { ok: true, memory } : { ok: false, error: `memory is full (${MEMORY_CAP} lines)` };
}

export function editMemory(db: Database.Database, personaId: string, memoryId: unknown, line: unknown): Result<{ memory: MemoryLine }> {
  const t = text(line, MEMORY_TEXT_MAX).replace(/\s*\n\s*/g, ' ');
  if (!t) return { ok: false, error: 'the line is empty' };
  const r = db.prepare(`UPDATE persona_memory SET text = ? WHERE id = ? AND persona_id = ?`).run(t, Number(memoryId), personaId);
  if (!r.changes) return { ok: false, error: 'no such memory line' };
  return { ok: true, memory: db.prepare(`SELECT id, text, source, source_session_id, created_at FROM persona_memory WHERE id = ?`).get(Number(memoryId)) as MemoryLine };
}

export function forgetMemory(db: Database.Database, personaId: string, memoryId: unknown): boolean {
  return db.prepare(`DELETE FROM persona_memory WHERE id = ? AND persona_id = ?`).run(Number(memoryId), personaId).changes > 0;
}

/**
 * `loom persona lessons`: up to 3 trimmed, non-empty lessons from a finished chat, filed under the
 * agent that owns it. Returns the agent id, or an error when no agent owns the chat.
 */
export function addLessons(db: Database.Database, sessionId: string, lessons: unknown, now: number = Date.now()): Result<{ persona_id: string; added: number }> {
  if (!sessionId) return { ok: false, error: 'session_id is required' };
  if (!Array.isArray(lessons)) return { ok: false, error: 'lessons must be a list of strings' };
  const owner = personaForChat(db, 'claude', sessionId);
  if (!owner) return { ok: false, error: 'no agent owns that chat' };
  const clean = lessons
    .filter((l): l is string => typeof l === 'string')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 3);
  let added = 0;
  for (const l of clean) {
    const r = addMemory(db, owner.persona_id, l, 'chat', sessionId, now);
    if (r.ok) added++;
  }
  db.prepare(`UPDATE persona_chats SET lessons_at = ? WHERE agent = 'claude' AND session_id = ?`).run(now, sessionId);
  return { ok: true, persona_id: owner.persona_id, added };
}

/* ------------------------------------------------------------ chats and decisions */

export function recordPersonaChat(
  db: Database.Database,
  personaId: string,
  agent: Agent,
  sessionId: string,
  opts: { origin?: Origin; from?: string; now?: number } = {},
): void {
  db.prepare(`INSERT OR IGNORE INTO persona_chats (persona_id, agent, session_id, created_at, origin, from_session_id) VALUES (?, ?, ?, ?, ?, ?)`).run(
    personaId, agent, sessionId, opts.now ?? Date.now(), opts.origin ?? 'new', opts.from ?? '',
  );
}

export function personaForChat(db: Database.Database, agent: Agent, sessionId: string): PersonaChat | null {
  return (db.prepare(`SELECT * FROM persona_chats WHERE agent = ? AND session_id = ?`).get(agent, sessionId) as PersonaChat | undefined) ?? null;
}

export function listPersonaChats(db: Database.Database, personaId: string): PersonaChat[] {
  return db.prepare(`SELECT * FROM persona_chats WHERE persona_id = ? ORDER BY created_at DESC, session_id`).all(personaId) as PersonaChat[];
}

export interface DecisionInput {
  decision: DecisionKind;
  rule: DecisionRule;
  reason: string;
  session_id?: string;
  from_session_id?: string;
}

export function logDecision(db: Database.Database, personaId: string, message: string, d: DecisionInput, now: number = Date.now()): void {
  db.prepare(`INSERT INTO persona_decisions (persona_id, at, message, decision, rule, reason, session_id, from_session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    personaId, now, message.slice(0, MESSAGE_STORE_MAX), d.decision, d.rule, d.reason.slice(0, 300), d.session_id ?? '', d.from_session_id ?? '',
  );
}

export function recentDecisions(db: Database.Database, personaId: string, n = 10): DecisionRow[] {
  return db.prepare(`SELECT id, persona_id, at, substr(message, 1, ?) AS message, decision, rule, reason, session_id, from_session_id FROM persona_decisions WHERE persona_id = ? ORDER BY id DESC LIMIT ?`).all(MESSAGE_LIST_MAX, personaId, n) as DecisionRow[];
}

/** The newest decision that named this chat, whole (full message), for "switch". */
export function latestDecisionRow(db: Database.Database, sessionId: string): DecisionRow | null {
  return (db.prepare(`SELECT * FROM persona_decisions WHERE session_id = ? ORDER BY id DESC LIMIT 1`).get(sessionId) as DecisionRow | undefined) ?? null;
}

/** The newest decision that named this chat, for the chat header's line. */
export function decisionForChat(db: Database.Database, sessionId: string): { decision: DecisionKind; rule: DecisionRule; reason: string } | null {
  return (db.prepare(`SELECT decision, rule, reason FROM persona_decisions WHERE session_id = ? ORDER BY id DESC LIMIT 1`).get(sessionId) as { decision: DecisionKind; rule: DecisionRule; reason: string } | undefined) ?? null;
}

/* ------------------------------------------------------------ the board's view */

/** The slice of a chat view the agent code needs. dashboard.ts ChatView satisfies it. */
export interface ChatLite {
  agent: Agent;
  session_id: string;
  title: string;
  last_active_at: number;
  overview?: string;
  /** Read by the router: the PR this chat owns, and where its transcript lives. */
  pr_url?: string;
  jsonl_path?: string;
}

/** The slice of a live pane the state needs. dashboard.ts LiveLoc satisfies it. */
export interface LiveLite {
  running: boolean;
  working?: boolean;
}

export type ChatState = 'working' | 'your_turn' | 'not_running';
export type PersonaState = 'working' | 'your_turn' | 'asleep';

export interface PersonaChatView {
  agent: Agent;
  session_id: string;
  title: string;
  state: ChatState;
  last_active_at: number;
  origin: Origin;
  from_session_id: string;
}

export interface PersonaView {
  id: string;
  handle: string;
  name: string;
  area: string;
  brief: string;
  project_dir: string;
  avatar: AvatarTraits;
  avatar_svg: string;
  memory_cap: number;
  state: PersonaState;
  chats: PersonaChatView[];
  memory: MemoryLine[];
  decisions: DecisionRow[];
}

const key = (agent: string, sid: string) => `${agent}:${sid}`;

function chatState(live: LiveLite | undefined): ChatState {
  if (!live || !live.running) return 'not_running';
  return live.working ? 'working' : 'your_turn';
}

function stateOf(chats: { state: ChatState }[]): PersonaState {
  if (chats.some((c) => c.state === 'working')) return 'working';
  return chats.some((c) => c.state === 'your_turn') ? 'your_turn' : 'asleep';
}

/** One agent's chats, newest activity first. A chat Loom has not indexed yet shows with an empty title and its launch time. */
export function personaChats(db: Database.Database, personaId: string, views: ChatLite[], live: Record<string, LiveLite>): PersonaChatView[] {
  const byKey = new Map(views.map((v) => [key(v.agent, v.session_id), v]));
  return listPersonaChats(db, personaId)
    .map((c) => {
      const v = byKey.get(key(c.agent, c.session_id));
      return {
        agent: c.agent,
        session_id: c.session_id,
        title: v?.title ?? '',
        state: chatState(live[key(c.agent, c.session_id)]),
        last_active_at: Math.max(v?.last_active_at ?? 0, c.created_at),
        origin: c.origin,
        from_session_id: c.from_session_id,
      };
    })
    .sort((a, b) => b.last_active_at - a.last_active_at);
}

export function personaViews(db: Database.Database, views: ChatLite[], live: Record<string, LiveLite>): PersonaView[] {
  return listPersonas(db).map((p) => {
    const chats = personaChats(db, p.id, views, live);
    return {
      id: p.id, handle: p.handle, name: p.name, area: p.area, brief: p.brief, project_dir: p.project_dir,
      avatar: p.avatar, avatar_svg: renderAvatarSvg(p.avatar), memory_cap: MEMORY_CAP,
      state: stateOf(chats), chats, memory: listMemory(db, p.id), decisions: recentDecisions(db, p.id, 10),
    };
  });
}

export interface PersonaSummary {
  id: string;
  handle: string;
  name: string;
  area: string;
  avatar_svg: string;
  state: PersonaState;
  /** Newest activity across the agent's chats (ms); 0 when it has none. */
  last_active_at: number;
}

/** Agents that need you come first, then the most recently active; ties keep their stored order. */
export function shelfOrder<T extends { state: PersonaState; last_active_at: number }>(list: T[]): T[] {
  const rank = (s: PersonaState) => (s === 'your_turn' ? 0 : 1);
  return list
    .map((p, i) => ({ p, i }))
    .sort((a, b) => rank(a.p.state) - rank(b.p.state) || b.p.last_active_at - a.p.last_active_at || a.i - b.i)
    .map((x) => x.p);
}

/** The board payload's `personas`, `persona_chats` and the shelf, in one pass. */
export function boardPersonas(db: Database.Database, views: ChatLite[], live: Record<string, LiveLite>): {
  personas: PersonaSummary[];
  persona_chats: Record<string, { persona_id: string; origin: Origin; from_session_id: string; decision: { decision: DecisionKind; rule: DecisionRule; reason: string } | null }>;
} {
  const personas: PersonaSummary[] = [];
  const map: ReturnType<typeof boardPersonas>['persona_chats'] = {};
  for (const p of listPersonas(db)) {
    const chats = personaChats(db, p.id, views, live);
    personas.push({ id: p.id, handle: p.handle, name: p.name, area: p.area, avatar_svg: renderAvatarSvg(p.avatar), state: stateOf(chats), last_active_at: chats.reduce((m, c) => Math.max(m, c.last_active_at), 0) });
  }
  for (const c of db.prepare(`SELECT * FROM persona_chats`).all() as PersonaChat[]) {
    map[key(c.agent, c.session_id)] = { persona_id: c.persona_id, origin: c.origin, from_session_id: c.from_session_id, decision: decisionForChat(db, c.session_id) };
  }
  return { personas: shelfOrder(personas), persona_chats: map };
}

export interface PersonaTag {
  handle: string;
  name: string;
  avatar_svg: string;
}

/** The phone's tag for a chat that belongs to an agent: `agent:session` -> {handle, name, avatar_svg}. */
export function personaTags(db: Database.Database): Map<string, PersonaTag> {
  const byId = new Map(listPersonas(db).map((p) => [p.id, { handle: p.handle, name: p.name, avatar_svg: renderAvatarSvg(p.avatar) }]));
  const out = new Map<string, PersonaTag>();
  for (const c of db.prepare(`SELECT persona_id, agent, session_id FROM persona_chats`).all() as { persona_id: string; agent: string; session_id: string }[]) {
    const t = byId.get(c.persona_id);
    if (t) out.set(key(c.agent, c.session_id), t);
  }
  return out;
}

/* ------------------------------------------------------------ the system prompt */

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);

/** Plain text that rides every launch of an agent's chat, new or resumed, as --append-system-prompt. */
export function buildSystemPrompt(db: Database.Database, persona: Persona, views: ChatLite[], live: Record<string, LiveLite> = {}): string {
  const lines: string[] = [];
  lines.push(`You are ${persona.name} (@${persona.handle}), a long-lived agent in Loom.`);
  if (persona.area) lines.push(`Your area: ${persona.area}.`);
  lines.push('You carry what you have learned from chat to chat, and the user addresses you by writing @' + persona.handle + '.', '');
  const brief = clip(persona.brief, 2500);
  if (brief) lines.push('Your brief', brief, '');
  const memory = listMemory(db, persona.id);
  if (memory.length) {
    lines.push('What you have learned');
    // Newest lines win when they do not all fit.
    let budget = 2200;
    const kept: string[] = [];
    for (const m of [...memory].reverse()) {
      const l = '- ' + m.text;
      if (budget - l.length < 0) break;
      budget -= l.length + 1;
      kept.push(l);
    }
    lines.push(...kept.reverse(), '');
  }
  const chats = personaChats(db, persona.id, views, live).slice(0, RECENT_CHATS);
  if (chats.length) {
    lines.push('Your recent chats (newest first)');
    for (const c of chats) lines.push(`- ${clip(c.title || 'Untitled', 80)} (${day(c.last_active_at)}) ${c.session_id}`);
    lines.push('');
  }
  lines.push(
    'When the user says the work is done, or the chat is wrapping up, record 0 to 3 durable lessons worth keeping for next time (a rule, a preference, a gotcha; not a log of what you did) with:',
    `loom persona lessons "<lesson>" "<another lesson>"`,
    'Record nothing when there is nothing durable to keep.',
  );
  return clip(lines.join('\n'), SYSTEM_PROMPT_MAX);
}

/** Writes the prompt to $LOOM_HOME/personas/<id>/system.md and returns the path. */
export function writeSystemPrompt(db: Database.Database, persona: Persona, views: ChatLite[], live: Record<string, LiveLite> = {}, home: string = TOOL_DIR): string {
  const dir = path.join(home, 'personas', persona.id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'system.md');
  fs.writeFileSync(file, buildSystemPrompt(db, persona, views, live) + '\n');
  return file;
}

/* ------------------------------------------------------------ routing */

export interface ParsedAt {
  /** As typed, lowercased. */
  name: string;
  /** The message after the name, with a leading `new` or `continue` taken off. */
  rest: string;
  explicit: 'new' | 'continue' | null;
}

/** `@name rest`. The name is letters, digits and hyphens; a leading `new` / `continue` word picks the rule. */
export function parseAtMessage(input: string): ParsedAt | null {
  const m = /^\s*@([A-Za-z0-9-]+)(?:\s+([\s\S]*))?$/.exec(input);
  if (!m) return null;
  let rest = (m[2] ?? '').trim();
  let explicit: ParsedAt['explicit'] = null;
  const w = /^(new|continue)(?=\s|$)\s*/i.exec(rest);
  if (w) {
    explicit = w[1].toLowerCase() as 'new' | 'continue';
    rest = rest.slice(w[0].length).trim();
  }
  return { name: m[1].toLowerCase(), rest, explicit };
}

export interface RouteChat {
  agent: Agent;
  session_id: string;
  last_active_at: number;
  title?: string;
  overview?: string;
  /** In a live pane right now (working or waiting on you). */
  running?: boolean;
  pr_url?: string;
  jsonl_path?: string;
}

export interface RouteFacts {
  /** The handles of every agent. */
  handles: string[];
  /** Names of running panes (@name) that are not agents' (they contain a hyphen). */
  paneNames: string[];
  /** The addressed agent's chats, newest activity first. */
  chats: RouteChat[];
  /** Session id that owns the Slack thread the message links, when any chat does. */
  threadOwner?: string;
}

export type RouteDecision =
  | { kind: 'unknown'; error: string }
  | { kind: 'empty'; error: string }
  | { kind: 'relay'; paneName: string; text: string; rule: 'pane_name'; reason: string }
  | { kind: 'resume'; handle: string; text: string; agent: Agent; session_id: string; rule: DecisionRule; reason: string }
  | { kind: 'handoff'; handle: string; text: string; from: RouteChat; rule: 'too_big' | 'too_old'; reason: string }
  | { kind: 'new'; handle: string; text: string; rule: DecisionRule; reason: string };

/**
 * Pure and synchronous: rule 1 (explicit), the default new chat, and the pane-name relay.
 * decideRouteAsync() below adds the work-item and model rules and the refusals before the default.
 */
export function decideRoute(parsed: ParsedAt, facts: RouteFacts): RouteDecision {
  const { name } = parsed;
  if (facts.handles.includes(name)) {
    if (!parsed.rest) return { kind: 'empty', error: 'say what you want after the name' };
    const last = facts.chats[0];
    if (parsed.explicit === 'continue') {
      if (last) return { kind: 'resume', handle: name, text: parsed.rest, agent: last.agent, session_id: last.session_id, rule: 'explicit', reason: `You said continue, so it picked up @${name}'s latest chat.` };
      return { kind: 'new', handle: name, text: parsed.rest, rule: 'explicit', reason: `You said continue, but @${name} has no earlier chat, so it started a new one.` };
    }
    if (parsed.explicit === 'new') return { kind: 'new', handle: name, text: parsed.rest, rule: 'explicit', reason: 'You said new, so it started a new chat.' };
    return { kind: 'new', handle: name, text: parsed.rest, rule: 'default', reason: 'Nothing pointed at an earlier chat, so it started a new one.' };
  }
  if (name.includes('-') && facts.paneNames.includes(name)) {
    const msg = [parsed.explicit, parsed.rest].filter(Boolean).join(' ').trim();
    if (!msg) return { kind: 'empty', error: 'say what you want after the name' };
    return { kind: 'relay', paneName: name, text: msg, rule: 'pane_name', reason: `${name} is a running chat, so the message went straight into it.` };
  }
  return { kind: 'unknown', error: `no agent or running chat named ${name}` };
}

/** What the async router needs from outside: the clock, one model call, and a chat's context fill. */
export interface RouteEnv {
  now: number;
  /** One model call. Rejects or never settles when it fails; the router treats both as "no match". */
  ask(prompt: string): Promise<string>;
  /** Share of the context window used (0..1), or null when the transcript cannot be read. */
  contextFraction(chat: RouteChat): number | null;
  timeoutMs?: number;
}

export interface PrRef {
  /** `owner/repo`, lowercase, or '' for a bare `#123`. */
  repo: string;
  number: number;
}

/** Every PR the text names: GitHub PR URLs, `owner/repo#123`, `PR 123` / `PR #123` and a bare `#123`, in order. */
export function prRefsIn(text: string): PrRef[] {
  const found: { at: number; ref: PrRef }[] = [];
  const take = (re: RegExp, f: (m: RegExpExecArray) => PrRef) => {
    for (const m of text.matchAll(re)) found.push({ at: m.index ?? 0, ref: f(m as RegExpExecArray) });
  };
  take(/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/g, (m) => ({ repo: m[1].toLowerCase(), number: Number(m[2]) }));
  take(/(?<![\w/.-])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)\b/g, (m) => ({ repo: m[1].toLowerCase(), number: Number(m[2]) }));
  take(/\b(?:PR|pull request)\s*#?(\d+)\b/gi, (m) => ({ repo: '', number: Number(m[1]) }));
  take(/(?<![\w/&-])#(\d+)\b/g, (m) => ({ repo: '', number: Number(m[1]) }));
  found.sort((a, b) => a.at - b.at);
  const seen = new Set<string>();
  return found.map((f) => f.ref).filter((r) => (seen.has(`${r.repo}#${r.number}`) ? false : (seen.add(`${r.repo}#${r.number}`), true)));
}

function ownsPr(chat: RouteChat, ref: PrRef): boolean {
  const m = /github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/.exec(chat.pr_url ?? '');
  if (!m || Number(m[2]) !== ref.number) return false;
  return !ref.repo || m[1].toLowerCase() === ref.repo;
}

/** Rule 2: a chat that owns a PR or Slack thread the message names. First named item wins; newest chat wins a tie. */
export function findWorkItem(text: string, facts: Pick<RouteFacts, 'chats' | 'threadOwner'>): { chat: RouteChat; reason: string } | null {
  for (const ref of prRefsIn(text)) {
    const chat = facts.chats.find((c) => ownsPr(c, ref));
    if (chat) return { chat, reason: `Your message names PR #${ref.number}, which that chat owns.` };
  }
  const t = facts.threadOwner ? facts.chats.find((c) => c.session_id === facts.threadOwner) : undefined;
  if (t) return { chat: t, reason: 'Your message links a Slack thread, which that chat owns.' };
  return null;
}

function ageLabel(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m} min ago`;
  if (m < 60 * 48) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} days ago`;
}

const flat = (s: string, n: number) => s.replace(/\s+/g, ' ').trim().slice(0, n);

/** The one model call for rules 3 and 4: the message and the newest chats, strict JSON back. */
export function buildRoutePrompt(message: string, chats: RouteChat[], now: number): string {
  const lines = chats.slice(0, RECENT_CHATS).map((c) =>
    `- id: ${c.session_id} | title: ${flat(c.title || '(untitled)', 120)} | overview: ${flat(c.overview || '(none)', 300)} | ${c.running ? 'running now' : 'not running'} | last active ${ageLabel(now - c.last_active_at)}`,
  );
  return (
    'You route a message to one of an assistant\'s earlier chats, or to none of them.\n' +
    'Pick a chat only when the message clearly continues that chat\'s specific piece of work. ' +
    'Sharing a general area is not enough; when unsure, answer null, because starting a fresh chat is cheap and continuing the wrong one is not.\n\n' +
    `<chats>\n${lines.join('\n')}\n</chats>\n\n<message>\n${message.slice(0, 2000)}\n</message>\n\n` +
    'Answer with one JSON object and nothing else: {"chat": "<id from the list>" | null, "confident": true | false, "why": "<one short sentence>"}'
  );
}

/** First JSON object in the model's output, to a chat from the list. Anything else is no match. */
export function parseRouteAnswer(out: string, chats: RouteChat[]): { chat: RouteChat; why: string } | null {
  const m = /\{[\s\S]*?\}/.exec(out);
  if (!m) return null;
  let j: { chat?: unknown; confident?: unknown; why?: unknown };
  try {
    j = JSON.parse(m[0]);
  } catch {
    return null;
  }
  if (!j || typeof j.chat !== 'string' || j.confident !== true) return null;
  const chat = chats.find((c) => c.session_id === j.chat);
  if (!chat) return null;
  return { chat, why: typeof j.why === 'string' ? flat(j.why, 160).replace(/[.\s]+$/, '') : '' };
}

async function askModel(env: RouteEnv, prompt: string): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      env.ask(prompt),
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error('timed out')), env.timeoutMs ?? MODEL_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const nameOf = (c: RouteChat) => (c.title ? `"${flat(c.title, 80)}"` : 'an earlier chat');

/**
 * The whole decision: decideRoute's rules, then work item (2), the model (3 and 4), then the refusal that turns
 * a resume of a stale or overfull chat into a handoff. Touches nothing: `env` carries the model and the clock.
 */
export async function decideRouteAsync(parsed: ParsedAt, facts: RouteFacts, env: RouteEnv): Promise<RouteDecision> {
  const base = decideRoute(parsed, facts);
  if (base.kind !== 'new' && base.kind !== 'resume') return base;
  if (base.kind === 'new' && base.rule === 'explicit') return base;

  let pick: { chat: RouteChat; rule: DecisionRule; reason: string } | null = null;
  if (base.kind === 'resume') {
    const chat = facts.chats.find((c) => c.session_id === base.session_id)!;
    pick = { chat, rule: 'explicit', reason: base.reason };
  } else {
    const w = findWorkItem(base.text, facts);
    if (w) pick = { chat: w.chat, rule: 'work_item', reason: w.reason };
    else if (facts.chats.length) {
      const recent = facts.chats.slice(0, RECENT_CHATS);
      const out = await askModel(env, buildRoutePrompt(base.text, recent, env.now));
      const hit = out === null ? null : parseRouteAnswer(out, recent);
      if (hit) {
        const why = hit.why ? `: ${hit.why}` : '';
        pick = hit.chat.running
          ? { chat: hit.chat, rule: 'live_topic', reason: `This looks like the running chat ${nameOf(hit.chat)}${why}.` }
          : { chat: hit.chat, rule: 'model', reason: `This continues ${nameOf(hit.chat)}${why}.` };
      }
    }
  }
  if (!pick) return base;

  const { chat } = pick;
  const resume: RouteDecision = { kind: 'resume', handle: base.handle, text: base.text, agent: chat.agent, session_id: chat.session_id, rule: pick.rule, reason: pick.reason };
  if (chat.running) return resume;
  const idle = env.now - chat.last_active_at;
  let rule: 'too_big' | 'too_old' | null = null;
  let because = '';
  if (idle > IDLE_REFUSE_MS) {
    rule = 'too_old';
    because = `has been idle for ${Math.floor(idle / 86400000)} days`;
  } else {
    const f = env.contextFraction(chat);
    if (f !== null && f > CONTEXT_REFUSE_FRACTION) {
      rule = 'too_big';
      because = `is ${Math.round(f * 100)}% full`;
    }
  }
  if (!rule) return resume;
  const lead = pick.rule === 'explicit' ? `You said continue, but ${nameOf(chat)}` : `The best match was ${nameOf(chat)}, but it`;
  return { kind: 'handoff', handle: base.handle, text: base.text, from: chat, rule, reason: `${lead} ${because}, so it started a new chat and carried a summary over.` };
}

/** The first prompt of a handoff chat: what the old chat was, where it stopped, then the user's message. */
export function buildHandoff(old: { title?: string; overview?: string }, lastAssistant: string, message: string): string {
  const last = lastAssistant.trim();
  const tail = last.length > HANDOFF_TAIL_MAX ? '…' + last.slice(-HANDOFF_TAIL_MAX) : last;
  return (
    `[Handoff from your earlier chat "${flat(old.title || 'untitled', 120)}", which was too old or too full to resume.]\n` +
    (old.overview ? `Overview: ${flat(old.overview, 600)}\n` : '') +
    (tail ? `Its last message:\n${tail}\n` : '') +
    `\n[New message]\n${message}`
  );
}

/* ------------------------------------------------------------ the face */

export interface AvatarTraits {
  /** What the agent is. Only a human has skin, hair and a beard; every other kind is drawn in `color`. */
  kind: 'human' | 'robot' | 'alien' | 'cat' | 'dog' | 'fox' | 'bear' | 'rabbit';
  bg: string;
  /** Body color of every kind but human. */
  color: string;
  skin: string;
  hair_color: string;
  hair: 'short' | 'long' | 'curly' | 'bun' | 'bald' | 'spiky';
  eyes: 'dot' | 'smile' | 'wide';
  mouth: 'smile' | 'grin' | 'flat' | 'open';
  accessory: 'none' | 'glasses' | 'headphones' | 'cap' | 'earring' | 'mustache' | 'beard';
  /** The agent's own drawing: cleaned SVG shapes on a 64 by 64 canvas. When set, it is the face and the traits are only the fallback. */
  art?: string;
  /** What the drawing is, in the agent's words ("a lighthouse with a warm beam"). */
  what?: string;
}

export const AVATAR_KIND = ['human', 'robot', 'alien', 'cat', 'dog', 'fox', 'bear', 'rabbit'] as const;
export const AVATAR_COLOR = ['#aab2c0', '#7bc96f', '#f0a24a', '#a78bfa', '#5fb4f0', '#ef7d76', '#f2cf5b', '#a9744f', '#eef0f6', '#6b7180', '#ff9ec4', '#4cc7b3'] as const;
export const AVATAR_BG = ['#5b6cff', '#e0558a', '#2fb5a0', '#f0993a', '#8b5cf6', '#3aa0e8', '#c9a227', '#e5645c'] as const;
export const AVATAR_SKIN = ['#fddbc0', '#f5c6a0', '#e0a878', '#c68b5c', '#9a6440', '#6b4430'] as const;
export const AVATAR_HAIR_COLOR = ['#2b2230', '#5a3a28', '#8a5a34', '#c9892f', '#e8c36a', '#b5412f', '#9aa3b2'] as const;
export const AVATAR_HAIR = ['short', 'long', 'curly', 'bun', 'bald', 'spiky'] as const;
export const AVATAR_EYES = ['dot', 'smile', 'wide'] as const;
export const AVATAR_MOUTH = ['smile', 'grin', 'flat', 'open'] as const;
export const AVATAR_ACCESSORY = ['none', 'glasses', 'headphones', 'cap', 'earring', 'mustache', 'beard'] as const;

function fnv(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/** A face picked from the seed alone: the same seed is always the same face. */
export function seededAvatar(seed: string): AvatarTraits {
  const pick = <T>(list: readonly T[], salt: string): T => list[fnv(seed + '|' + salt) % list.length];
  return fitKind({
    kind: pick(AVATAR_KIND, 'kind'),
    bg: pick(AVATAR_BG, 'bg'),
    color: pick(AVATAR_COLOR, 'color'),
    skin: pick(AVATAR_SKIN, 'skin'),
    hair_color: pick(AVATAR_HAIR_COLOR, 'hc'),
    hair: pick(AVATAR_HAIR, 'hair'),
    eyes: pick(AVATAR_EYES, 'eyes'),
    mouth: pick(AVATAR_MOUTH, 'mouth'),
    accessory: pick(AVATAR_ACCESSORY, 'acc'),
  });
}

/** Backgrounds a body color would vanish into. */
const BG_CLASH: Record<string, string[]> = {
  '#a78bfa': ['#8b5cf6', '#5b6cff'], '#5fb4f0': ['#3aa0e8', '#5b6cff'], '#f0a24a': ['#f0993a', '#c9a227'], '#f2cf5b': ['#c9a227', '#f0993a'],
  '#ef7d76': ['#e5645c', '#e0558a'], '#4cc7b3': ['#2fb5a0'], '#ff9ec4': ['#e0558a'], '#7bc96f': ['#2fb5a0'],
};

/** Only a human grows a beard, and no other kind sits on a background of its own color. */
function fitKind(t: AvatarTraits): AvatarTraits {
  if (t.kind === 'human') return t;
  const clash = BG_CLASH[t.color] ?? [];
  const at = AVATAR_BG.findIndex((b) => b === t.bg);
  const bg = clash.includes(t.bg) ? (AVATAR_BG.slice(at + 1).concat(AVATAR_BG.slice(0, at)).find((b) => !clash.includes(b)) ?? t.bg) : t.bg;
  return { ...t, bg, accessory: t.accessory === 'beard' ? 'none' : t.accessory };
}

/** Always a valid traits object: every field that is missing or not in its palette comes from `fallback`. */
export function normalizeAvatar(x: unknown, fallback: AvatarTraits = seededAvatar('loom')): AvatarTraits {
  const o = x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : {};
  const one = <T extends string>(list: readonly T[], v: unknown, dflt: T): T => {
    const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
    return list.find((i) => i.toLowerCase() === s) ?? dflt;
  };
  // Faces saved before there were kinds have hair and no kind: they stay human.
  const kindDflt = AVATAR_HAIR.some((h) => h === o.hair) ? 'human' : fallback.kind;
  const art = cleanArt(o.art);
  const what = art && typeof o.what === 'string' ? o.what.replace(/[^A-Za-z0-9 ,.'-]/g, '').trim().slice(0, 80) : '';
  return fitKind({
    ...(art ? { art } : {}),
    ...(what ? { what } : {}),
    kind: one(AVATAR_KIND, o.kind, kindDflt),
    bg: one(AVATAR_BG, o.bg, fallback.bg),
    color: one(AVATAR_COLOR, o.color, fallback.color),
    skin: one(AVATAR_SKIN, o.skin, fallback.skin),
    hair_color: one(AVATAR_HAIR_COLOR, o.hair_color, fallback.hair_color),
    hair: one(AVATAR_HAIR, o.hair, fallback.hair),
    eyes: one(AVATAR_EYES, o.eyes, fallback.eyes),
    mouth: one(AVATAR_MOUTH, o.mouth, fallback.mouth),
    accessory: one(AVATAR_ACCESSORY, o.accessory, fallback.accessory),
  });
}

/* An agent may draw its own face. What it sends is model output, so only plain shapes with plain values get through. */
const ART_TAGS = new Set(['g', 'path', 'circle', 'ellipse', 'rect', 'line', 'polygon', 'polyline']);
const ART_ATTRS = new Set([
  'd', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'width', 'height', 'points', 'fill', 'stroke', 'stroke-width', 'stroke-linecap',
  'stroke-linejoin', 'stroke-dasharray', 'fill-opacity', 'stroke-opacity', 'opacity', 'transform', 'fill-rule', 'clip-rule',
]);
export const ART_MAX = 9000;
const ART_OPEN = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="40" height="40" role="img" aria-hidden="true">';

/**
 * The shapes of an agent's drawing, rebuilt from scratch: only the tags and attributes above, values made of
 * plain characters, properly nested, no text. Anything else is dropped. '' when nothing drawable is left, the
 * nesting is broken or it is too long. Cleaning a cleaned drawing gives the same drawing.
 */
export function cleanArt(raw: unknown): string {
  if (typeof raw !== 'string' || !raw) return '';
  const outer = /<svg[^>]*>([\s\S]*)<\/svg>/i.exec(raw);
  const body = outer ? outer[1] : raw;
  const tag = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:\s+[a-zA-Z][a-zA-Z0-9:-]*\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  const attr = /([a-zA-Z][a-zA-Z0-9:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  const stack: string[] = [];
  let out = '';
  let shapes = 0;
  for (let m = tag.exec(body); m; m = tag.exec(body)) {
    const [, close, name, attrs, selfClose] = m;
    if (!ART_TAGS.has(name)) continue;
    if (close) {
      if (stack.pop() !== name) return '';
      out += '</' + name + '>';
      continue;
    }
    let kept = '';
    for (let a = attr.exec(attrs); a; a = attr.exec(attrs)) {
      const v = (a[2] ?? a[3] ?? '').replace(/\s+/g, ' ').trim();
      if (!ART_ATTRS.has(a[1]) || v.length > 3000 || !/^[#a-zA-Z0-9 .,()%+-]*$/.test(v) || /url|script|expression/i.test(v)) continue;
      kept += ' ' + a[1] + '="' + v + '"';
    }
    if (name !== 'g') shapes++;
    if (selfClose) out += '<' + name + kept + '/>';
    else {
      stack.push(name);
      out += '<' + name + kept + '>';
    }
  }
  if (stack.length || !shapes || out.length > ART_MAX) return '';
  return out;
}

/** What a face is, in a few words, for telling other agents what is taken. */
export function faceLabel(t: AvatarTraits): string {
  return t.what || (t.kind === 'human' ? 'a cartoon person' : 'a cartoon ' + t.kind);
}

const INK = '#2b2230';
const LIP = '#7a3040';

const OUTLINE = 'stroke="#2b2230" stroke-opacity="0.2" stroke-width="0.6"';
const SHADE = '#00000026';
const PINK = '#ff9ec4';

/** What sits behind the head of a kind that is not human: ears and antennae. */
function kindBack(t: AvatarTraits): string {
  const c = t.color;
  switch (t.kind) {
    case 'robot':
      return (
        '<path d="M20 8.6V4.6" stroke="#2d3142" stroke-width="1.2" stroke-linecap="round"/><circle cx="20" cy="3.9" r="1.7" fill="#f5c542"/>' +
        [8.2, 28.8].map((x) => `<rect x="${x}" y="15.6" width="3" height="6" rx="1.2" fill="${c}"/><rect x="${x}" y="15.6" width="3" height="6" rx="1.2" fill="${SHADE}"/>`).join('')
      );
    case 'alien':
      return `<path d="M15.6 8.6L12.6 3.8M24.4 8.6L27.4 3.8" stroke="${c}" stroke-width="1.2" stroke-linecap="round"/><circle cx="12.4" cy="3.5" r="1.5" fill="${c}"/><circle cx="27.6" cy="3.5" r="1.5" fill="${c}"/>`;
    case 'cat':
      return `<path d="M11.2 14.6L10.6 5.4L17.6 10Z" fill="${c}" ${OUTLINE}/><path d="M28.8 14.6L29.4 5.4L22.4 10Z" fill="${c}" ${OUTLINE}/><path d="M12.4 12.4L12.1 7.8L15.6 10.2Z" fill="${PINK}"/><path d="M27.6 12.4L27.9 7.8L24.4 10.2Z" fill="${PINK}"/>`;
    case 'fox':
      return `<path d="M10.4 15L9.4 4.4L17.4 9.6Z" fill="${c}" ${OUTLINE}/><path d="M29.6 15L30.6 4.4L22.6 9.6Z" fill="${c}" ${OUTLINE}/><path d="M11.8 12L11.4 7.4L15 9.8Z" fill="${INK}" fill-opacity="0.7"/><path d="M28.2 12L28.6 7.4L25 9.8Z" fill="${INK}" fill-opacity="0.7"/>`;
    case 'bear':
      return [12.2, 27.8].map((x) => `<circle cx="${x}" cy="10.6" r="3.6" fill="${c}" ${OUTLINE}/><circle cx="${x}" cy="10.6" r="1.8" fill="${SHADE}"/>`).join('');
    case 'rabbit':
      return [-1, 1].map((dir) => {
        const ex = 20 + dir * 4.6;
        return `<ellipse cx="${ex}" cy="7.6" rx="2.7" ry="6.2" transform="rotate(${dir * 8} ${ex} 7.6)" fill="${c}" ${OUTLINE}/><ellipse cx="${ex}" cy="7.8" rx="1.2" ry="4.2" transform="rotate(${dir * 8} ${ex} 7.8)" fill="${PINK}"/>`;
      }).join('');
    default:
      return '';
  }
}

/** The head itself, with whatever is part of the face (a muzzle, a nose, a screen). */
function kindHead(t: AvatarTraits): string {
  const c = t.color;
  const nose = (y: number) => `<ellipse cx="20" cy="${y}" rx="1.6" ry="1.15" fill="${INK}"/>`;
  const pinkNose = '<path d="M19 21.4H21L20 22.6Z" fill="#e0708a"/>';
  const muzzle = (ry: number) => `<ellipse cx="20" cy="23.8" rx="${ry + 1.2}" ry="${ry}" fill="#ffffff" fill-opacity="0.6"/>`;
  switch (t.kind) {
    case 'robot':
      return `<rect x="10.6" y="8.4" width="18.8" height="19.8" rx="4.6" fill="${c}" ${OUTLINE}/><path d="M14 11.4H26" stroke="${SHADE}" stroke-width="1.2" stroke-linecap="round"/><rect x="12.6" y="14.2" width="14.8" height="13" rx="3.2" fill="#ffffff" fill-opacity="0.62"/>`;
    case 'alien':
      return `<path d="M20 6.4C28.6 6.4 31.4 13 30.4 18.6C29.4 24.4 24.6 28.4 20 28.4S10.6 24.4 9.6 18.6C8.6 13 11.4 6.4 20 6.4Z" fill="${c}" ${OUTLINE}/>`;
    case 'cat':
      return `<ellipse cx="20" cy="18.6" rx="9.4" ry="8.8" fill="${c}" ${OUTLINE}/>${pinkNose}<path d="M9.4 21.2L13 21.8M9.6 23.8L13 23.2M30.6 21.2L27 21.8M30.4 23.8L27 23.2" stroke="${INK}" stroke-opacity="0.5" stroke-width="0.6" stroke-linecap="round"/>`;
    case 'dog':
      return (
        `<ellipse cx="20" cy="18.4" rx="8.8" ry="9.4" fill="${c}" ${OUTLINE}/>` +
        [[10.9, 10], [29.1, -10]].map(([x, r]) => `<ellipse cx="${x}" cy="16.6" rx="3" ry="6.2" transform="rotate(${r} ${x} 16.6)" fill="${c}"/><ellipse cx="${x}" cy="16.6" rx="3" ry="6.2" transform="rotate(${r} ${x} 16.6)" fill="${SHADE}"/>`).join('') +
        muzzle(4) + nose(21.5)
      );
    case 'fox':
      return `<path d="M20 8.4C26 8.4 30 12 30 17C30 22 25 28.4 20 28.4S10 22 10 17C10 12 14 8.4 20 8.4Z" fill="${c}" ${OUTLINE}/><path d="M10.6 19C13 21 16 22 20 22S27 21 29.4 19C28.6 24 24.4 28.4 20 28.4S11.4 24 10.6 19Z" fill="#ffffff" fill-opacity="0.8"/>${nose(22)}`;
    case 'bear':
      return `<circle cx="20" cy="18.6" r="9.6" fill="${c}" ${OUTLINE}/>${muzzle(3.6)}${nose(21.4)}`;
    case 'rabbit':
      return `<ellipse cx="20" cy="19" rx="9" ry="8.6" fill="${c}" ${OUTLINE}/>${muzzle(3.2)}${pinkNose}`;
    default:
      return '';
  }
}

/** A beard sits under the mouth, so it is drawn before it. */
function beardSvg(t: AvatarTraits): string {
  if (t.kind !== 'human' || t.accessory !== 'beard') return '';
  return `<path d="M11.6 19.6C12 26 15.6 28.4 20 28.4S28 26 28.4 19.6C26.8 22.4 25 22.2 23.8 22C22 21.6 18 21.6 16.2 22C15 22.2 13.2 22.4 11.6 19.6Z" fill="${t.hair_color}"/>`;
}

function hairBack(t: AvatarTraits): string {
  if (t.kind !== 'human') return kindBack(t);
  const c = t.hair_color;
  switch (t.hair) {
    case 'long':
      return `<path d="M10.2 18.5C9.6 8.5 14.5 6.6 20 6.6S30.4 8.5 29.8 18.5L31 31C26.5 32.4 13.5 32.4 9 31Z" fill="${c}"/>`;
    case 'curly':
      return [[11.2, 14], [14.6, 9.6], [20, 8.2], [25.4, 9.6], [28.8, 14], [10.6, 19.4], [29.4, 19.4]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="3.9" fill="${c}"/>`).join('');
    case 'bun':
      return `<circle cx="20" cy="6.2" r="3.7" fill="${c}"/>`;
    default:
      return '';
  }
}

function hairFront(t: AvatarTraits): string {
  if (t.kind !== 'human') return '';
  const c = t.hair_color;
  switch (t.hair) {
    case 'short':
    case 'long':
    case 'bun':
      return `<path d="M11 17.4C10.4 9.6 14.4 7.6 20 7.6S29.6 9.6 29 17.4C27.6 14 24.4 12.6 20 12.6S12.4 14 11 17.4Z" fill="${c}"/>`;
    case 'curly':
      return `<path d="M11.6 16.6C12 11.4 15.4 9.6 20 9.6S28 11.4 28.4 16.6C26.4 13.8 23.6 12.8 20 12.8S13.6 13.8 11.6 16.6Z" fill="${c}"/>`;
    case 'spiky':
      return `<path d="M11.2 16.4L10.6 8.8L15 11.6L16.6 6L20 10.8L23.4 6L25 11.6L29.4 8.8L28.8 16.4C27.4 13.6 24.2 12.6 20 12.6S12.6 13.6 11.2 16.4Z" fill="${c}"/>`;
    default:
      return '';
  }
}

function eyesSvg(t: AvatarTraits): string {
  const xs = [16.3, 23.7];
  switch (t.eyes) {
    case 'smile':
      return xs.map((x) => `<path d="M${x - 1.6} 19.6Q${x} 17.4 ${x + 1.6} 19.6" fill="none" stroke="${INK}" stroke-width="1.4" stroke-linecap="round"/>`).join('');
    case 'wide':
      return xs.map((x) => `<ellipse cx="${x}" cy="19" rx="2" ry="2.4" fill="#fff"/><circle cx="${x + 0.2}" cy="19.2" r="1.15" fill="${INK}"/>`).join('');
    default:
      return xs.map((x) => `<circle cx="${x}" cy="19" r="1.2" fill="${INK}"/>`).join('');
  }
}

function mouthSvg(t: AvatarTraits): string {
  switch (t.mouth) {
    case 'grin':
      return `<path d="M16.4 23.2Q20 28.2 23.6 23.2Z" fill="#fff" stroke="${INK}" stroke-width="1" stroke-linejoin="round"/>`;
    case 'flat':
      return `<path d="M17.6 24.6H22.4" stroke="${INK}" stroke-width="1.4" stroke-linecap="round"/>`;
    case 'open':
      return `<ellipse cx="20" cy="24.8" rx="2.2" ry="2.6" fill="${LIP}"/><ellipse cx="20" cy="26" rx="1.3" ry="0.9" fill="#e07a86"/>`;
    default:
      return `<path d="M16.8 23.6Q20 26.8 23.2 23.6" fill="none" stroke="${INK}" stroke-width="1.4" stroke-linecap="round"/>`;
  }
}

function accessorySvg(t: AvatarTraits): string {
  switch (t.accessory) {
    case 'glasses':
      return `<g fill="#ffffff" fill-opacity="0.18" stroke="${INK}" stroke-width="1.1"><circle cx="16.3" cy="19" r="3.2"/><circle cx="23.7" cy="19" r="3.2"/></g><path d="M19.5 18.8H20.5M13.1 18.6L11.8 17.9M26.9 18.6L28.2 17.9" stroke="${INK}" stroke-width="1.1" stroke-linecap="round"/>`;
    case 'headphones':
      return `<path d="M10.4 18.4C9.8 5.6 30.2 5.6 29.6 18.4" fill="none" stroke="#2d3142" stroke-width="2"/><rect x="8.4" y="15.6" width="3.6" height="7" rx="1.7" fill="#2d3142"/><rect x="28" y="15.6" width="3.6" height="7" rx="1.7" fill="#2d3142"/><rect x="9.2" y="17" width="1.2" height="4" rx="0.6" fill="#ff7a90"/><rect x="29.6" y="17" width="1.2" height="4" rx="0.6" fill="#ff7a90"/>`;
    case 'cap':
      return `<path d="M10.6 15.4C10.4 6.8 15 5.2 20 5.2S29.6 6.8 29.4 15.4Z" fill="#e5484d"/><path d="M19 14.2H32Q32.4 16.8 29.4 16.8H19Z" fill="#c23a40"/><circle cx="20" cy="5.4" r="1" fill="#c23a40"/>`;
    case 'earring':
      return `<circle cx="11.5" cy="23" r="1.05" fill="#f5c542" stroke="#c99a1a" stroke-width="0.4"/>`;
    case 'mustache':
      return `<path d="M15.4 22.7Q17.8 20.4 20 22.1Q22.2 20.4 24.6 22.7Q22.2 24 20 22.9Q17.8 24 15.4 22.7Z" fill="${t.kind === 'human' ? t.hair_color : INK}"/>`;
    default:
      return '';
  }
}

/**
 * A friendly memoji-style head as an inline SVG string (viewBox 0 0 40 40). Pure: no ids, script, links,
 * backslashes or backticks, so any number can sit on one page. Pass traits through normalizeAvatar first when
 * they came from outside; unknown palette values here would still draw, but the output is only guaranteed
 * for valid traits.
 */
export function renderAvatarSvg(traits: AvatarTraits): string {
  const t = normalizeAvatar(traits);
  if (t.art) return ART_OPEN + t.art + '</svg>';
  const skinShade = '#00000022';
  const human = t.kind === 'human';
  const body = human ? t.skin : t.color;
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40" width="40" height="40" role="img" aria-hidden="true">' +
    `<circle cx="20" cy="20" r="20" fill="${t.bg}"/>` +
    // Only a person has shoulders. Every other kind is a head that fills the disc.
    (human ? '' : '<g transform="translate(20 21.4) scale(1.22) translate(-20 -18.2)">') +
    hairBack(t) +
    (human
      ? // Shoulders: the bottom of the disc, so nothing needs a clip.
        '<path d="M6.2 34.5C8 29.4 14 27.2 20 27.2S32 29.4 33.8 34.5A20 20 0 0 1 6.2 34.5Z" fill="#f4f5fa"/>' +
        `<rect x="17" y="23.6" width="6" height="5" rx="2" fill="${body}"/><rect x="17" y="26" width="6" height="2.6" fill="${skinShade}"/>` +
        `<path d="M16.6 27.6L20 31L23.4 27.6Z" fill="${body}"/>`
      : '') +
    (human
      ? `<circle cx="11.7" cy="19.6" r="1.7" fill="${t.skin}"/><circle cx="28.3" cy="19.6" r="1.7" fill="${t.skin}"/>` +
        `<ellipse cx="20" cy="18.2" rx="8.6" ry="9.6" fill="${t.skin}"/>`
      : kindHead(t)) +
    hairFront(t) +
    (t.kind === 'robot' ? '' : '<circle cx="13.9" cy="22.4" r="1.7" fill="#ff7a90" fill-opacity="0.3"/><circle cx="26.1" cy="22.4" r="1.7" fill="#ff7a90" fill-opacity="0.3"/>') +
    beardSvg(t) +
    eyesSvg(t) +
    mouthSvg(t) +
    accessorySvg(t) +
    (human ? '' : '</g>') +
    '</svg>'
  );
}

/** Every combination of traits, for tests and for a preview sheet. */
export function allAvatarCombos(): AvatarTraits[] {
  const out: AvatarTraits[] = [];
  for (const kind of AVATAR_KIND)
    for (const hair of kind === 'human' ? AVATAR_HAIR : AVATAR_HAIR.slice(0, 1))
      for (const eyes of AVATAR_EYES)
        for (const mouth of AVATAR_MOUTH)
          for (const accessory of AVATAR_ACCESSORY) {
            if (kind !== 'human' && accessory === 'beard') continue;
            out.push({ ...seededAvatar('combo'), kind, hair, eyes, mouth, accessory });
          }
  return out;
}

/**
 * The agent draws its own face: one model call that answers with a line saying what it drew and an SVG.
 * Null on a failure, a timeout, or a drawing that does not survive cleanArt. Never throws.
 */
export async function drawAvatar(
  p: { name: string; area?: string; brief?: string },
  runner: ClaudeRunner,
  opts: { taken?: string[]; timeoutMs?: number; model?: string } = {},
): Promise<{ art: string; what: string } | null> {
  const taken = (opts.taken ?? []).filter(Boolean).slice(0, 20);
  const prompt =
    `You are ${p.name}, an AI agent whose area is: ${p.area || 'general work'}.\n` +
    (p.brief ? `Your brief: ${p.brief.slice(0, 600)}\n` : '') +
    '\nDesign your own avatar: a small logo that is unmistakably you. It can be anything at all: a creature, a robot, an object, a symbol, a mascot, a character, something abstract. ' +
    'There are no rules about what it is. Use your artistic license and make it cute, charming and original, the kind of mascot a good designer would be proud of. Let your name and your job inspire it.\n' +
    '\nHow it is shown: a 64 by 64 canvas cropped to a circle, usually about 30 pixels wide and sometimes 18. So use bold, simple, rounded shapes, a few strong colors, and a subject that fills the circle. ' +
    'Cover the whole canvas with a background color first. Do not draw a person from the shoulders up.\n' +
    '\nThe format is the only rule: answer with one line starting "WHAT: " that names what you drew in under ten words, then one <svg viewBox="0 0 64 64"> element and nothing else. ' +
    'Inside it use only g, path, circle, ellipse, rect, line, polygon and polyline, with plain hex colors. No text, gradients, filters, ids, classes, styles, images or scripts. Keep it under 6000 characters.' +
    (taken.length ? '\n\nOther agents already have these, so yours must be clearly different from every one of them:\n' + taken.map((t) => '- ' + t).join('\n') : '');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const out = await Promise.race([
      runner(prompt, { model: opts.model ?? 'opus' }),
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error('timed out')), opts.timeoutMs ?? 115_000);
        timer.unref?.();
      }),
    ]);
    const svg = /<svg[\s\S]*<\/svg>/i.exec(out);
    const art = svg ? cleanArt(svg[0]) : '';
    if (!art) return null;
    const what = (/WHAT:\s*(.+)/i.exec(out)?.[1] ?? '').replace(/[^A-Za-z0-9 ,.'-]/g, '').trim().slice(0, 80);
    return { art, what };
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Two faces read as the same one at tab size: the same kind, and for humans the same hair, hair color and
 * accessory, for every other kind the same body color.
 */
export function facesTooClose(a: AvatarTraits, b: AvatarTraits): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind !== 'human') return a.color === b.color;
  return a.hair === b.hair && a.hair_color === b.hair_color && a.accessory === b.accessory;
}

/**
 * `face`, changed only as far as needed to stand apart from every face in `taken`: it keeps its kind, and
 * the body color, hair, hair color, accessory and background are swapped for seeded ones until none is too close. Unchanged when it already
 * stands apart, or when no seeded pick does.
 */
export function apartFrom(face: AvatarTraits, taken: AvatarTraits[], seed: string): AvatarTraits {
  if (!taken.some((t) => facesTooClose(face, t))) return face;
  for (let k = 1; k <= 40; k++) {
    const s = seededAvatar(seed + '#' + k);
    const next = fitKind({ ...face, color: s.color, hair: s.hair, hair_color: s.hair_color, accessory: s.accessory, bg: s.bg });
    if (!taken.some((t) => facesTooClose(next, t))) return next;
  }
  return face;
}

/**
 * The agent chooses its own face. One short model call gets the name, area and brief and answers with the
 * traits as JSON; a failure, a timeout or invalid output falls back to a pick seeded by the handle (and
 * `attempt`, so "try again" differs). Never throws.
 */
export async function pickAvatar(
  p: { handle: string; name: string; area?: string; brief?: string },
  runner: ClaudeRunner,
  opts: { attempt?: number; timeoutMs?: number; taken?: AvatarTraits[] } = {},
): Promise<AvatarTraits> {
  const taken = opts.taken ?? [];
  const seed = p.handle + (opts.attempt ? ':' + opts.attempt : '');
  const fallback = apartFrom(seededAvatar(seed), taken, seed);
  const prompt =
    `You are ${p.name}, an assistant whose area is: ${p.area || 'general work'}.\n` +
    (p.brief ? `Your brief: ${p.brief.slice(0, 600)}\n` : '') +
    'Pick your own friendly cartoon face. You decide what you are: a person, a robot, an alien or an animal, whichever suits your name and your job best. ' +
    'Answer with one JSON object and nothing else, using only these values:\n' +
    `{"kind": one of ${JSON.stringify(AVATAR_KIND)}, "color": (your body color unless you are human) one of ${JSON.stringify(AVATAR_COLOR)}, "bg": one of ${JSON.stringify(AVATAR_BG)}, "skin": one of ${JSON.stringify(AVATAR_SKIN)}, "hair_color": one of ${JSON.stringify(AVATAR_HAIR_COLOR)}, ` +
    `"hair": one of ${JSON.stringify(AVATAR_HAIR)}, "eyes": one of ${JSON.stringify(AVATAR_EYES)}, "mouth": one of ${JSON.stringify(AVATAR_MOUTH)}, "accessory": one of ${JSON.stringify(AVATAR_ACCESSORY)}}\n` +
    'Skin, hair and a beard only show on a human. When you are human and your name reads as a man or a woman, or points at a known character, let the hair and any mustache or beard show it. ' +
    'Most faces wear no accessory. Pick a background that contrasts with your body color.' +
    (taken.length
      ? '\nThese faces belong to other assistants. Yours must be easy to tell apart from each of them at a glance, so prefer a kind few of them have, and never share both kind and color with one:\n' +
        taken.slice(0, 12).map((t) => JSON.stringify(t)).join('\n')
      : '');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const out = await Promise.race([
      runner(prompt, { model: 'haiku' }),
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error('timed out')), opts.timeoutMs ?? 8000);
        timer.unref?.();
      }),
    ]);
    const m = /\{[\s\S]*\}/.exec(out);
    if (!m) return fallback;
    return apartFrom(normalizeAvatar(JSON.parse(m[0]), fallback), taken, seed);
  } catch {
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/* ------------------------------------------------------------ memory upkeep */

/** What the memory ticks need from the server. Tests inject fakes: never a real model. */
export interface MemoryDeps {
  runner: ClaudeRunner;
  now(): number;
  /** Is this chat's pane live right now. */
  isRunning(agent: Agent, sessionId: string): boolean;
  /** The tail of a transcript as plain text, '' when unreadable. */
  tail(jsonlPath: string): string;
  lessonTimeoutMs?: number;
  reviewTimeoutMs?: number;
}

/** The last SWEEP_TAIL_MAX characters of a chat's conversation, one "role: text" block per turn. */
export function transcriptTail(jsonlPath: string, cap: number = SWEEP_TAIL_MAX): string {
  if (!jsonlPath) return '';
  const text = readTranscript(jsonlPath, { limit: 120 })
    .map((m) => `${m.role}: ${m.text}`)
    .join('\n\n');
  return text.length > cap ? text.slice(text.length - cap) : text;
}

/** The first balanced JSON object in model output, or null. Prose around it and code fences are fine. */
export function firstJsonObject(out: string): Record<string, unknown> | null {
  const start = out.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  for (let i = start; i < out.length; i++) {
    const ch = out[i];
    if (inStr) {
      if (ch === '\\') i++;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) {
      try {
        const v = JSON.parse(out.slice(start, i + 1));
        return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

async function askHaiku(runner: ClaudeRunner, prompt: string, timeoutMs: number): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      runner(prompt, { model: 'haiku' }),
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error('timed out')), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const oneLine = (s: string) => s.replace(/\s*\n\s*/g, ' ').trim();

export function buildLessonsPrompt(persona: Persona, memory: MemoryLine[], tail: string): string {
  return [
    `You keep the memory of ${persona.name}, an assistant whose area is: ${persona.area || 'general work'}.`,
    persona.brief ? `Its brief:\n${clip(persona.brief, 1500)}` : '',
    memory.length ? `What it already remembers:\n${memory.map((m) => '- ' + m.text).join('\n')}` : 'It remembers nothing yet.',
    `The end of a chat it just finished:\n${tail}`,
    'Pick 0 to 3 DURABLE lessons from that chat worth keeping for every future chat: decisions that were made, gotchas that cost time, the user\'s stated preferences.',
    'Not a summary of the chat. Nothing already remembered. Nothing that only matters to that one task. Each lesson is one plain sentence of at most 300 characters.',
    'Answer with one JSON object and nothing else: {"lessons": ["...", "..."]}. Use {"lessons": []} when nothing is worth keeping.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** Up to 3 lessons from the model's answer. Anything that is not the strict shape yields none. */
export function parseLessons(out: string, memory: MemoryLine[] = []): string[] {
  const obj = firstJsonObject(out);
  if (!obj || !Array.isArray(obj.lessons)) return [];
  const have = new Set(memory.map((m) => oneLine(m.text).toLowerCase()));
  const seen = new Set<string>();
  const lessons: string[] = [];
  for (const l of obj.lessons) {
    if (typeof l !== 'string') continue;
    const t = oneLine(l);
    if (!t || t.length > MEMORY_TEXT_MAX || have.has(t.toLowerCase()) || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    lessons.push(t);
    if (lessons.length === 3) break;
  }
  return lessons;
}

/**
 * Lessons for chats that ended without recording any. A chat qualifies when it is not running, has been quiet for
 * SWEEP_QUIET_MS, has real content, and nothing has been recorded for it since it last moved (`lessons_at` older than
 * `last_active_at`: the agent's own `loom persona lessons` sets it too). At most SWEEP_PER_TICK chats per call; each
 * gets one model call, and `lessons_at` is set whatever comes back so a burst of activity is processed once.
 */
export async function sweepLessons(db: Database.Database, deps: MemoryDeps): Promise<{ checked: number; added: number }> {
  const now = deps.now();
  const rows = db
    .prepare(
      `SELECT pc.persona_id, pc.agent, pc.session_id, c.jsonl_path FROM persona_chats pc
       JOIN chats c ON c.agent = pc.agent AND c.session_id = pc.session_id
       WHERE pc.lessons_at < c.last_active_at AND c.last_active_at <= ? AND c.message_count >= ?
       ORDER BY c.last_active_at LIMIT 50`,
    )
    .all(now - SWEEP_QUIET_MS, SWEEP_MIN_MESSAGES) as { persona_id: string; agent: Agent; session_id: string; jsonl_path: string }[];
  let checked = 0;
  let added = 0;
  for (const r of rows) {
    if (checked >= SWEEP_PER_TICK) break;
    if (deps.isRunning(r.agent, r.session_id)) continue;
    const persona = getPersona(db, r.persona_id);
    if (!persona) continue;
    checked++;
    let lessons: string[] = [];
    try {
      const tail = deps.tail(r.jsonl_path);
      if (tail.trim()) {
        const memory = listMemory(db, persona.id);
        lessons = parseLessons(await askHaiku(deps.runner, buildLessonsPrompt(persona, memory, tail), deps.lessonTimeoutMs ?? LESSON_TIMEOUT_MS), memory);
      }
    } catch {
      // A failed call is not retried every tick: the chat is marked processed below.
    }
    const res = addLessons(db, r.session_id, lessons, now);
    if (res.ok) added += res.added;
  }
  return { checked, added };
}

const days = (ms: number, now: number) => Math.max(0, Math.floor((now - ms) / 86_400_000));

export function buildReviewPrompt(persona: Persona, memory: MemoryLine[], now: number): string {
  return [
    `You tidy the memory of ${persona.name}, an assistant whose area is: ${persona.area || 'general work'}.`,
    persona.brief ? `Its brief:\n${clip(persona.brief, 1500)}` : '',
    `Its memory, one line each as [id] (source, age) text:\n${memory.map((m) => `[${m.id}] (${m.source}, ${days(m.created_at, now)}d) ${m.text}`).join('\n')}`,
    'Merge lines that say the same thing, and drop lines that are stale, superseded or only mattered to one finished task. Keep everything durable. Never touch lines whose source is user.',
    `Answer with one JSON object and nothing else: {"keep": [{"id": <existing id>}, {"text": "<one merged line, at most ${MEMORY_TEXT_MAX} characters>", "from": [<ids it replaces>]}]}. Lines you leave out are dropped.`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** What the review should do to the memory, or null when the model's answer breaks a rule. Pure. */
export function planReview(memory: MemoryLine[], out: string): { drop: number[]; merged: { text: string; from: number[] }[] } | null {
  const obj = firstJsonObject(out);
  if (!obj || !Array.isArray(obj.keep)) return null;
  const byId = new Map(memory.map((m) => [m.id, m]));
  const kept = new Set<number>();
  const consumed = new Set<number>();
  const merged: { text: string; from: number[] }[] = [];
  for (const e of obj.keep) {
    if (!e || typeof e !== 'object') return null;
    const x = e as Record<string, unknown>;
    if (typeof x.text === 'string') {
      const text = oneLine(x.text);
      if (!text || text.length > MEMORY_TEXT_MAX || !Array.isArray(x.from) || !x.from.length) return null;
      const from: number[] = [];
      for (const f of x.from) {
        const m = typeof f === 'number' ? byId.get(f) : undefined;
        if (!m || m.source === 'user' || consumed.has(m.id)) return null; // only chat and review lines may be replaced
        consumed.add(m.id);
        from.push(m.id);
      }
      merged.push({ text, from });
    } else if (typeof x.id === 'number' && byId.has(x.id)) {
      kept.add(x.id);
    } else return null;
  }
  for (const id of kept) if (consumed.has(id)) return null;
  // User lines survive whatever the model says.
  for (const m of memory) if (m.source === 'user') kept.add(m.id);
  const total = kept.size + merged.length;
  if (total === 0 || total > MEMORY_CAP) return null;
  const drop = memory.filter((m) => !kept.has(m.id)).map((m) => m.id);
  return { drop, merged };
}

/**
 * One model call that merges repeats and drops stale lines. The rules live in planReview, not the prompt: user lines
 * are never touched, a merge replaces only chat/review lines, the result is never empty or over the cap, and any
 * answer that breaks them changes nothing.
 */
export async function reviewMemory(
  db: Database.Database,
  personaId: string,
  deps: Pick<MemoryDeps, 'runner' | 'now' | 'reviewTimeoutMs'>,
): Promise<Result<{ before: number; after: number }>> {
  const persona = getPersona(db, personaId);
  if (!persona) return { ok: false, error: 'no such agent' };
  const memory = listMemory(db, personaId);
  const before = memory.length;
  if (!before) return { ok: true, before, after: before };
  const now = deps.now();
  let out: string;
  try {
    out = await askHaiku(deps.runner, buildReviewPrompt(persona, memory, now), deps.reviewTimeoutMs ?? REVIEW_TIMEOUT_MS);
  } catch (e) {
    return { ok: false, error: `the review failed: ${(e as Error).message}` };
  }
  const plan = planReview(memory, out);
  if (!plan) return { ok: false, error: 'the review gave an answer Loom could not use, so nothing changed' };
  if (plan.drop.length || plan.merged.length) {
    db.transaction(() => {
      for (const id of plan.drop) db.prepare(`DELETE FROM persona_memory WHERE id = ? AND persona_id = ?`).run(id, personaId);
      for (const m of plan.merged) {
        db.prepare(`INSERT INTO persona_memory (persona_id, text, source, source_session_id, created_at) VALUES (?, ?, 'review', '', ?)`).run(personaId, m.text, now);
      }
    })();
  }
  return { ok: true, before, after: listMemory(db, personaId).length };
}

const localDay = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** The nightly pass: each agent with at least REVIEW_MIN_LINES lines is reviewed once per local day, after REVIEW_AFTER_HOUR. */
export async function reviewDue(db: Database.Database, deps: Pick<MemoryDeps, 'runner' | 'now' | 'reviewTimeoutMs'>): Promise<number> {
  const now = deps.now();
  if (new Date(now).getHours() < REVIEW_AFTER_HOUR) return 0;
  const today = localDay(now);
  let ran = 0;
  for (const p of listPersonas(db)) {
    const k = `persona_review_day:${p.id}`;
    const last = (db.prepare(`SELECT value FROM settings WHERE key = ?`).get(k) as { value: string } | undefined)?.value;
    if (last === today || listMemory(db, p.id).length < REVIEW_MIN_LINES) continue;
    // Recorded before the call and whatever it returns, so a bad answer is not retried every tick.
    db.prepare(`INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(k, today);
    await reviewMemory(db, p.id, deps);
    ran++;
  }
  return ran;
}

/** The 5-minute tick: the nightly review if due, then lessons for chats that ended quietly. A no-op without agents. */
export async function memoryTick(db: Database.Database, deps: MemoryDeps): Promise<void> {
  if (!listPersonas(db).length) return;
  await reviewDue(db, deps);
  await sweepLessons(db, deps);
}
