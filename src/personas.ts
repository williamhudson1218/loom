import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import { TOOL_DIR } from './paths.ts';
import type { ClaudeRunner } from './analyzer.ts';
import type { Agent } from './types.ts';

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
`;

export const MEMORY_CAP = 150;
export const MEMORY_TEXT_MAX = 300;
export const BRIEF_MAX = 8000;
export const RECENT_CHATS = 10;
export const SYSTEM_PROMPT_MAX = 6000;

export type MemorySource = 'chat' | 'user' | 'review';
export type Origin = 'new' | 'handoff';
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

/** Removes the agent, its memory, its decisions and its chat links. The chats themselves are ordinary chats again. */
export function deletePersona(db: Database.Database, id: string): boolean {
  const tx = db.transaction(() => {
    db.prepare(`DELETE FROM persona_memory WHERE persona_id = ?`).run(id);
    db.prepare(`DELETE FROM persona_decisions WHERE persona_id = ?`).run(id);
    db.prepare(`DELETE FROM persona_chats WHERE persona_id = ?`).run(id);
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
    personaId, now, message.slice(0, 500), d.decision, d.rule, d.reason.slice(0, 300), d.session_id ?? '', d.from_session_id ?? '',
  );
}

export function recentDecisions(db: Database.Database, personaId: string, n = 10): DecisionRow[] {
  return db.prepare(`SELECT * FROM persona_decisions WHERE persona_id = ? ORDER BY id DESC LIMIT ?`).all(personaId, n) as DecisionRow[];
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
    personas.push({ id: p.id, handle: p.handle, name: p.name, area: p.area, avatar_svg: renderAvatarSvg(p.avatar), state: stateOf(chats) });
  }
  for (const c of db.prepare(`SELECT * FROM persona_chats`).all() as PersonaChat[]) {
    map[key(c.agent, c.session_id)] = { persona_id: c.persona_id, origin: c.origin, from_session_id: c.from_session_id, decision: decisionForChat(db, c.session_id) };
  }
  return { personas, persona_chats: map };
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

export interface RouteFacts {
  /** The handles of every agent. */
  handles: string[];
  /** Names of running panes (@name) that are not agents' (they contain a hyphen). */
  paneNames: string[];
  /** The addressed agent's chats, newest activity first. Task D reads the rest of what it needs from here. */
  chats: { agent: Agent; session_id: string; last_active_at: number }[];
}

export type RouteDecision =
  | { kind: 'unknown'; error: string }
  | { kind: 'empty'; error: string }
  | { kind: 'relay'; paneName: string; text: string; rule: 'pane_name'; reason: string }
  | { kind: 'resume'; handle: string; text: string; agent: Agent; session_id: string; rule: DecisionRule; reason: string }
  | { kind: 'new'; handle: string; text: string; rule: DecisionRule; reason: string };

/**
 * Pure: what `@name rest` means. Task A knows rule 1 (explicit) and rule 5 (default new) and the
 * pane-name relay; the work-item, live-topic and model rules and the refusals slot in before the default.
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

/* ------------------------------------------------------------ the face */

export interface AvatarTraits {
  bg: string;
  skin: string;
  hair_color: string;
  hair: 'short' | 'long' | 'curly' | 'bun' | 'bald' | 'spiky';
  eyes: 'dot' | 'smile' | 'wide';
  mouth: 'smile' | 'grin' | 'flat' | 'open';
  accessory: 'none' | 'glasses' | 'headphones' | 'cap' | 'earring';
}

export const AVATAR_BG = ['#5b6cff', '#e0558a', '#2fb5a0', '#f0993a', '#8b5cf6', '#3aa0e8', '#c9a227', '#e5645c'] as const;
export const AVATAR_SKIN = ['#fddbc0', '#f5c6a0', '#e0a878', '#c68b5c', '#9a6440', '#6b4430'] as const;
export const AVATAR_HAIR_COLOR = ['#2b2230', '#5a3a28', '#8a5a34', '#c9892f', '#e8c36a', '#b5412f', '#9aa3b2'] as const;
export const AVATAR_HAIR = ['short', 'long', 'curly', 'bun', 'bald', 'spiky'] as const;
export const AVATAR_EYES = ['dot', 'smile', 'wide'] as const;
export const AVATAR_MOUTH = ['smile', 'grin', 'flat', 'open'] as const;
export const AVATAR_ACCESSORY = ['none', 'glasses', 'headphones', 'cap', 'earring'] as const;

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
  return {
    bg: pick(AVATAR_BG, 'bg'),
    skin: pick(AVATAR_SKIN, 'skin'),
    hair_color: pick(AVATAR_HAIR_COLOR, 'hc'),
    hair: pick(AVATAR_HAIR, 'hair'),
    eyes: pick(AVATAR_EYES, 'eyes'),
    mouth: pick(AVATAR_MOUTH, 'mouth'),
    accessory: pick(AVATAR_ACCESSORY, 'acc'),
  };
}

/** Always a valid traits object: every field that is missing or not in its palette comes from `fallback`. */
export function normalizeAvatar(x: unknown, fallback: AvatarTraits = seededAvatar('loom')): AvatarTraits {
  const o = x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : {};
  const one = <T extends string>(list: readonly T[], v: unknown, dflt: T): T => {
    const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
    return list.find((i) => i.toLowerCase() === s) ?? dflt;
  };
  return {
    bg: one(AVATAR_BG, o.bg, fallback.bg),
    skin: one(AVATAR_SKIN, o.skin, fallback.skin),
    hair_color: one(AVATAR_HAIR_COLOR, o.hair_color, fallback.hair_color),
    hair: one(AVATAR_HAIR, o.hair, fallback.hair),
    eyes: one(AVATAR_EYES, o.eyes, fallback.eyes),
    mouth: one(AVATAR_MOUTH, o.mouth, fallback.mouth),
    accessory: one(AVATAR_ACCESSORY, o.accessory, fallback.accessory),
  };
}

const INK = '#2b2230';
const LIP = '#7a3040';

function hairBack(t: AvatarTraits): string {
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
  const skinShade = '#00000022';
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40" width="40" height="40" role="img" aria-hidden="true">' +
    `<circle cx="20" cy="20" r="20" fill="${t.bg}"/>` +
    hairBack(t) +
    // Shoulders: the bottom of the disc, so nothing needs a clip.
    '<path d="M6.2 34.5C8 29.4 14 27.2 20 27.2S32 29.4 33.8 34.5A20 20 0 0 1 6.2 34.5Z" fill="#f4f5fa"/>' +
    `<rect x="17" y="23.6" width="6" height="5" rx="2" fill="${t.skin}"/><rect x="17" y="26" width="6" height="2.6" fill="${skinShade}"/>` +
    `<path d="M16.6 27.6L20 31L23.4 27.6Z" fill="${t.skin}"/>` +
    `<circle cx="11.7" cy="19.6" r="1.7" fill="${t.skin}"/><circle cx="28.3" cy="19.6" r="1.7" fill="${t.skin}"/>` +
    `<ellipse cx="20" cy="18.2" rx="8.6" ry="9.6" fill="${t.skin}"/>` +
    hairFront(t) +
    '<circle cx="13.9" cy="22.4" r="1.7" fill="#ff7a90" fill-opacity="0.3"/><circle cx="26.1" cy="22.4" r="1.7" fill="#ff7a90" fill-opacity="0.3"/>' +
    eyesSvg(t) +
    mouthSvg(t) +
    accessorySvg(t) +
    '</svg>'
  );
}

/** Every combination of traits, for tests and for a preview sheet. */
export function allAvatarCombos(): AvatarTraits[] {
  const out: AvatarTraits[] = [];
  for (const hair of AVATAR_HAIR)
    for (const eyes of AVATAR_EYES)
      for (const mouth of AVATAR_MOUTH)
        for (const accessory of AVATAR_ACCESSORY) out.push({ ...seededAvatar('combo'), hair, eyes, mouth, accessory });
  return out;
}

/**
 * The agent chooses its own face. One short model call gets the name, area and brief and answers with the
 * traits as JSON; a failure, a timeout or invalid output falls back to a pick seeded by the handle (and
 * `attempt`, so "try again" differs). Never throws.
 */
export async function pickAvatar(
  p: { handle: string; name: string; area?: string; brief?: string },
  runner: ClaudeRunner,
  opts: { attempt?: number; timeoutMs?: number } = {},
): Promise<AvatarTraits> {
  const fallback = seededAvatar(p.handle + (opts.attempt ? ':' + opts.attempt : ''));
  const prompt =
    `You are ${p.name}, an assistant whose area is: ${p.area || 'general work'}.\n` +
    (p.brief ? `Your brief: ${p.brief.slice(0, 600)}\n` : '') +
    'Pick your own friendly cartoon face. Answer with one JSON object and nothing else, using only these values:\n' +
    `{"bg": one of ${JSON.stringify(AVATAR_BG)}, "skin": one of ${JSON.stringify(AVATAR_SKIN)}, "hair_color": one of ${JSON.stringify(AVATAR_HAIR_COLOR)}, ` +
    `"hair": one of ${JSON.stringify(AVATAR_HAIR)}, "eyes": one of ${JSON.stringify(AVATAR_EYES)}, "mouth": one of ${JSON.stringify(AVATAR_MOUTH)}, "accessory": one of ${JSON.stringify(AVATAR_ACCESSORY)}}`;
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
    return normalizeAvatar(JSON.parse(m[0]), fallback);
  } catch {
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
