import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type Database from 'better-sqlite3';
import { openDb as realOpenDb } from '../db.ts';
import { defaultRunner, type ClaudeRunner } from '../analyzer.ts';
import { getSetting, setSetting } from '../settingsSchema.ts';
import { getLastProject } from '../slackowner.ts';
import { TOOL_DIR } from '../paths.ts';
import type { NewThreadInput } from '../newthread.ts';
import {
  addLessons, addMemory, createPersona, decideRoute, deletePersona, editMemory, forgetMemory, getPersona, getPersonaByHandle,
  listPersonas, logDecision, parseAtMessage, updatePersona, personaChats, personaViews, pickAvatar, recordPersonaChat, renderAvatarSvg, setAvatar,
  writeSystemPrompt, checkHandle, type ChatLite, type LiveLite,
} from '../personas.ts';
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
//   POST /api/personas/send     {text, focus?}           {decision, detail}
//   POST /api/personas/switch   {session_id}             (task D)
//   POST /api/personas/shelf    {state}                  open | collapsed | hidden
//   POST /api/cli/persona/lessons {session_id, lessons}  kind cli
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
      const persona = getPersonaByHandle(db, parsed.name);
      const chats = persona ? personaChats(db, persona.id, deps.views(), deps.live()) : [];
      const handles = listPersonas(db).map((p) => p.handle);
      return { persona, chats, handles };
    } finally {
      db.close();
    }
  })();
  const route = decideRoute(parsed, {
    handles: prep.handles,
    paneNames: panes.map((p) => p.name),
    chats: prep.chats.map((c) => ({ agent: c.agent, session_id: c.session_id, last_active_at: c.last_active_at })),
  });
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
  const decision = (d: { decision: 'new' | 'resume'; rule: typeof route.rule; reason: string; session_id: string }) => ({ ...d, from_session_id: '' });
  const log = (d: ReturnType<typeof decision>) => {
    const db = deps.openDb();
    try {
      logDecision(db, persona.id, route.text, d, deps.now());
    } finally {
      db.close();
    }
  };
  // The identity file is rewritten at every launch, so memory changes reach resumed chats too.
  const promptFile = (() => {
    const db = deps.openDb();
    try {
      return writeSystemPrompt(db, getPersona(db, persona.id)!, deps.views(), deps.live(), deps.home);
    } finally {
      db.close();
    }
  })();

  if (route.kind === 'resume') {
    const r = await deps.deliverToChat(route.session_id, route.text, null, promptFile);
    if (!r.ok) return f(409, r.detail);
    const d = decision({ decision: 'resume', rule: route.rule, reason: route.reason, session_id: route.session_id });
    log(d);
    return { status: 200, body: { ok: true, decision: d, detail: r.detail } };
  }

  const dir = persona.project_dir || str(opts.project) || (() => {
    const db = deps.openDb();
    try {
      return getLastProject(db) ?? '';
    } finally {
      db.close();
    }
  })();
  if (!dir || !deps.dirExists(dir)) return f(400, `@${persona.handle} has no project folder; set one on its page`);
  const sid = deps.newSessionId();
  const r = await deps.startThread({ prompt: route.text, projectDir: dir, agent: 'claude', focus: !!opts.focus, sessionId: sid, systemPromptFile: promptFile });
  if (!r.ok) return f(409, r.detail || 'launch failed');
  const db = deps.openDb();
  try {
    recordPersonaChat(db, persona.id, 'claude', sid, { origin: 'new', now: deps.now() });
  } finally {
    db.close();
  }
  const d = decision({ decision: 'new', rule: route.rule, reason: route.reason, session_id: sid });
  log(d);
  return { status: 200, body: { ok: true, decision: d, detail: `started in ${r.where || r.pane_id || 'a new pane'}`, pane_id: r.pane_id ?? '' } };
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
    withDb((db, d) => ctx.json(200, { ok: true, personas: personaViews(db, d.views(), d.live()) }));

  const create: RouteDef['handler'] = async (ctx) => {
    const b = (await ctx.body()) ?? {};
    const d = deps();
    // Cheap checks first, so a bad handle never costs a model call.
    const h = checkHandle(b.handle);
    if (!h.ok) return fail(ctx, 400, h.error);
    if (!str(b.name).trim()) return fail(ctx, 400, 'a name is required');
    const taken = await withDb((db) => !!getPersonaByHandle(db, h.handle));
    if (taken) return fail(ctx, 409, `@${h.handle} is taken`);
    const avatar = await pickAvatar({ handle: h.handle, name: str(b.name).trim(), area: str(b.area), brief: str(b.brief) }, d.runner);
    const r = await withDb((db) => createPersona(db, { name: b.name, handle: h.handle, area: b.area, brief: b.brief, project_dir: b.project_dir, avatar }, d.now()));
    if (!r.ok) return fail(ctx, 400, r.error);
    ctx.json(200, { ok: true, persona: { ...r.persona, avatar_svg: renderAvatarSvg(r.persona.avatar) } });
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
    const avatar = await pickAvatar(p, d.runner, { attempt: d.now() });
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

  const send: RouteDef['handler'] = async (ctx) => {
    const b = (await ctx.body()) ?? {};
    const r = await sendPersonaText(deps(), str(b.text), { focus: b.focus === true });
    ctx.json(r.status, r.body);
  };

  // Redo the last decision for a chat the other way: task D.
  const switchChat: RouteDef['handler'] = (ctx) => ctx.json(501, { ok: false, error: 'not implemented', detail: 'not implemented' });

  const shelf: RouteDef['handler'] = async (ctx) => {
    const b = (await ctx.body()) ?? {};
    const r = await withDb((db) => setSetting(db, 'agents_shelf', b.state));
    if (!r.ok) return fail(ctx, 400, r.detail);
    ctx.json(200, { ok: true, state: r.value });
  };

  const lessons: RouteDef['handler'] = async (ctx) => {
    const b = (await ctx.body()) ?? {};
    const r = await withDb((db, d) => addLessons(db, str(b.session_id), b.lessons, d.now()));
    if (!r.ok) return fail(ctx, r.error === 'no agent owns that chat' ? 404 : 400, r.error);
    ctx.json(200, { ok: true, persona_id: r.persona_id, added: r.added });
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
    { method: 'POST', path: '/api/personas/send', kind: 'browser+cli', handler: send },
    { method: 'POST', path: '/api/personas/switch', kind: 'browser', handler: switchChat },
    { method: 'POST', path: '/api/personas/shelf', kind: 'browser', handler: shelf },
    { method: 'POST', path: '/api/cli/persona/lessons', kind: 'cli', handler: lessons },
  ];
}

export const routes: RouteDef[] = makePersonaRoutes();

/** The shelf's remembered state, for the board payload. */
export function shelfState(db: Database.Database): 'open' | 'collapsed' | 'hidden' {
  return getSetting(db, 'agents_shelf');
}
