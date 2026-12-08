import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openDb } from '../src/db.ts';
import { getSetting } from '../src/settingsSchema.ts';
import { listMemory, listPersonaChats, recentDecisions, seededAvatar, recordPersonaChat } from '../src/personas.ts';
import { makePersonaRoutes, sendPersonaText, getPersonaDeps, type PersonaDeps } from '../src/routes/personas.ts';
import { ROUTES, type RouteCtx, type RouteDef } from '../src/routes/index.ts';
import type { NewThreadInput } from '../src/newthread.ts';
import type { NamedPane } from '../src/routes/cli.ts';

let dir: string;
let dbPath: string;
let started: NewThreadInput[];
let delivered: { sid: string; prompt: string; file?: string }[];
let typed: { pane: string; text: string }[];
let panes: NamedPane[];
let runnerOut: () => Promise<string>;
let startOk: boolean;
let sidSeq: number;

const pane = (name: string, command = '2.1.100'): NamedPane => ({ pane_id: '%' + name.length, name, target: 't', command, topic: '', path: '/x' });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-personas-'));
  dbPath = path.join(dir, 'loom.db');
  started = [];
  delivered = [];
  typed = [];
  panes = [];
  startOk = true;
  sidSeq = 0;
  runnerOut = async () => '{"hair":"curly"}';
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const fakeDeps = (): Partial<PersonaDeps> => ({
  openDb: () => openDb(dbPath),
  now: () => 5000,
  home: dir,
  runner: () => runnerOut(),
  panes: () => panes,
  deliverPane: (p, t) => (typed.push({ pane: p, text: t }), { ok: true, detail: 'delivered' }),
  deliverToChat: async (sid, prompt, _proj, file) => (delivered.push({ sid, prompt, file }), { ok: true, detail: 'sent to the chat', how: 'sent' }),
  startThread: async (i) => (started.push(i), startOk ? { ok: true, pane_id: '%9', where: 'loom-x · pane 1' } : { ok: false, detail: 'no pane' }),
  newSessionId: () => `sid-${++sidSeq}`,
  dirExists: (d) => d.startsWith('/work/'),
});

const table = (): Record<string, RouteDef> => Object.fromEntries(makePersonaRoutes(fakeDeps()).map((r) => [`${r.method} ${r.path}`, r]));

type Res = { status: number; body: Record<string, any> };
async function hit(t: Record<string, RouteDef>, key: string, body?: unknown): Promise<Res> {
  const r = t[key];
  if (!r) throw new Error('no route ' + key);
  let out: Res | null = null;
  const ctx = {
    req: {} as never, res: {} as never,
    url: new URL('http://localhost:4317' + r.path),
    json: (status: number, b: unknown) => (out = { status, body: b as Record<string, any> }),
    body: async () => (body && typeof body === 'object' ? (body as Record<string, unknown>) : body === undefined ? {} : null),
  } as RouteCtx;
  await r.handler!(ctx);
  if (!out) throw new Error('no response');
  return out;
}

const withDb = <T>(f: (db: Database.Database) => T): T => {
  const db = openDb(dbPath);
  try {
    return f(db);
  } finally {
    db.close();
  }
};

const create = (t: Record<string, RouteDef>, over: Record<string, unknown> = {}) =>
  hit(t, 'POST /api/personas/create', { name: 'Kit', handle: 'kit', area: 'web', brief: 'Own acme/web.', project_dir: '/work/acme-web', ...over });

describe('route table', () => {
  it('every agent route is in the guarded table with the right kind', () => {
    const mine = makePersonaRoutes();
    expect(mine).toHaveLength(14);
    for (const r of mine) expect(ROUTES.find((x) => x.method === r.method && x.path === r.path), `${r.method} ${r.path}`).toBeTruthy();
    const kind = (p: string) => mine.find((r) => r.path === p)!.kind;
    expect(kind('/api/personas')).toBe('read');
    expect(kind('/api/personas/send')).toBe('browser+cli');
    expect(kind('/api/cli/persona/lessons')).toBe('cli');
    expect(kind('/api/cli/persona/whoami')).toBe('cli');
    for (const r of mine.filter((x) => !['/api/personas', '/api/personas/send', '/api/cli/persona/lessons', '/api/cli/persona/whoami'].includes(x.path))) expect(r.kind, r.path).toBe('browser');
  });
  it('the unwired defaults never reach a model or a pane', async () => {
    expect(getPersonaDeps().panes()).toEqual([]);
    await expect(getPersonaDeps().runner('x')).rejects.toThrow(/off under tests/);
    expect((await getPersonaDeps().startThread({ prompt: 'x', projectDir: '/x', agent: 'claude' })).ok).toBe(false);
  });
});

