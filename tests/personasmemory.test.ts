import { beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { openDb } from '../src/db.ts';
import {
  MEMORY_CAP, SWEEP_PER_TICK, SWEEP_QUIET_MS, REVIEW_MIN_LINES, addMemory, createPersona, listMemory, listPersonas, memoryTick, planReview, recordPersonaChat,
  reviewDue, reviewMemory, sweepLessons, type MemoryDeps,
} from '../src/personas.ts';

let db: Database.Database;
let calls: string[];
let answer: (prompt: string) => string;
let running: Set<string>;
let now: number;
let tailText: string;

const MIN = 60_000;
beforeEach(() => {
  db = openDb(':memory:');
  calls = [];
  answer = () => '{"lessons":[]}';
  running = new Set();
  now = new Date(2026, 11, 7, 10, 0, 0).getTime();
  tailText = 'user: use pnpm\n\nassistant: ok';
});

const deps = (): MemoryDeps => ({
  runner: async (p) => (calls.push(p), answer(p)),
  now: () => now,
  isRunning: (_a, sid) => running.has(sid),
  tail: () => tailText,
});

const mkPersona = (handle = 'kit') => {
  const r = createPersona(db, { name: 'Kit', handle, area: 'web', brief: 'Own acme/web.', project_dir: '/work/acme-web' }, 1000);
  if (!r.ok) throw new Error(r.error);
  return r.persona;
};

function chat(personaId: string, sid: string, over: { last?: number; messages?: number; lessons_at?: number } = {}) {
  const last = over.last ?? now - 2 * SWEEP_QUIET_MS;
  db.prepare(
    `INSERT INTO chats (agent, session_id, project_dir, jsonl_path, started_at, ended_at, last_active_at, message_count, jsonl_mtime, last_indexed_at) VALUES ('claude', ?, '/work/acme-web', '/x/${sid}.jsonl', 1, ?, ?, ?, 0, 0)`,
  ).run(sid, last, last, over.messages ?? 10);
  recordPersonaChat(db, personaId, 'claude', sid, { now: 1000 });
  if (over.lessons_at) db.prepare(`UPDATE persona_chats SET lessons_at = ? WHERE session_id = ?`).run(over.lessons_at, sid);
}
const lessonsAt = (sid: string) => (db.prepare(`SELECT lessons_at FROM persona_chats WHERE session_id = ?`).get(sid) as { lessons_at: number }).lessons_at;
const texts = (id: string) => listMemory(db, id).map((m) => m.text);

describe('sweepLessons eligibility', () => {
  it('records the lessons of a finished chat once, marks it, and files them as chat lines', async () => {
    const p = mkPersona();
    chat(p.id, 's1');
    answer = () => 'Sure: {"lessons": ["Use pnpm, not npm.", "Run lint first."]}';
    expect(await sweepLessons(db, deps())).toEqual({ checked: 1, added: 2 });
    expect(listMemory(db, p.id).map((m) => [m.text, m.source, m.source_session_id])).toEqual([
      ['Use pnpm, not npm.', 'chat', 's1'],
      ['Run lint first.', 'chat', 's1'],
    ]);
    expect(lessonsAt('s1')).toBe(now);
    expect(await sweepLessons(db, deps())).toEqual({ checked: 0, added: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('Own acme/web.');
    expect(calls[0]).toContain('use pnpm');
  });
  it('skips a running chat, a recent one, a short one, and one the agent already recorded', async () => {
    const p = mkPersona();
    chat(p.id, 'running');
    running.add('running');
    chat(p.id, 'recent', { last: now - SWEEP_QUIET_MS + MIN });
    chat(p.id, 'short', { messages: 5 });
    chat(p.id, 'recorded', { last: now - 40 * MIN, lessons_at: now - 20 * MIN });
    expect(await sweepLessons(db, deps())).toEqual({ checked: 0, added: 0 });
    expect(calls).toEqual([]);
    expect(lessonsAt('running')).toBe(0);
  });
  it('picks a chat up again after new activity', async () => {
    const p = mkPersona();
    chat(p.id, 's1', { last: now - 30 * MIN, lessons_at: now - 60 * MIN });
    expect((await sweepLessons(db, deps())).checked).toBe(1);
  });
  it('does at most SWEEP_PER_TICK chats per call and the rest on the next', async () => {
    const p = mkPersona();
    for (let i = 0; i < SWEEP_PER_TICK + 2; i++) chat(p.id, 's' + i, { last: now - 2 * SWEEP_QUIET_MS - i });
    expect((await sweepLessons(db, deps())).checked).toBe(SWEEP_PER_TICK);
    expect(calls).toHaveLength(SWEEP_PER_TICK);
    expect((await sweepLessons(db, deps())).checked).toBe(2);
  });
  it('a chat with an empty transcript costs no call but is still marked', async () => {
    const p = mkPersona();
    chat(p.id, 's1');
    tailText = '  ';
    await sweepLessons(db, deps());
    expect(calls).toEqual([]);
    expect(lessonsAt('s1')).toBe(now);
  });
});

describe('sweepLessons parsing', () => {
  it.each([
    ['prose', 'I found nothing.'],
    ['broken json', '{"lessons": ["a",'],
    ['wrong shape', '{"lessons": "a"}'],
    ['array', '["a"]'],
    ['empty', ''],
  ])('%s gives no lessons and still marks the chat', async (_n, out) => {
    const p = mkPersona();
    chat(p.id, 's1');
    answer = () => out;
    expect(await sweepLessons(db, deps())).toEqual({ checked: 1, added: 0 });
    expect(listMemory(db, p.id)).toEqual([]);
    expect(lessonsAt('s1')).toBe(now);
  });
  it('a model that throws is marked and not retried', async () => {
    const p = mkPersona();
    chat(p.id, 's1');
    answer = () => {
      throw new Error('boom');
    };
    expect(await sweepLessons(db, deps())).toEqual({ checked: 1, added: 0 });
    expect(lessonsAt('s1')).toBe(now);
  });
  it('keeps at most 3, drops non-strings, repeats of memory and over-long lines', async () => {
    const p = mkPersona();
    addMemory(db, p.id, 'Already known.', 'user', '', 5);
    chat(p.id, 's1');
    answer = () => JSON.stringify({ lessons: ['already known.', 7, 'x'.repeat(301), 'One', 'one', 'Two', 'Three', 'Four'] });
    expect((await sweepLessons(db, deps())).added).toBe(3);
    expect(texts(p.id)).toEqual(['Already known.', 'One', 'Two', 'Three']);
  });
});

describe('reviewMemory safety rules', () => {
  const fill = (p: { id: string }, rows: [string, 'chat' | 'user' | 'review'][]) => rows.map(([t, s]) => (addMemory(db, p.id, t, s, '', 10) as { memory: { id: number } }).memory.id);
  const review = (p: { id: string }) => reviewMemory(db, p.id, deps());

  it('merges chat lines into one review line and drops what the model leaves out', async () => {
    const p = mkPersona();
    const [a, b, c, d] = fill(p, [['a', 'chat'], ['b', 'chat'], ['c', 'review'], ['d', 'chat']]);
    answer = () => JSON.stringify({ keep: [{ id: a }, { text: 'b+c', from: [b, c] }] });
    expect(await review(p)).toEqual({ ok: true, before: 4, after: 2 });
    expect(listMemory(db, p.id).map((m) => [m.text, m.source])).toEqual([['a', 'chat'], ['b+c', 'review']]);
    expect(d).toBeGreaterThan(0);
  });
  it('user lines survive a model that drops them', async () => {
    const p = mkPersona();
    const [u, a] = fill(p, [['mine', 'user'], ['a', 'chat']]);
    answer = () => JSON.stringify({ keep: [{ id: a }] });
    await review(p);
    expect(texts(p.id)).toEqual(['mine', 'a']);
    answer = () => JSON.stringify({ keep: [{ text: 'new', from: [a] }] });
    await review(p);
    expect(listMemory(db, p.id).find((m) => m.id === u)?.text).toBe('mine');
    expect(texts(p.id)).toEqual(['mine', 'new']);
  });
  it('a merge that would replace a user line changes nothing', async () => {
    const p = mkPersona();
    const [u, a] = fill(p, [['mine', 'user'], ['a', 'chat']]);
    answer = () => JSON.stringify({ keep: [{ text: 'merged', from: [u, a] }] });
    expect((await review(p)).ok).toBe(false);
    expect(texts(p.id)).toEqual(['mine', 'a']);
  });
  it.each([
    ['garbage', 'lol'],
    ['no keep', '{"lessons": []}'],
    ['empty keep', '{"keep": []}'],
    ['unknown id', '{"keep": [{"id": 999}]}'],
    ['bad entry', '{"keep": ["a"]}'],
    ['merge without from', '{"keep": [{"text": "x", "from": []}]}'],
    ['merge of an unknown id', '{"keep": [{"text": "x", "from": [999]}]}'],
    ['merge over the line limit', JSON.stringify({ keep: [{ text: 'x'.repeat(301), from: [1] }] })],
  ])('%s changes nothing', async (_n, out) => {
    const p = mkPersona();
    fill(p, [['a', 'chat'], ['b', 'chat']]);
    answer = () => out;
    expect((await review(p)).ok).toBe(false);
    expect(texts(p.id)).toEqual(['a', 'b']);
  });
  it('a line cannot be both kept and merged away', async () => {
    const p = mkPersona();
    const [a, b] = fill(p, [['a', 'chat'], ['b', 'chat']]);
    answer = () => JSON.stringify({ keep: [{ id: a }, { text: 'ab', from: [a, b] }] });
    expect((await review(p)).ok).toBe(false);
    expect(texts(p.id)).toEqual(['a', 'b']);
  });
  it('never returns more than the cap', () => {
    const lines = Array.from({ length: 3 }, (_, i) => ({ id: i + 1, text: 't' + i, source: 'chat' as const, source_session_id: '', created_at: 1 }));
    const many = Array.from({ length: MEMORY_CAP + 1 }, (_, i) => ({ text: 'line ' + i, from: [1] }));
    expect(planReview(lines, JSON.stringify({ keep: many }))).toBeNull();
    expect(planReview(lines, JSON.stringify({ keep: [{ id: 1 }] }))).toEqual({ drop: [2, 3], merged: [] });
  });
  it('a failing or timed-out model changes nothing; empty memory costs no call', async () => {
    const p = mkPersona();
    expect(await review(p)).toEqual({ ok: true, before: 0, after: 0 });
    expect(calls).toEqual([]);
    fill(p, [['a', 'chat']]);
    const slow: MemoryDeps = { ...deps(), runner: () => new Promise(() => {}), reviewTimeoutMs: 5 };
    expect((await reviewMemory(db, p.id, slow)).ok).toBe(false);
    expect(texts(p.id)).toEqual(['a']);
    expect(await reviewMemory(db, 'nope', deps())).toMatchObject({ ok: false });
  });
});

describe('the nightly gate and the tick', () => {
  const lines = (p: { id: string }, n: number) => {
    for (let i = 0; i < n; i++) addMemory(db, p.id, 'line ' + i, 'chat', '', 10 + i);
  };
  const keepAll = () => (answer = () => JSON.stringify({ keep: listMemory(db, listPersonas(db)[0].id).map((m) => ({ id: m.id })) }));

  it('reviews once per local day, and only after 03:00', async () => {
    const p = mkPersona();
    lines(p, REVIEW_MIN_LINES);
    keepAll();
    now = new Date(2026, 11, 7, 2, 59).getTime();
    expect(await reviewDue(db, deps())).toBe(0);
    now = new Date(2026, 11, 7, 3, 0).getTime();
    expect(await reviewDue(db, deps())).toBe(1);
    now = new Date(2026, 11, 7, 23, 0).getTime();
    expect(await reviewDue(db, deps())).toBe(0);
    now = new Date(2026, 11, 8, 3, 5).getTime();
    expect(await reviewDue(db, deps())).toBe(1);
    expect(calls).toHaveLength(2);
  });
  it('skips agents with fewer than 12 lines without a call or a write', async () => {
    const p = mkPersona();
    lines(p, REVIEW_MIN_LINES - 1);
    expect(await reviewDue(db, deps())).toBe(0);
    expect(calls).toEqual([]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'persona_review_day%'`).get()).toEqual({ n: 0 });
  });
  it('a bad answer is not retried the same day', async () => {
    const p = mkPersona();
    lines(p, REVIEW_MIN_LINES);
    answer = () => 'nope';
    await reviewDue(db, deps());
    await reviewDue(db, deps());
    expect(calls).toHaveLength(1);
    expect(texts(p.id)).toHaveLength(REVIEW_MIN_LINES);
  });
  it('with no agents the tick makes no model call and no write', async () => {
    const before = (db.prepare(`SELECT COUNT(*) AS n FROM settings`).get() as { n: number }).n;
    await memoryTick(db, deps());
    expect(calls).toEqual([]);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM settings`).get() as { n: number }).n).toBe(before);
  });
  it('the tick runs the review and the sweep', async () => {
    const p = mkPersona();
    lines(p, REVIEW_MIN_LINES);
    chat(p.id, 's1');
    answer = (prompt) => (prompt.includes('tidy') ? JSON.stringify({ keep: listMemory(db, p.id).map((m) => ({ id: m.id })) }) : '{"lessons":["Use pnpm."]}');
    await memoryTick(db, deps());
    expect(calls).toHaveLength(2);
    expect(texts(p.id)).toContain('Use pnpm.');
  });
});
