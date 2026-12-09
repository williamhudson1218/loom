import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type Database from 'better-sqlite3';
import { openDb as realOpenDb } from '../db.ts';
import { defaultRunner, type ClaudeRunner } from '../analyzer.ts';
import { getSetting, setSetting } from '../settingsSchema.ts';
import { getLastProject } from '../slackowner.ts';
import { parseSlackThread } from '../slackref.ts';
import { recordParent } from '../chatparents.ts';
import { readContextUsage } from '../watchers/context.ts';
import { readTranscript } from '../transcript.ts';
import { TOOL_DIR } from '../paths.ts';
import type { NewThreadInput } from '../newthread.ts';
import {
  addLessons, addMemory, reviewMemory, personaForChat, buildHandoff, createPersona, decideRouteAsync, deletePersona, latestDecisionRow, editMemory, forgetMemory, getPersona, getPersonaByHandle,
  listPersonas, logDecision, parseAtMessage, updatePersona, personaChats, personaViews, pickAvatar, drawAvatar, faceLabel, recordPersonaChat, renderAvatarSvg, setAvatar,
  writeSystemPrompt, checkHandle, type ChatLite, type DecisionInput, type LiveLite, type Persona, type RouteChat,
} from '../personas.ts';
import { acceptSuggestion, dismissSuggestion, getSuggestion, resolveNewAgent, suggestRun, suggestionViews } from '../personasuggest.ts';
import type { NamedPane } from './cli.ts';
import type { RouteCtx, RouteDef } from './index.ts';

// Loom agents (named personas), src/personas.ts. Every write is a browser-guarded POST; `send` also takes the
// CLI's token (a local chat may say `@kit ...` through `loom`), and the lessons route is the CLI's alone.
//
//   GET  /api/personas                                   {personas: PersonaView[]}
//   POST /api/personas/create   {name, handle, area, brief, project_dir}    {persona}
//   POST /api/personas/update   {id, name?, area?, brief?, project_dir?}
//   POST /api/personas/delete   {id}
//   POST /api/personas/avatar   {id}                     {avatar, avatar_svg}  (the agent picks again)
//   POST /api/personas/memory/add|edit|forget
//   POST /api/personas/memory/review {id}                {before, after}  (one model call: merge repeats, drop stale lines)
//   POST /api/personas/send     {text, focus?}           {decision, detail}
//   POST /api/personas/switch   {session_id}             {decision, detail}  (redo that chat's decision the other way)
//   POST /api/personas/shelf    {state}                  open | collapsed | hidden
//   POST /api/personas/suggest/run                       {added, skipped}  (look now: one model call, src/personasuggest.ts)
//   POST /api/personas/suggest/dismiss {id}
//   POST /api/personas/suggest/accept  {id, name?, handle?, area?, brief?, project_dir?}  {persona, moved, adopted}
//   POST /api/cli/persona/lessons {session_id, lessons}  kind cli
//   GET  /api/cli/persona/whoami?session_id=             {persona: {handle, name, area} | null}
// Failures are {ok:false, error, detail} (both keys carry the same text).

/** What the routes need from the running server. server.ts fills it in (setPersonaDeps); tests pass fakes. */
export interface PersonaDeps {
  openDb(): Database.Database;
  now(): number;
  /** Where personas/<id>/system.md is written. */
  home: string;
  /** One-shot model calls (the face). Tests inject a fake: never a real model. */
  runner: ClaudeRunner;
  views(): ChatLite[];
  live(): Record<string, LiveLite>;
  /** Named panes on Loom's tmux socket (routes/cli.ts tmuxNamedPanes). */
  panes(): NamedPane[];
  /** Type text into a pane and submit it. */
  deliverPane(paneId: string, text: string): { ok: boolean; detail: string };
  /** Put a prompt in front of a chat by session id: typed into its pane when live, else resumed with `systemPromptFile` (server.ts deliverToChat). */
  deliverToChat(sid: string, prompt: string, proj: string | null, systemPromptFile?: string): Promise<{ ok: boolean; detail: string; how?: 'sent' | 'resumed' }>;
  /** Start a fresh Claude chat (server.ts startNewThread). */
  startThread(input: NewThreadInput): Promise<{ ok: boolean; detail?: string; pane_id?: string; where?: string }>;
  newSessionId(): string;
  /** Share of the context window a transcript fills (0..1), or null when unreadable. */
  contextFraction(jsonlPath: string): number | null;
  /** The last thing the assistant said in a transcript, '' when none. */
  lastAssistant(jsonlPath: string): string;
  dirExists(dir: string): boolean;
}