describe('create, list, update, delete', () => {
  it('create picks the face with the runner and lists with its svg', async () => {
    const t = table();
    const r = await create(t);
    expect(r.status).toBe(200);
    expect(r.body.persona).toMatchObject({ handle: 'kit', avatar: { hair: 'curly' } });
    expect(r.body.persona.avatar_svg).toContain('<svg');
    const list = await hit(t, 'GET /api/personas');
    expect(list.body.personas).toHaveLength(1);
    expect(list.body.personas[0]).toMatchObject({ handle: 'kit', state: 'asleep', memory_cap: 150, chats: [], memory: [], decisions: [] });
  });
  it('a failing or hanging model never fails creation', async () => {
    const t = table();
    runnerOut = async () => { throw new Error('no model'); };
    const r = await create(t);
    expect(r.status).toBe(200);
    expect(r.body.persona.avatar).toEqual(seededAvatar('kit'));
  });
  it('rejects a bad or taken handle before any model call', async () => {
    let calls = 0;
    runnerOut = async () => (calls++, '{}');
    const t = table();
    expect((await create(t, { handle: 'blue-vanilla' })).status).toBe(400);
    expect((await create(t, { handle: 'new' })).status).toBe(400);
    expect((await create(t, { name: '' })).status).toBe(400);
    expect((await create(t)).status).toBe(200);
    const n = calls;
    const again = await create(t);
    expect(again).toMatchObject({ status: 409, body: { ok: false } });
    expect(again.body.error).toBe(again.body.detail);
    expect(calls).toBe(n);
  });
  it('updates, re-picks the face, and deletes', async () => {
    const t = table();
    const id = (await create(t)).body.persona.id;
    expect((await hit(t, 'POST /api/personas/update', { id, brief: 'New' })).body.persona.brief).toBe('New');
    expect((await hit(t, 'POST /api/personas/update', { id: 'nope', brief: 'x' })).status).toBe(404);
    runnerOut = async () => '{"hair":"bun","accessory":"cap"}';
    const av = await hit(t, 'POST /api/personas/avatar', { id });
    expect(av.body).toMatchObject({ ok: true, avatar: { hair: 'bun', accessory: 'cap' } });
    expect(av.body.avatar_svg).toContain('<svg');
    expect((await hit(t, 'POST /api/personas/avatar', { id: 'nope' })).status).toBe(404);
    expect((await hit(t, 'POST /api/personas/delete', { id })).status).toBe(200);
    expect((await hit(t, 'POST /api/personas/delete', { id })).status).toBe(404);
  });
});

describe('memory routes', () => {
  it('add, edit, forget', async () => {
    const t = table();
    const id = (await create(t)).body.persona.id;
    const m = await hit(t, 'POST /api/personas/memory/add', { id, text: 'use yarn' });
    expect(m.body.memory).toMatchObject({ text: 'use yarn', source: 'user' });
    const mid = m.body.memory.id;
    expect((await hit(t, 'POST /api/personas/memory/edit', { id, memory_id: mid, text: 'use yarn always' })).body.memory.text).toBe('use yarn always');
    expect((await hit(t, 'POST /api/personas/memory/edit', { id, memory_id: 999, text: 'x' })).status).toBe(404);
    expect((await hit(t, 'POST /api/personas/memory/add', { id, text: '  ' })).status).toBe(400);
    expect((await hit(t, 'POST /api/personas/memory/forget', { id, memory_id: mid })).status).toBe(200);
    expect(withDb((db) => listMemory(db, id))).toEqual([]);
  });
});

