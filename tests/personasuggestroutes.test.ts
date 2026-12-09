import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openDb } from '../src/db.ts';
import { addMemory, getPersona, getPersonaByHandle, listMemory, listPersonas, recordPersonaChat, type ChatLite } from '../src/personas.ts';
import { insertSuggestion, openSuggestions, getSuggestion } from '../src/personasuggest.ts';
import { makePersonaRoutes, type PersonaDeps } from '../src/routes/personas.ts';
import type { RouteCtx, RouteDef } from '../src/routes/index.ts';

let dir: string;
let dbPath: string;
let views: ChatLite[];
let prompts: string[];
let suggestOut: string;
const NOW = new Date(2026, 11, 7, 10, 0, 0).getTime();
const DAY = 86_400_000;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-suggest-'));
  dbPath = path.join(dir, 'loom.db');
  views = [];
  prompts = [];
  suggestOut = '{"suggestions":[]}';
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const fakeDeps = (): Partial<PersonaDeps> => ({
  openDb: () => openDb(dbPath),
  now: () => NOW,
  home: dir,
  // The suggestion prompt gets the suggestions; the face prompts get a face. Never a real model.
  runner: async (p) => (prompts.push(p), p.includes('<ordinary_chats>') ? suggestOut : '{"kind":"fox"}'),
  views: () => views,
  dirExists: () => true,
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
    body: async () => (body && typeof body === 'object' ? (body as Record<string, unknown>) : {}),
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

const chat = (sid: string, daysAgo: number): ChatLite => ({ agent: 'claude', session_id: sid, title: 'Chat ' + sid, overview: 'About ' + sid, last_active_at: NOW - daysAgo * DAY });
const themed = () => [chat('c1', 1), chat('c2', 1), chat('c3', 2), chat('c4', 3), chat('c5', 4), chat('c6', 4)];
const mkAgent = (handle: string) =>
  withDb((db) => {
    const t = Date.now();
    db.prepare(`INSERT INTO personas (id, handle, name, area, brief, project_dir, avatar, created_at, updated_at) VALUES (?, ?, ?, 'web', 'Own web.', '/work/acme', '{}', ?, ?)`).run('p_' + handle, handle, handle[0].toUpperCase() + handle.slice(1), t, t);
    return 'p_' + handle;
  });
const newPayload = { name: 'Lex', handle: 'lex', area: 'Contracts', brief: 'Read contracts.', chats: ['c1', 'c2'] };
const item = { kind: 'new', name: 'Lex', handle: 'lex', area: 'Contracts', brief: 'Read contracts.', why: 'Six chats.', chats: ['c1', 'c2', 'c3', 'c4', 'c5'] };

describe('suggest routes', () => {
  it('run asks once, returns how many were added, and the list and board carry them', async () => {
    const t = table();
    views = themed();
    suggestOut = JSON.stringify({ suggestions: [item] });
    const r = await hit(t, 'POST /api/personas/suggest/run');
    expect(r).toMatchObject({ status: 200, body: { ok: true, added: 1, skipped: '' } });
    expect(prompts.filter((p) => p.includes('<ordinary_chats>'))).toHaveLength(1);
    const list = await hit(t, 'GET /api/personas');
    expect(list.body.suggestions).toHaveLength(1);
    expect(list.body.suggestions[0]).toMatchObject({ kind: 'new', why: 'Six chats.', payload: { handle: 'lex', chats: ['c1', 'c2', 'c3', 'c4', 'c5'] } });
    // Running again the same day still asks (no day gate), and adds nothing for the same key.
    expect((await hit(t, 'POST /api/personas/suggest/run')).body).toMatchObject({ ok: true, added: 0 });
    expect(prompts.filter((p) => p.includes('<ordinary_chats>'))).toHaveLength(2);
  });
  it('run says why it did not look', async () => {
    const t = table();
    expect((await hit(t, 'POST /api/personas/suggest/run')).body).toMatchObject({ ok: true, added: 0, skipped: 'little' });
    views = themed();
    withDb((db) => ['aa', 'bb', 'cc'].forEach((h) => insertSuggestion(db, 'new', 'new:' + h, { ...newPayload, handle: h }, 'w', 1)));
    expect((await hit(t, 'POST /api/personas/suggest/run')).body).toMatchObject({ added: 0, skipped: 'open' });
    expect(prompts).toEqual([]);
  });
  it('dismiss closes one, and a second dismiss or an unknown id is a 404', async () => {
    const t = table();
    withDb((db) => insertSuggestion(db, 'new', 'new:lex', newPayload, 'w', 1));
    const id = withDb((db) => openSuggestions(db)[0].id);
    expect((await hit(t, 'POST /api/personas/suggest/dismiss', { id })).body).toEqual({ ok: true });
    expect(withDb((db) => getSuggestion(db, id)!.status)).toBe('dismissed');
    expect((await hit(t, 'POST /api/personas/suggest/dismiss', { id })).status).toBe(404);
    expect((await hit(t, 'POST /api/personas/suggest/dismiss', { id: 'x' })).status).toBe(404);
    expect((await hit(t, 'GET /api/personas')).body.suggestions).toEqual([]);
  });
  it('accept creates the new agent with the typed edits and a picked face, and marks it accepted', async () => {
    const t = table();
    withDb((db) => insertSuggestion(db, 'new', 'new:lex', newPayload, 'w', 1));
    const id = withDb((db) => openSuggestions(db)[0].id);
    const r = await hit(t, 'POST /api/personas/suggest/accept', { id, name: 'Lexi', handle: '@lexi', area: 'Legal', brief: 'Mine.', project_dir: '/work/legal' });
    expect(r.status).toBe(200);
    expect(r.body.persona).toMatchObject({ name: 'Lexi', handle: 'lexi', area: 'Legal', brief: 'Mine.', project_dir: '/work/legal', avatar: { kind: 'fox' } });
    expect(r.body.persona.avatar_svg).toContain('<svg');
    expect(withDb((db) => getSuggestion(db, id)!.status)).toBe('accepted');
    expect(withDb((db) => listPersonas(db)).map((p) => p.handle)).toEqual(['lexi']);
  });
  it('accept with a taken or bad handle fails before any model call and keeps the suggestion open', async () => {
    const t = table();
    mkAgent('lex');
    withDb((db) => insertSuggestion(db, 'new', 'new:lex', newPayload, 'w', 1));
    const id = withDb((db) => openSuggestions(db)[0].id);
    expect((await hit(t, 'POST /api/personas/suggest/accept', { id })).status).toBe(409);
    expect((await hit(t, 'POST /api/personas/suggest/accept', { id, handle: 'new' })).status).toBe(400);
    expect((await hit(t, 'POST /api/personas/suggest/accept', { id, name: '' })).status).toBe(400);
    expect((await hit(t, 'POST /api/personas/suggest/accept', { id: 9999 })).status).toBe(404);
    expect(prompts).toEqual([]);
    expect((await hit(t, 'POST /api/personas/suggest/accept', { id, handle: 'lexa', project_dir: 'rel' })).status).toBe(400);
    expect(withDb((db) => getSuggestion(db, id)!.status)).toBe('open');
  });
  it('accept of a split narrows the old agent and moves its memory lines', async () => {
    const t = table();
    const kit = mkAgent('kit');
    withDb((db) => {
      for (let i = 1; i <= 3; i++) addMemory(db, kit, 'Lesson ' + i, 'chat', '', 100 + i);
      recordPersonaChat(db, kit, 'claude', 'k1', { now: 1000 });
    });
    const ids = withDb((db) => listMemory(db, kit).map((m) => m.id));
    withDb((db) => insertSuggestion(db, 'split', 'split:' + kit, { agent_id: kit, keep: { area: 'Releases', brief: 'Only releases.' }, new: { name: 'Ci', handle: 'ci', area: 'CI', brief: 'Green.' }, move: [ids[0], ids[2]] }, 'w', 1));
    const list = await hit(t, 'GET /api/personas');
    expect(list.body.suggestions[0]).toMatchObject({ kind: 'split', agent_name: 'Kit', agent_handle: 'kit' });
    const r = await hit(t, 'POST /api/personas/suggest/accept', { id: list.body.suggestions[0].id });
    expect(r.body).toMatchObject({ ok: true, moved: 2, persona: { handle: 'ci', area: 'CI', project_dir: '/work/acme' } });
    expect(withDb((db) => getPersona(db, kit))).toMatchObject({ area: 'Releases', brief: 'Only releases.' });
    expect(withDb((db) => listMemory(db, getPersonaByHandle(db, 'ci')!.id)).map((m) => m.id)).toEqual([ids[0], ids[2]]);
    expect(withDb((db) => listMemory(db, kit)).map((m) => m.id)).toEqual([ids[1]]);
    expect((await hit(t, 'GET /api/personas')).body.suggestions).toEqual([]);
  });
  it('deleting the agent through the route clears its open split suggestion', async () => {
    const t = table();
    const kit = mkAgent('kit');
    withDb((db) => insertSuggestion(db, 'split', 'split:' + kit, { agent_id: kit, keep: { area: 'a', brief: '' }, new: { name: 'Ci', handle: 'ci', area: 'CI', brief: '' }, move: [] }, 'w', 1));
    await hit(t, 'POST /api/personas/delete', { id: kit });
    expect(withDb((db) => openSuggestions(db))).toEqual([]);
  });
});