const inTests = !!process.env.VITEST;
const off = (what: string) => ({ ok: false, detail: `${what} is off under tests` });

const defaultDeps: PersonaDeps = {
  openDb: () => realOpenDb(),
  now: () => Date.now(),
  home: TOOL_DIR,
  runner: (p, o) => (inTests ? Promise.reject(new Error('model calls are off under tests')) : defaultRunner(p, o)),
  views: () => [],
  live: () => ({}),
  panes: () => [],
  deliverPane: () => off('typing into a pane'),
  deliverToChat: async () => off('resuming a chat'),
  startThread: async () => off('starting a chat'),
  newSessionId: () => randomUUID(),
  contextFraction: (p) => (p ? readContextUsage(p)?.fraction ?? null : null),
  lastAssistant: (p) => {
    if (!p) return '';
    const m = readTranscript(p, { limit: 40 }).filter((x) => x.role === 'assistant' && x.text);
    return m.length ? m[m.length - 1].text : '';
  },
  dirExists: (d) => {
    try {
      return fs.statSync(d).isDirectory();
    } catch {
      return false;
    }
  },
};

let wired: PersonaDeps = defaultDeps;

/** server.ts wires the board's snapshot and launchers in. Returns the previous deps. */
export function setPersonaDeps(next: Partial<PersonaDeps>): PersonaDeps {
  const prev = wired;
  wired = { ...wired, ...next };
  return prev;
}