describe('send', () => {
  it('a plain @kit message starts a new chat that knows who it is, and logs why', async () => {
    const t = table();
    const id = (await create(t)).body.persona.id;
    withDb((db) => listMemory(db, id));
    await hit(t, 'POST /api/personas/memory/add', { id, text: 'use yarn' });
    const r = await hit(t, 'POST /api/personas/send', { text: '@kit fix the footer', focus: true });
    expect(r.status).toBe(200);
    expect(r.body.decision).toMatchObject({ decision: 'new', rule: 'default', session_id: 'sid-1', from_session_id: '' });
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ prompt: 'fix the footer', projectDir: '/work/acme-web', agent: 'claude', sessionId: 'sid-1', focus: true });
    const sys = fs.readFileSync(started[0].systemPromptFile!, 'utf-8');
    expect(sys).toContain('You are Kit (@kit)');
    expect(sys).toContain('- use yarn');
    expect(withDb((db) => listPersonaChats(db, id))).toMatchObject([{ session_id: 'sid-1', agent: 'claude', origin: 'new' }]);
    expect(withDb((db) => recentDecisions(db, id))).toMatchObject([{ decision: 'new', rule: 'default', session_id: 'sid-1', message: 'fix the footer' }]);
  });
  it('@kit continue resumes the latest chat with the identity file; with none it starts new and says so', async () => {
    const t = table();
    const id = (await create(t)).body.persona.id;
    const none = await hit(t, 'POST /api/personas/send', { text: '@kit continue pick it up' });
    expect(none.body.decision).toMatchObject({ decision: 'new', rule: 'explicit' });
    expect(none.body.decision.reason).toMatch(/no earlier chat/);
    const r = await hit(t, 'POST /api/personas/send', { text: '@kit continue and now the header' });
    expect(r.body.decision).toMatchObject({ decision: 'resume', rule: 'explicit', session_id: 'sid-1' });
    expect(delivered).toEqual([{ sid: 'sid-1', prompt: 'and now the header', file: expect.stringContaining(path.join('personas', id, 'system.md')) }]);
    expect(withDb((db) => recentDecisions(db, id, 5)).map((d) => d.decision)).toEqual(['resume', 'new']);
  });
  it('@kit new starts a fresh chat even when one exists', async () => {
    const t = table();
    await create(t);
    await hit(t, 'POST /api/personas/send', { text: '@kit one' });
    const r = await hit(t, 'POST /api/personas/send', { text: '@kit new two' });
    expect(r.body.decision).toMatchObject({ decision: 'new', rule: 'explicit', session_id: 'sid-2' });
    expect(started.map((s) => s.prompt)).toEqual(['one', 'two']);
  });
  it('a hyphenated running pane name relays into that chat and logs nothing', async () => {
    const t = table();
    await create(t);
    panes = [pane('blue-vanilla')];
    const r = await hit(t, 'POST /api/personas/send', { text: '@blue-vanilla run the tests\nplease' });
    expect(r.body).toMatchObject({ ok: true, decision: { decision: 'relay', rule: 'pane_name' } });
    expect(typed).toEqual([{ pane: '%12', text: 'run the tests please' }]);
    panes = [pane('blue-vanilla', 'nvim')];
    expect((await hit(t, 'POST /api/personas/send', { text: '@blue-vanilla hi' })).status).toBe(409);
    panes = [pane('blue-vanilla'), pane('blue-vanilla')];
    expect((await hit(t, 'POST /api/personas/send', { text: '@blue-vanilla hi' })).status).toBe(409);
    expect(withDb((db) => (db.prepare(`SELECT COUNT(*) n FROM persona_decisions`).get() as { n: number }).n)).toBe(0);
  });
  it('refuses unknown names, empty messages, and text without @; a failed launch records nothing', async () => {
    const t = table();
    const id = (await create(t)).body.persona.id;
    expect((await hit(t, 'POST /api/personas/send', { text: '@ghost hi' })).status).toBe(404);
    expect((await hit(t, 'POST /api/personas/send', { text: '@kit' })).status).toBe(400);
    expect((await hit(t, 'POST /api/personas/send', { text: 'kit hi' })).status).toBe(400);
    startOk = false;
    expect(await hit(t, 'POST /api/personas/send', { text: '@kit hi' })).toMatchObject({ status: 409, body: { ok: false, error: 'no pane' } });
    expect(withDb((db) => listPersonaChats(db, id))).toEqual([]);
    expect(withDb((db) => recentDecisions(db, id))).toEqual([]);
  });
  it('an agent with no folder falls back to the caller project, then to none', async () => {
    const t = table();
    await create(t, { project_dir: '' });
    expect((await hit(t, 'POST /api/personas/send', { text: '@kit hi' })).status).toBe(400);
    const r = await sendPersonaText({ ...getPersonaDeps(), ...fakeDeps() } as PersonaDeps, '@kit hi', { project: '/work/other' });
    expect(r.status).toBe(200);
    expect(started.at(-1)?.projectDir).toBe('/work/other');
  });
  it('sendPersonaText marks an unknown name unmatched, for the phone to treat as plain text', async () => {
    const r = await sendPersonaText({ ...getPersonaDeps(), ...fakeDeps() } as PersonaDeps, '@someone look at this');
    expect(r).toMatchObject({ status: 404, unmatched: true });
  });
  it('switch with nothing to switch is a 404', async () => {
    expect(await hit(table(), 'POST /api/personas/switch', { session_id: 'x' })).toMatchObject({ status: 404, body: { ok: false } });
  });
});

