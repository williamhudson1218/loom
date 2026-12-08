import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openDb } from '../src/db.ts';
import {
  buildHandoff, buildRoutePrompt, createPersona, decideRouteAsync, findWorkItem, listPersonaChats, parseAtMessage, parseRouteAnswer, prRefsIn,
  recentDecisions, recordPersonaChat, type ChatLite, type LiveLite, type RouteChat, type RouteEnv, type RouteFacts,
} from '../src/personas.ts';
import { makePersonaRoutes, sendPersonaText, switchPersonaChat, type PersonaDeps } from '../src/routes/personas.ts';
import { claimThread } from '../src/slackowner.ts';
import { parseSlackThread } from '../src/slackref.ts';
import type { NewThreadInput } from '../src/newthread.ts';

const DAY = 86400000;
const NOW = 100 * DAY;
const chat = (sid: string, over: Partial<RouteChat> = {}): RouteChat => ({ agent: 'claude', session_id: sid, last_active_at: NOW - 1000, title: `Title ${sid}`, overview: `About ${sid}`, running: false, ...over });

describe('prRefsIn and findWorkItem', () => {
  it('reads every way of naming a PR', () => {
    expect(prRefsIn('see https://github.com/acme/web/pull/482 now')).toEqual([{ repo: 'acme/web', number: 482 }]);
    expect(prRefsIn('fix #123 and PR 45 and pull request #6, acme/web#7')).toEqual(expect.arrayContaining([
      { repo: '', number: 123 }, { repo: '', number: 45 }, { repo: '', number: 6 }, { repo: 'acme/web', number: 7 },
    ]));
    expect(prRefsIn('nothing here, color #fff, issue 12')).toEqual([]);
  });
  it('a bare #123 matches a pr_url ending in /pull/123; a repo-qualified ref must match the repo', () => {
    const chats = [chat('a', { pr_url: 'https://github.com/acme/web/pull/123' }), chat('b', { pr_url: 'https://github.com/acme/api/pull/9' })];
    expect(findWorkItem('look at #123', { chats })?.chat.session_id).toBe('a');
    expect(findWorkItem('look at acme/api#9', { chats })?.chat.session_id).toBe('b');
    expect(findWorkItem('look at acme/api#123', { chats })).toBeNull();
    expect(findWorkItem('look at #1234', { chats })).toBeNull();
    expect(findWorkItem('look at #123', { chats })?.reason).toBe('Your message names PR #123, which that chat owns.');
  });
  it('a Slack thread owned by one of the chats', () => {
    const chats = [chat('a')];
    expect(findWorkItem('x', { chats, threadOwner: 'a' })?.reason).toMatch(/Slack thread/);
    expect(findWorkItem('x', { chats, threadOwner: 'other' })).toBeNull();
  });
});