/** The deps as wired, for callers outside the route table (the phone's new-chat box). */
export function getPersonaDeps(): PersonaDeps {
  return wired;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const fail = (ctx: RouteCtx, status: number, msg: string, extra: Record<string, unknown> = {}) => ctx.json(status, { ok: false, error: msg, detail: msg, ...extra });
const isClaudeCmd = (c: string) => /^\d+\.\d+\.\d+/.test(c);
const isShellCmd = (c: string) => ['zsh', 'bash', 'sh', 'fish', '-zsh', '-bash'].includes(c);

export interface PersonaSendResult {
  status: number;
  body: Record<string, unknown>;
  /** The `@name` is neither an agent nor a running chat: the caller may treat the text as an ordinary message. */
  unmatched?: boolean;
}

type Decided = { decision: 'new' | 'resume' | 'handoff'; rule: DecisionInput['rule']; reason: string; session_id: string; from_session_id?: string };

/** The agent's chats with what the router reads off them: title, overview, running, PR and transcript. */
function routeChats(chats: ReturnType<typeof personaChats>, views: ChatLite[]): RouteChat[] {
  const byId = new Map(views.map((v) => [`${v.agent}:${v.session_id}`, v]));
  return chats.map((c) => {
    const v = byId.get(`${c.agent}:${c.session_id}`);
    return {
      agent: c.agent, session_id: c.session_id, last_active_at: c.last_active_at, title: c.title, overview: v?.overview ?? '',
      running: c.state !== 'not_running', pr_url: v?.pr_url ?? '', jsonl_path: v?.jsonl_path ?? '',
    };
  });
}

function logOne(deps: PersonaDeps, persona: Persona, text: string, d: Decided): void {
  const db = deps.openDb();
  try {
    logDecision(db, persona.id, text, d, deps.now());
  } finally {
    db.close();
  }
}

/** The identity file is rewritten at every launch, so memory changes reach resumed chats too. */
function writePrompt(deps: PersonaDeps, persona: Persona): string {
  const db = deps.openDb();
  try {
    return writeSystemPrompt(db, getPersona(db, persona.id)!, deps.views(), deps.live(), deps.home);
  } finally {
    db.close();
  }
}

async function resumeInto(deps: PersonaDeps, persona: Persona, sid: string, text: string, d: Omit<Decided, 'decision' | 'session_id'>): Promise<PersonaSendResult> {
  const r = await deps.deliverToChat(sid, text, null, writePrompt(deps, persona));
  if (!r.ok) return { status: 409, body: { ok: false, error: r.detail, detail: r.detail } };
  const dec: Decided = { ...d, decision: 'resume', session_id: sid, from_session_id: d.from_session_id ?? '' };
  logOne(deps, persona, text, dec);
  return { status: 200, body: { ok: true, decision: { ...dec, from_session_id: dec.from_session_id }, detail: r.detail } };
}

/** A fresh chat for the agent. With `handoff`, the first prompt carries the old chat's summary and the two are linked. */
async function startNewChat(
  deps: PersonaDeps,
  persona: Persona,
  text: string,
  d: { rule: DecisionInput['rule']; reason: string },
  opts: { focus?: boolean; project?: string; handoff?: RouteChat } = {},
): Promise<PersonaSendResult> {
  const f = (status: number, msg: string): PersonaSendResult => ({ status, body: { ok: false, error: msg, detail: msg } });
  const dir = persona.project_dir || str(opts.project) || (() => {
    const db = deps.openDb();
    try {
      return getLastProject(db) ?? '';
    } finally {
      db.close();
    }
  })();
  if (!dir || !deps.dirExists(dir)) return f(400, `@${persona.handle} has no project folder; set one on its page`);
  const from = opts.handoff;
  const prompt = from ? buildHandoff(from, deps.lastAssistant(from.jsonl_path ?? ''), text) : text;
  const sid = deps.newSessionId();
  const r = await deps.startThread({ prompt, projectDir: dir, agent: 'claude', focus: !!opts.focus, sessionId: sid, systemPromptFile: writePrompt(deps, persona) });
  if (!r.ok) return f(409, r.detail || 'launch failed');
  const db = deps.openDb();
  try {
    recordPersonaChat(db, persona.id, 'claude', sid, { origin: from ? 'handoff' : 'new', from: from?.session_id, now: deps.now() });
    if (from) recordParent(db, { agent: 'claude', session_id: sid }, { agent: from.agent, session_id: from.session_id }, deps.now());
  } finally {
    db.close();
  }
  const dec: Decided = { decision: from ? 'handoff' : 'new', rule: d.rule, reason: d.reason, session_id: sid, from_session_id: from?.session_id ?? '' };
  logOne(deps, persona, text, dec);
  return { status: 200, body: { ok: true, decision: dec, detail: `started in ${r.where || r.pane_id || 'a new pane'}`, pane_id: r.pane_id ?? '' } };
}

/**
 * `@name text`: relay into a running chat by pane name, or continue / start one of an agent's chats and log why.
 * `project` is the folder a new chat uses when the agent has none of its own.
 */
export async function sendPersonaText(deps: PersonaDeps, input: string, opts: { focus?: boolean; project?: string } = {}): Promise<PersonaSendResult> {
  const f = (status: number, msg: string, extra: Record<string, unknown> = {}): PersonaSendResult => ({ status, body: { ok: false, error: msg, detail: msg, ...extra } });
  const parsed = parseAtMessage(input);
  if (!parsed) return f(400, 'a message to an agent starts with @name');
  const panes = deps.panes();
  const prep = (() => {
    const db = deps.openDb();
    try {
      const views = deps.views();
      const persona = getPersonaByHandle(db, parsed.name);
      const chats = persona ? routeChats(personaChats(db, persona.id, views, deps.live()), views) : [];
      const handles = listPersonas(db).map((p) => p.handle);
      // Only a chat of this agent can own the thread for rule 2, so the lookup is limited to them.
      const ref = persona ? parseSlackThread(parsed.rest) : null;
      const owner = ref ? (db.prepare(`SELECT session_id FROM slack_threads WHERE thread_key = ?`).get(ref.key) as { session_id: string } | undefined)?.session_id : undefined;
      return { persona, chats, handles, threadOwner: owner || undefined };
    } finally {
      db.close();
    }
  })();
  const route = await decideRouteAsync(
    parsed,
    { handles: prep.handles, paneNames: panes.map((p) => p.name), chats: prep.chats, threadOwner: prep.threadOwner },
    { now: deps.now(), ask: (prompt) => deps.runner(prompt, { model: 'haiku' }), contextFraction: (c) => deps.contextFraction(c.jsonl_path ?? '') },
  );
  if (route.kind === 'unknown') return { ...f(404, route.error), unmatched: true };
  if (route.kind === 'empty') return f(400, route.error);

  if (route.kind === 'relay') {
    const hits = panes.filter((p) => p.name === route.paneName);
    if (hits.length > 1) return f(409, `${hits.length} panes are named ${route.paneName}`);
    const p = hits[0];
    if (!isClaudeCmd(p.command) && !isShellCmd(p.command)) return f(409, `${route.paneName} is running ${p.command}; not typing into it`);
    const r = deps.deliverPane(p.pane_id, route.text.replace(/\s*\n\s*/g, ' ').trim());
    if (!r.ok) return f(500, r.detail);
    return {
      status: 200,
      body: { ok: true, decision: { decision: 'relay', rule: route.rule, reason: route.reason, session_id: '', from_session_id: '' }, detail: `delivered to ${route.paneName} (${p.pane_id})`, pane_id: p.pane_id },
    };
  }

  const persona = prep.persona!;
  if (route.kind === 'resume') return resumeInto(deps, persona, route.session_id, route.text, { rule: route.rule, reason: route.reason });
  if (route.kind === 'handoff') return startNewChat(deps, persona, route.text, route, { ...opts, handoff: route.from });
  return startNewChat(deps, persona, route.text, route, opts);
}

/**
 * Redo the newest decision that named `sid` the other way, with the same stored message: a resume becomes a plain
 * new chat; a new or handoff chat sends the message into the previous chat instead (no refusal: the user asked).
 */
export async function switchPersonaChat(deps: PersonaDeps, sid: string): Promise<PersonaSendResult> {
  const f = (status: number, msg: string): PersonaSendResult => ({ status, body: { ok: false, error: msg, detail: msg } });
  if (!sid) return f(400, 'session_id is required');
  const prep = (() => {
    const db = deps.openDb();
    try {
      const row = latestDecisionRow(db, sid);
      const persona = row ? getPersona(db, row.persona_id) : null;
      const chats = persona ? personaChats(db, persona.id, deps.views(), deps.live()) : [];
      return { row, persona, chats };
    } finally {
      db.close();
    }
  })();
  const { row, persona } = prep;
  if (!row || !persona) return f(404, 'no decision was logged for that chat');
  if (row.decision === 'resume') {
    return startNewChat(deps, persona, row.message, { rule: 'switch', reason: 'You switched: it started a new chat with the same message instead of continuing the earlier one.' });
  }
  if (row.decision !== 'new' && row.decision !== 'handoff') return f(409, 'that decision cannot be switched');
  const prev = (row.from_session_id && row.from_session_id !== sid ? row.from_session_id : '') || prep.chats.find((c) => c.session_id !== sid)?.session_id || '';
  if (!prev) return f(409, `@${persona.handle} has no other chat to continue`);
  return resumeInto(deps, persona, prev, row.message, { rule: 'switch', reason: 'You switched: it sent the message into the earlier chat instead of starting a new one.' });
}

export function makePersonaRoutes(over: Partial<PersonaDeps> = {}): RouteDef[] {
  const deps = (): PersonaDeps => ({ ...wired, ...over });

  const withDb = async <T>(f: (db: Database.Database, d: PersonaDeps) => Promise<T> | T): Promise<T> => {
    const d = deps();
    const db = d.openDb();
    try {
      return await f(db, d);
    } finally {
      db.close();
    }
  };

  const getList: RouteDef['handler'] = (ctx) =>
    withDb((db, d) => ctx.json(200, { ok: true, personas: personaViews(db, d.views(), d.live()), suggestions: suggestionViews(db) }));

  /** The agent's picked face, standing apart from every face already taken. */
  const faceFor = async (p: { handle: string; name: string; area?: string; brief?: string }) => {
    const others = await withDb((db) => listPersonas(db).map((x) => x.avatar));
    return pickAvatar(p, deps().runner, { taken: others });
  };

  const create: RouteDef['handler'] = async (ctx) => {
    const b = (await ctx.body()) ?? {};
    const d = deps();
    // Cheap checks first, so a bad handle never costs a model call.
    const h = checkHandle(b.handle);
    if (!h.ok) return fail(ctx, 400, h.error);
    if (!str(b.name).trim()) return fail(ctx, 400, 'a name is required');
    const taken = await withDb((db) => !!getPersonaByHandle(db, h.handle));
    if (taken) return fail(ctx, 409, `@${h.handle} is taken`);
    const avatar = await faceFor({ handle: h.handle, name: str(b.name).trim(), area: str(b.area), brief: str(b.brief) });
    const r = await withDb((db) => createPersona(db, { name: b.name, handle: h.handle, area: b.area, brief: b.brief, project_dir: b.project_dir, avatar }, d.now()));
    if (!r.ok) return fail(ctx, 400, r.error);
    // The agent's own drawing takes a minute or so: it lands on its own, and the picked face shows until then.
    void drawFace(r.persona.id).catch(() => {});
    ctx.json(200, { ok: true, persona: { ...r.persona, avatar_svg: renderAvatarSvg(r.persona.avatar) } });
  };

  /** Has the agent draw its own face and saves it. False when the drawing failed or the agent is gone. */
  const drawFace = async (id: string): Promise<boolean> => {
    const d = deps();
    const got = await withDb((db) => ({ p: getPersona(db, id), others: listPersonas(db).filter((x) => x.id !== id).map((x) => faceLabel(x.avatar)) }));
    if (!got.p) return false;
    const art = await drawAvatar(got.p, d.runner, { taken: got.others });
    if (!art) return false;
    return withDb((db) => {
      const cur = getPersona(db, id);
      return cur ? setAvatar(db, id, { ...cur.avatar, ...art }, d.now()) : false;
    });
  };

  const update: RouteDef['handler'] = async (ctx) => {
    const b = (await ctx.body()) ?? {};
    const r = await withDb((db, d) => updatePersona(db, str(b.id), b, d.now()));
    if (!r.ok) return fail(ctx, r.error === 'no such agent' ? 404 : 400, r.error);
    ctx.json(200, { ok: true, persona: { ...r.persona, avatar_svg: renderAvatarSvg(r.persona.avatar) } });
  };

  const remove: RouteDef['handler'] = async (ctx) => {
    const b = (await ctx.body()) ?? {};
    const ok = await withDb((db) => deletePersona(db, str(b.id)));
    if (!ok) return fail(ctx, 404, 'no such agent');
    ctx.json(200, { ok: true });
  };

  const repick: RouteDef['handler'] = async (ctx) => {
    const b = (await ctx.body()) ?? {};
    const d = deps();
    const p = await withDb((db) => getPersona(db, str(b.id)));
    if (!p) return fail(ctx, 404, 'no such agent');
    // A new drawing first. When that fails, a face that was drawn before is kept, and one that never was gets a new picked face.
    if (await drawFace(p.id).catch(() => false) || p.avatar.art) {
      const cur = (await withDb((db) => getPersona(db, p.id))) ?? p;
      return ctx.json(200, { ok: true, avatar: cur.avatar, avatar_svg: renderAvatarSvg(cur.avatar) });
    }
    const others = await withDb((db) => listPersonas(db).filter((x) => x.id !== p.id).map((x) => x.avatar));
    const avatar = await pickAvatar(p, d.runner, { attempt: d.now(), taken: others });
    await withDb((db) => setAvatar(db, p.id, avatar, d.now()));
    ctx.json(200, { ok: true, avatar, avatar_svg: renderAvatarSvg(avatar) });
  };

  const memAdd: RouteDef['handler'] = async (ctx) => {
    const b = (await ctx.body()) ?? {};
    const r = await withDb((db, d) => addMemory(db, str(b.id), b.text, 'user', '', d.now()));
    if (!r.ok) return fail(ctx, r.error === 'no such agent' ? 404 : 400, r.error);
    ctx.json(200, { ok: true, memory: r.memory });
  };

  const memEdit: RouteDef['handler'] = async (ctx) => {
    const b = (await ctx.body()) ?? {};
    const r = await withDb((db) => editMemory(db, str(b.id), b.memory_id, b.text));
    if (!r.ok) return fail(ctx, r.error === 'no such memory line' ? 404 : 400, r.error);
    ctx.json(200, { ok: true, memory: r.memory });
  };

  const memForget: RouteDef['handler'] = async (ctx) => {
    const b = (await ctx.body()) ?? {};
    const ok = await withDb((db) => forgetMemory(db, str(b.id), b.memory_id));
    if (!ok) return fail(ctx, 404, 'no such memory line');
    ctx.json(200, { ok: true });
  };

  const memReview: RouteDef['handler'] = async (ctx) => {
    const b = (await ctx.body()) ?? {};
    const r = await withDb((db, d) => reviewMemory(db, str(b.id), { runner: d.runner, now: d.now }));
    if (!r.ok) return fail(ctx, r.error === 'no such agent' ? 404 : 502, r.error);
    ctx.json(200, { ok: true, before: r.before, after: r.after });
  };

  const send: RouteDef['handler'] = async (ctx) => {
    const b = (await ctx.body()) ?? {};
    const r = await sendPersonaText(deps(), str(b.text), { focus: b.focus === true });
    ctx.json(r.status, r.body);
  };

  // Redo the last decision for a chat the other way.
  const switchChat: RouteDef['handler'] = async (ctx) => {
    const b = (await ctx.body()) ?? {};
    const r = await switchPersonaChat(deps(), str(b.session_id));
    ctx.json(r.status, r.body);
  };

  const shelf: RouteDef['handler'] = async (ctx) => {
    const b = (await ctx.body()) ?? {};
    const r = await withDb((db) => setSetting(db, 'agents_shelf', b.state));
    if (!r.ok) return fail(ctx, 400, r.detail);
    ctx.json(200, { ok: true, state: r.value });
  };

  const suggestRunNow: RouteDef['handler'] = async (ctx) => {
    const d = deps();
    const r = await withDb((db) => suggestRun(db, { runner: d.runner, now: d.now, chats: () => d.views() }, { force: true }));
    ctx.json(200, { ok: true, added: r.added, skipped: r.skipped ?? '' });
  };

  const suggestDismiss: RouteDef['handler'] = async (ctx) => {
    const b = (await ctx.body()) ?? {};
    const ok = await withDb((db, d) => dismissSuggestion(db, Number(b.id), d.now()));
    if (!ok) return fail(ctx, 404, 'no such suggestion');
    ctx.json(200, { ok: true });
  };

  // Create (or split off) the agent exactly as /api/personas/create does: same checks, same picked face, same drawing afterwards.
  const suggestAccept: RouteDef['handler'] = async (ctx) => {
    const b = (await ctx.body()) ?? {};
    const id = Number(b.id);
    const f = await withDb((db) => {
      const s = getSuggestion(db, id);
      return s && s.status === 'open' ? resolveNewAgent(s, db, b) : null;
    });
    if (!f) return fail(ctx, 404, 'no such suggestion');
    const h = checkHandle(f.handle);
    if (!h.ok) return fail(ctx, 400, h.error);
    if (!f.name) return fail(ctx, 400, 'a name is required');
    if (await withDb((db) => !!getPersonaByHandle(db, h.handle))) return fail(ctx, 409, `@${h.handle} is taken`);
    const avatar = await faceFor({ handle: h.handle, name: f.name, area: f.area, brief: f.brief });
    const r = await withDb((db, d) => acceptSuggestion(db, id, b, avatar, d.now()));
    if (!r.ok) return fail(ctx, r.error === 'no such suggestion' ? 404 : r.error.endsWith('is taken') ? 409 : 400, r.error);
    void drawFace(r.persona.id).catch(() => {});
    ctx.json(200, { ok: true, persona: { ...r.persona, avatar_svg: renderAvatarSvg(r.persona.avatar) }, moved: r.moved, adopted: r.adopted });
  };

  const lessons: RouteDef['handler'] = async (ctx) => {
    const b = (await ctx.body()) ?? {};
    const r = await withDb((db, d) => addLessons(db, str(b.session_id), b.lessons, d.now()));
    if (!r.ok) return fail(ctx, r.error === 'no agent owns that chat' ? 404 : 400, r.error);
    ctx.json(200, { ok: true, persona_id: r.persona_id, added: r.added });
  };

  const whoami: RouteDef['handler'] = async (ctx) => {
    const sid = ctx.url.searchParams.get('session_id') ?? '';
    const p = await withDb((db) => {
      const own = sid ? personaForChat(db, 'claude', sid) : null;
      return own ? getPersona(db, own.persona_id) : null;
    });
    ctx.json(200, { ok: true, persona: p ? { handle: p.handle, name: p.name, area: p.area } : null });
  };

  return [
    { method: 'GET', path: '/api/personas', kind: 'read', handler: getList },
    { method: 'POST', path: '/api/personas/create', kind: 'browser', handler: create },
    { method: 'POST', path: '/api/personas/update', kind: 'browser', handler: update },
    { method: 'POST', path: '/api/personas/delete', kind: 'browser', handler: remove },
    { method: 'POST', path: '/api/personas/avatar', kind: 'browser', handler: repick },
    { method: 'POST', path: '/api/personas/memory/add', kind: 'browser', handler: memAdd },
    { method: 'POST', path: '/api/personas/memory/edit', kind: 'browser', handler: memEdit },
    { method: 'POST', path: '/api/personas/memory/forget', kind: 'browser', handler: memForget },
    { method: 'POST', path: '/api/personas/memory/review', kind: 'browser', handler: memReview },
    { method: 'POST', path: '/api/personas/send', kind: 'browser+cli', handler: send },
    { method: 'POST', path: '/api/personas/switch', kind: 'browser', handler: switchChat },
    { method: 'POST', path: '/api/personas/shelf', kind: 'browser', handler: shelf },
    { method: 'POST', path: '/api/personas/suggest/run', kind: 'browser', handler: suggestRunNow },
    { method: 'POST', path: '/api/personas/suggest/dismiss', kind: 'browser', handler: suggestDismiss },
    { method: 'POST', path: '/api/personas/suggest/accept', kind: 'browser', handler: suggestAccept },
    { method: 'POST', path: '/api/cli/persona/lessons', kind: 'cli', handler: lessons },
    { method: 'GET', path: '/api/cli/persona/whoami', kind: 'cli', handler: whoami },
  ];
}

export const routes: RouteDef[] = makePersonaRoutes();

/** The shelf's remembered state, for the board payload. */
export function shelfState(db: Database.Database): 'open' | 'collapsed' | 'hidden' {
  return getSetting(db, 'agents_shelf');
}