describe('shelf and lessons', () => {
  it('the shelf remembers one of three states', async () => {
    const t = table();
    expect((await hit(t, 'POST /api/personas/shelf', { state: 'collapsed' })).body).toEqual({ ok: true, state: 'collapsed' });
    expect(withDb((db) => getSetting(db, 'agents_shelf'))).toBe('collapsed');
    expect((await hit(t, 'POST /api/personas/shelf', { state: 'x' })).status).toBe(400);
  });
  it('lessons file under the agent that owns the chat', async () => {
    const t = table();
    const id = (await create(t)).body.persona.id;
    withDb((db) => recordPersonaChat(db, id, 'claude', 'sid-77'));
    const r = await hit(t, 'POST /api/cli/persona/lessons', { session_id: 'sid-77', lessons: [' one ', '', 'two', 'three', 'four'] });
    expect(r.body).toEqual({ ok: true, persona_id: id, added: 3 });
    expect(withDb((db) => listMemory(db, id)).map((m) => m.text)).toEqual(['one', 'two', 'three']);
    expect((await hit(t, 'POST /api/cli/persona/lessons', { session_id: 'stranger', lessons: ['x'] })).status).toBe(404);
    expect((await hit(t, 'POST /api/cli/persona/lessons', { session_id: 'sid-77', lessons: 'x' })).status).toBe(400);
  });
  it('whoami names the agent that owns the chat, and null for an ordinary one', async () => {
    const t = table();
    const id = (await create(t)).body.persona.id;
    withDb((db) => recordPersonaChat(db, id, 'claude', 'sid-77'));
    const ask = async (sid: string) => {
      const r = t['GET /api/cli/persona/whoami'];
      let out: Res | null = null;
      await r.handler!({ req: {} as never, res: {} as never, url: new URL('http://localhost:4317/api/cli/persona/whoami?session_id=' + sid), json: (status: number, b: unknown) => (out = { status, body: b as Record<string, any> }), body: async () => ({}) } as RouteCtx);
      return out!.body;
    };
    expect(await ask('sid-77')).toEqual({ ok: true, persona: { handle: 'kit', name: 'Kit', area: 'web' } });
    expect(await ask('stranger')).toEqual({ ok: true, persona: null });
  });
  it('memory/review runs the review now and reports the before and after counts', async () => {
    const t = table();
    const id = (await create(t)).body.persona.id;
    for (const x of ['a', 'b', 'c']) await hit(t, 'POST /api/personas/memory/add', { id, text: x });
    runnerOut = async () => '{"keep":[{"id":1}]}';
    // Added by the user, so all three are protected: nothing changes.
    expect((await hit(t, 'POST /api/personas/memory/review', { id })).body).toEqual({ ok: true, before: 3, after: 3 });
    runnerOut = async () => 'not json';
    expect((await hit(t, 'POST /api/personas/memory/review', { id })).status).toBe(502);
    expect((await hit(t, 'POST /api/personas/memory/review', { id: 'nope' })).status).toBe(404);
  });
});