describe('model prompt and answer', () => {
  it('lists at most the 10 newest chats and tells the model to prefer null', () => {
    const chats = Array.from({ length: 12 }, (_, i) => chat('s' + i, { running: i === 0 }));
    const p = buildRoutePrompt('do it', chats, NOW);
    expect(p).toContain('id: s9');
    expect(p).not.toContain('id: s10');
    expect(p).toContain('running now');
    expect(p).toMatch(/clearly continues that chat's specific piece of work/);
    expect(p).toMatch(/null/);
  });
  it('parses defensively', () => {
    const chats = [chat('a')];
    expect(parseRouteAnswer('Sure {"chat":"a","confident":true,"why":"same bug."}', chats)).toMatchObject({ chat: { session_id: 'a' }, why: 'same bug' });
    expect(parseRouteAnswer('{"chat":"a","confident":false}', chats)).toBeNull();
    expect(parseRouteAnswer('{"chat":"zzz","confident":true}', chats)).toBeNull();
    expect(parseRouteAnswer('{"chat":null,"confident":true}', chats)).toBeNull();
    expect(parseRouteAnswer('{"chat": oops', chats)).toBeNull();
    expect(parseRouteAnswer('no json', chats)).toBeNull();
  });
});

describe('decideRouteAsync', () => {
  let asked: string[];
  let answer: () => Promise<string>;
  let fraction: number | null;
  beforeEach(() => {
    asked = [];
    answer = async () => '{"chat":null,"confident":false,"why":"unclear"}';
    fraction = 0.1;
  });
  const env = (over: Partial<RouteEnv> = {}): RouteEnv => ({ now: NOW, ask: (p) => (asked.push(p), answer()), contextFraction: () => fraction, timeoutMs: 20, ...over });
  const facts = (chats: RouteChat[], over: Partial<RouteFacts> = {}): RouteFacts => ({ handles: ['kit'], paneNames: [], chats, ...over });
  const go = (t: string, chats: RouteChat[], over: Partial<RouteFacts> = {}, e: RouteEnv = env()) => decideRouteAsync(parseAtMessage(t)!, facts(chats, over), e);

  it('no chats: default new, no model call', async () => {
    expect(await go('@kit hello', [])).toMatchObject({ kind: 'new', rule: 'default' });
    expect(asked).toHaveLength(0);
  });
  it('explicit new, unknown, empty and relay never ask the model', async () => {
    expect(await go('@kit new hello', [chat('a')])).toMatchObject({ kind: 'new', rule: 'explicit' });
    expect((await go('@ghost hi', [chat('a')])).kind).toBe('unknown');
    expect((await go('@kit', [chat('a')])).kind).toBe('empty');
    expect((await go('@blue-vanilla hi', [chat('a')], { paneNames: ['blue-vanilla'] })).kind).toBe('relay');
    expect(asked).toHaveLength(0);
  });
  it('rule 2 beats the model and skips the call', async () => {
    const chats = [chat('a'), chat('b', { pr_url: 'https://github.com/acme/web/pull/482' })];
    answer = async () => '{"chat":"a","confident":true,"why":"x"}';
    expect(await go('@kit review #482', chats)).toMatchObject({ kind: 'resume', rule: 'work_item', session_id: 'b', reason: 'Your message names PR #482, which that chat owns.' });
    expect(asked).toHaveLength(0);
  });
  it('rule 2 by Slack thread', async () => {
    expect(await go('@kit see this', [chat('a'), chat('b')], { threadOwner: 'b' })).toMatchObject({ kind: 'resume', rule: 'work_item', session_id: 'b' });
  });
  it('explicit continue beats work item and the model', async () => {
    const chats = [chat('a'), chat('b', { pr_url: 'https://github.com/acme/web/pull/482' })];
    expect(await go('@kit continue #482', chats)).toMatchObject({ kind: 'resume', rule: 'explicit', session_id: 'a' });
    expect(asked).toHaveLength(0);
  });
  it('rule 4: a confident model pick of a stopped chat is rule model', async () => {
    answer = async () => '{"chat":"b","confident":true,"why":"same footer bug"}';
    const r = await go('@kit the footer again', [chat('a'), chat('b')]);
    expect(r).toMatchObject({ kind: 'resume', rule: 'model', session_id: 'b' });
    expect((r as { reason: string }).reason).toContain('same footer bug');
    expect(asked).toHaveLength(1);
  });
  it('rule 3: a confident pick of a running chat is live_topic, and is never refused', async () => {
    answer = async () => '{"chat":"b","confident":true,"why":"it is on this right now"}';
    fraction = 0.99;
    const r = await go('@kit and the header', [chat('a'), chat('b', { running: true, last_active_at: NOW - 30 * DAY })]);
    expect(r).toMatchObject({ kind: 'resume', rule: 'live_topic', session_id: 'b' });
  });
  it('not confident, null, unknown id, bad JSON, throw, timeout: all default new', async () => {
    const chats = [chat('a')];
    for (const out of ['{"chat":"a","confident":false}', '{"chat":null,"confident":true}', '{"chat":"zzz","confident":true}', 'garbage']) {
      answer = async () => out;
      expect(await go('@kit hi', chats)).toMatchObject({ kind: 'new', rule: 'default' });
    }
    answer = async () => { throw new Error('boom'); };
    expect(await go('@kit hi', chats)).toMatchObject({ kind: 'new', rule: 'default' });
    answer = () => new Promise(() => {});
    expect(await go('@kit hi', chats)).toMatchObject({ kind: 'new', rule: 'default' });
  });

  describe('refusal', () => {
    it('context over 60% hands off; at or under does not', async () => {
      fraction = 0.61;
      const r = await go('@kit continue more', [chat('a', { title: 'Footer' })]);
      expect(r).toMatchObject({ kind: 'handoff', rule: 'too_big', from: { session_id: 'a' } });
      expect((r as { reason: string }).reason).toMatch(/You said continue, but "Footer" is 61% full.*summary/);
      fraction = 0.6;
      expect((await go('@kit continue more', [chat('a')])).kind).toBe('resume');
      fraction = 0.59;
      expect((await go('@kit continue more', [chat('a')])).kind).toBe('resume');
    });
    it('idle over 7 days hands off; just under does not', async () => {
      const r = await go('@kit continue more', [chat('a', { last_active_at: NOW - 7 * DAY - 1 })]);
      expect(r).toMatchObject({ kind: 'handoff', rule: 'too_old' });
      expect((r as { reason: string }).reason).toMatch(/idle for 7 days/);
      expect((await go('@kit continue more', [chat('a', { last_active_at: NOW - 7 * DAY })])).kind).toBe('resume');
      expect((await go('@kit continue more', [chat('a', { last_active_at: NOW - 7 * DAY + 1 })])).kind).toBe('resume');
    });
    it('applies to work-item and model picks; unreadable context counts as not full', async () => {
      fraction = 0.9;
      const w = [chat('a', { pr_url: 'https://github.com/acme/web/pull/5' })];
      expect(await go('@kit about #5', w)).toMatchObject({ kind: 'handoff', rule: 'too_big' });
      answer = async () => '{"chat":"a","confident":true,"why":"same"}';
      expect(await go('@kit about it', [chat('a')])).toMatchObject({ kind: 'handoff', rule: 'too_big' });
      fraction = null;
      expect((await go('@kit about it', [chat('a')])).kind).toBe('resume');
    });
    it('a running chat is relayed into as is, however big or old', async () => {
      fraction = 0.95;
      expect(await go('@kit continue x', [chat('a', { running: true, last_active_at: NOW - 30 * DAY })])).toMatchObject({ kind: 'resume', rule: 'explicit' });
    });
  });
});

describe('buildHandoff', () => {
  it('carries title, overview and the trimmed last message, then the new message', () => {
    const h = buildHandoff({ title: 'Footer fix', overview: 'Fixing the footer.' }, 'x'.repeat(3000) + 'END', 'now the header');
    expect(h).toContain('"Footer fix"');
    expect(h).toContain('Overview: Fixing the footer.');
    expect(h).toContain('END');
    expect(h.length).toBeLessThan(1500 + 400);
    expect(h.endsWith('[New message]\nnow the header')).toBe(true);
  });
});

/* ------------------------------------------------------------ routes */

let dir: string;
let dbPath: string;
let started: NewThreadInput[];
let delivered: { sid: string; prompt: string }[];
let runnerOut: () => Promise<string>;
let asks: number;
let views: ChatLite[];
let live: Record<string, LiveLite>;
let fractions: Record<string, number>;
let sidSeq: number;
let now: number;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-router-'));
  dbPath = path.join(dir, 'loom.db');
  started = [];
  delivered = [];
  asks = 0;
  views = [];
  live = {};
  fractions = {};
  sidSeq = 0;
  now = NOW;
  runnerOut = async () => '{"chat":null,"confident":false}';
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const deps = (): PersonaDeps => ({
  ...makeBase(),
});
function makeBase(): PersonaDeps {
  return {
    openDb: () => openDb(dbPath),
    now: () => now,
    home: dir,
    runner: () => (asks++, runnerOut()),
    views: () => views,
    live: () => live,
    panes: () => [],
    deliverPane: () => ({ ok: true, detail: 'ok' }),
    deliverToChat: async (sid, prompt) => (delivered.push({ sid, prompt }), { ok: true, detail: 'sent', how: 'sent' }),
    startThread: async (i) => (started.push(i), { ok: true, pane_id: '%9', where: 'pane' }),
    newSessionId: () => `new-${++sidSeq}`,
    contextFraction: (p) => fractions[p] ?? null,
    lastAssistant: (p) => (p ? `last words of ${path.basename(p)}` : ''),
    dirExists: (d) => d.startsWith('/work/'),
  };
}
const withDb = <T>(f: (db: Database.Database) => T): T => {
  const db = openDb(dbPath);
  try {
    return f(db);
  } finally {
    db.close();
  }
};
let pid: string;
const seed = (chats: { sid: string; at?: number; title?: string; running?: boolean; pr?: string; jsonl?: string }[]) => {
  pid = withDb((db) => {
    const r = createPersona(db, { name: 'Kit', handle: 'kit', area: 'web', brief: 'Own acme/web.', project_dir: '/work/acme-web' }, 1);
    if (!r.ok) throw new Error(r.error);
    for (const c of chats) recordPersonaChat(db, r.persona.id, 'claude', c.sid, { now: c.at ?? NOW - 1000 });
    return r.persona.id;
  });
  views = chats.map((c) => ({ agent: 'claude', session_id: c.sid, title: c.title ?? `Chat ${c.sid}`, last_active_at: c.at ?? NOW - 1000, overview: `Overview of ${c.sid}`, pr_url: c.pr ?? '', jsonl_path: c.jsonl ?? `/t/${c.sid}.jsonl` }));
  live = Object.fromEntries(chats.filter((c) => c.running).map((c) => [`claude:${c.sid}`, { running: true, working: false }]));
};

describe('send with the router', () => {
  it('rule 2: names the PR, resumes that chat, logs work_item, no model call', async () => {
    seed([{ sid: 'a' }, { sid: 'b', pr: 'https://github.com/acme/web/pull/482' }]);
    const r = await sendPersonaText(deps(), '@kit please review #482');
    expect(r.body.decision).toMatchObject({ decision: 'resume', rule: 'work_item', session_id: 'b', reason: 'Your message names PR #482, which that chat owns.' });
    expect(delivered).toMatchObject([{ sid: 'b', prompt: 'please review #482' }]);
    expect(asks).toBe(0);
  });
  it('rule 2: a Slack thread one of its chats owns', async () => {
    seed([{ sid: 'a' }, { sid: 'b' }]);
    const url = 'https://acme.slack.com/archives/C123ABC/p1700000000123456';
    withDb((db) => claimThread(db, parseSlackThread(url)!, { agent: 'claude', sessionId: 'b', source: 'claim' }));
    const r = await sendPersonaText(deps(), `@kit follow up on ${url}`);
    expect(r.body.decision).toMatchObject({ decision: 'resume', rule: 'work_item', session_id: 'b' });
    expect(asks).toBe(0);
  });
  it('a thread owned by another agent chat does not match', async () => {
    seed([{ sid: 'a' }]);
    const url = 'https://acme.slack.com/archives/C123ABC/p1700000000123456';
    withDb((db) => claimThread(db, parseSlackThread(url)!, { agent: 'claude', sessionId: 'stranger', source: 'claim' }));
    const r = await sendPersonaText(deps(), `@kit see ${url}`);
    expect(r.body.decision).toMatchObject({ decision: 'new', rule: 'default' });
  });
  it('rule 4: the model picks a stopped chat; rule 3 when it is running', async () => {
    seed([{ sid: 'a' }, { sid: 'b', running: true }]);
    runnerOut = async () => '{"chat":"a","confident":true,"why":"same footer"}';
    expect((await sendPersonaText(deps(), '@kit footer again')).body.decision).toMatchObject({ decision: 'resume', rule: 'model', session_id: 'a' });
    runnerOut = async () => '{"chat":"b","confident":true,"why":"on it now"}';
    expect((await sendPersonaText(deps(), '@kit header too')).body.decision).toMatchObject({ decision: 'resume', rule: 'live_topic', session_id: 'b' });
    expect(asks).toBe(2);
  });
  it('a failing model falls through to a new chat', async () => {
    seed([{ sid: 'a' }]);
    runnerOut = async () => { throw new Error('down'); };
    expect((await sendPersonaText(deps(), '@kit hi')).body.decision).toMatchObject({ decision: 'new', rule: 'default' });
  });
  it('refusal: starts a handoff chat, records origin and parent, logs too_big', async () => {
    seed([{ sid: 'a', title: 'Footer fix' }]);
    fractions['/t/a.jsonl'] = 0.7;
    const r = await sendPersonaText(deps(), '@kit continue and now the header');
    expect(r.body.decision).toMatchObject({ decision: 'handoff', rule: 'too_big', session_id: 'new-1', from_session_id: 'a' });
    expect((r.body.decision as { reason: string }).reason).toMatch(/70% full.*summary/);
    expect(delivered).toHaveLength(0);
    expect(started[0].prompt).toContain('Footer fix');
    expect(started[0].prompt).toContain('Overview of a');
    expect(started[0].prompt).toContain('last words of a.jsonl');
    expect(started[0].prompt.endsWith('and now the header')).toBe(true);
    expect(withDb((db) => listPersonaChats(db, pid)).find((c) => c.session_id === 'new-1')).toMatchObject({ origin: 'handoff', from_session_id: 'a' });
    expect(withDb((db) => db.prepare(`SELECT parent_session_id FROM chat_parents WHERE session_id = 'new-1'`).get())).toEqual({ parent_session_id: 'a' });
    expect(withDb((db) => recentDecisions(db, pid)[0].message)).toBe('and now the header');
  });
  it('refusal by age', async () => {
    seed([{ sid: 'a', at: NOW - 8 * DAY }]);
    const r = await sendPersonaText(deps(), '@kit continue it');
    expect(r.body.decision).toMatchObject({ decision: 'handoff', rule: 'too_old', from_session_id: 'a' });
  });
  it('stores the whole message, lists it short', async () => {
    seed([]);
    await sendPersonaText(deps(), '@kit ' + 'x'.repeat(5000));
    expect(withDb((db) => (db.prepare(`SELECT length(message) n FROM persona_decisions`).get() as { n: number }).n)).toBe(5000);
    expect(withDb((db) => recentDecisions(db, pid)[0].message.length)).toBe(500);
  });
});

describe('switch', () => {
  const sw = (sid: string) => switchPersonaChat(deps(), sid);
  it('resume becomes a plain new chat with the same message', async () => {
    seed([{ sid: 'a' }]);
    await sendPersonaText(deps(), '@kit continue fix the footer');
    const r = await sw('a');
    expect(r.status).toBe(200);
    expect(r.body.decision).toMatchObject({ decision: 'new', rule: 'switch', session_id: 'new-1' });
    expect(started[0].prompt).toBe('fix the footer');
    expect(withDb((db) => listPersonaChats(db, pid)).find((c) => c.session_id === 'new-1')?.origin).toBe('new');
  });
  it('a handoff chat switches back into the chat it came from, even when too big', async () => {
    seed([{ sid: 'a' }]);
    fractions['/t/a.jsonl'] = 0.9;
    await sendPersonaText(deps(), '@kit continue now the header');
    const r = await sw('new-1');
    expect(r.body.decision).toMatchObject({ decision: 'resume', rule: 'switch', session_id: 'a' });
    expect(delivered).toEqual([{ sid: 'a', prompt: 'now the header' }]);
  });
  it('a plain new chat switches into the most recently active other chat', async () => {
    seed([{ sid: 'old', at: NOW - 5000 }, { sid: 'mid', at: NOW - 100 }]);
    await sendPersonaText(deps(), '@kit new something');
    const r = await sw('new-1');
    expect(r.body.decision).toMatchObject({ decision: 'resume', session_id: 'mid', rule: 'switch' });
  });
  it('409 when there is no other chat; 404 when nothing was decided', async () => {
    seed([]);
    await sendPersonaText(deps(), '@kit first');
    const r = await sw('new-1');
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ ok: false });
    expect(r.body.error).toMatch(/no other chat/);
    expect((await sw('nope')).status).toBe(404);
    expect((await sw('')).status).toBe(400);
  });
  it('is wired as POST /api/personas/switch', async () => {
    seed([{ sid: 'a' }]);
    await sendPersonaText(deps(), '@kit continue go');
    const route = makePersonaRoutes(deps()).find((r) => r.path === '/api/personas/switch')!;
    let out: { status: number; body: any } | null = null;
    await route.handler!({ json: (status: number, body: unknown) => (out = { status, body }), body: async () => ({ session_id: 'a' }) } as never);
    expect(out!.status).toBe(200);
    expect(out!.body).toMatchObject({ ok: true, decision: { rule: 'switch' } });
  });
});
