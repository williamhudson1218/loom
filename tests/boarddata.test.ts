import { describe, it, expect } from 'vitest';
import path from 'node:path';
import type http from 'node:http';
import { openDb } from '../src/db.ts';
import { parseJsonlFile } from '../src/parser.ts';
import { upsertChat } from '../src/indexer.ts';
import { renderDashboard, type ChatView } from '../src/dashboard.ts';
import { BOARD_ROW_OMIT, BOARD_TICKS_JS, BoardMemo, boardReplyFor, boardRow, buildBoardBody, FIRST_MESSAGE_MAX } from '../src/boarddata.ts';
import { termToken } from '../src/ptybridge.ts';
import { createServer, sendBoardData } from '../src/server.ts';

const T0 = 1_700_000_000_000;
const view = (sid: string, over: Partial<ChatView> = {}): ChatView => ({
  agent: 'claude', session_id: sid, project: 'acme-app', project_dir: '/r', jsonl_path: `/nope/${sid}.jsonl`, title: `chat ${sid}`,
  claude_auto_title: '', pr_url: '', overview: 'o'.repeat(300), state: 'done', breakdown: ['a'.repeat(200), 'b'.repeat(200)], first_message: 'f'.repeat(1000),
  message_count: 3, started_at: T0, last_active_at: T0, last_turn_at: T0, activity: { '2026-01-01': 4 }, summary_pending: false, saved: false, saved_at: 0, tags: [], ...over,
});
const payload = (chats: ChatView[], over: Record<string, unknown> = {}) => ({ defaultAgent: 'claude', chats, live: {}, ships: [{ repo: '/r', generatedAt: T0 }], ...over });

describe('board rows', () => {
  it('leave off the summary, activity and transcript path, and trim the first message', () => {
    const r = boardRow(view('a')) as Record<string, unknown>;
    for (const k of BOARD_ROW_OMIT) expect(r).not.toHaveProperty(k);
    expect(String(r.first_message).length).toBe(FIRST_MESSAGE_MAX);
    expect(r.title).toBe('chat a');
    expect(r.last_active_at).toBe(T0);
  });
  it('the page\'s first paint carries the same trimmed rows', () => {
    const html = renderDashboard([view('a')], T0);
    const data = html.slice(html.indexOf('const DATA = ') + 13, html.indexOf(';\nconst TERM_TOKEN'));
    const chat = JSON.parse(data).chats[0];
    expect(chat).not.toHaveProperty('breakdown');
    expect(chat).not.toHaveProperty('overview');
  });
});

describe('board body and ETag', () => {
  it('the full body has no summary fields and carries ticks in the board order', () => {
    const b = buildBoardBody(payload([view('b', { last_active_at: T0 + 5 }), view('a')]));
    const d = JSON.parse(b.full);
    expect(d.chats.map((c: { session_id: string }) => c.session_id)).toEqual(['a', 'b']); // key order
    expect(d.chats[0]).not.toHaveProperty('breakdown');
    expect(d.chats[0]).not.toHaveProperty('overview');
    expect(d.chats[0]).not.toHaveProperty('last_active_at');
    expect(d.ticks).toEqual([['claude:b', T0 + 5, T0], ['claude:a', T0, T0]]);
    expect(d.ships[0]).not.toHaveProperty('generatedAt');
  });
  it('a timestamp-only change (and the re-sort it causes) keeps the stable tag; the reply is ticks only', () => {
    const before = buildBoardBody(payload([view('a'), view('b')]));
    const after = buildBoardBody(payload([view('b', { last_active_at: T0 + 9, last_turn_at: T0 + 9 }), view('a')], { ships: [{ repo: '/r', generatedAt: T0 + 15_000 }] }));
    expect(after.stableTag).toBe(before.stableTag);
    expect(after.etag).not.toBe(before.etag);
    expect(boardReplyFor(before.etag, after)).toBe('ticks');
    expect(JSON.parse(after.ticksOnly)).toEqual({ unchanged: true, ticks: [['claude:b', T0 + 9, T0 + 9], ['claude:a', T0, T0]] });
    expect(boardReplyFor(after.etag, after)).toBe('not-modified');
  });
  it('a summary-only change does not change the body at all', () => {
    const a = buildBoardBody(payload([view('a')]));
    const b = buildBoardBody(payload([view('a', { overview: 'new', breakdown: ['x'], message_count: 9, activity: { d: 1 } })]));
    expect(b.etag).toBe(a.etag);
  });
  it('a real change (title, state) sends the full body', () => {
    const a = buildBoardBody(payload([view('a')]));
    const b = buildBoardBody(payload([view('a', { title: 'renamed' })]));
    expect(boardReplyFor(a.etag, b)).toBe('full');
    expect(boardReplyFor(undefined, b)).toBe('full');
  });
  it('sendBoardData answers 304, ticks or full by If-None-Match', () => {
    const b = buildBoardBody(payload([view('a')]));
    const call = (inm?: string) => {
      const out: { code?: number; headers?: Record<string, string>; body?: string } = {};
      const res = { writeHead: (c: number, h: Record<string, string>) => { out.code = c; out.headers = h; }, end: (s?: string) => { out.body = s; } } as unknown as http.ServerResponse;
      sendBoardData({ headers: inm ? { 'if-none-match': inm } : {} } as http.IncomingMessage, res, b);
      return out;
    };
    expect(call(b.etag).code).toBe(304);
    const t = call(`"${b.stableTag}.stale"`);
    expect(t.code).toBe(200);
    expect(JSON.parse(t.body!)).toMatchObject({ unchanged: true, ticks: [['claude:a', T0, T0]] });
    expect(JSON.parse(t.body!).generatedAt).toBeGreaterThan(0);
    const f = JSON.parse(call().body!);
    expect(f.chats).toHaveLength(1);
    expect(f.ticks).toHaveLength(1);
  });
});

describe('BoardMemo', () => {
  it('builds once per snapshot and salt, and again after clear', () => {
    const m = new BoardMemo<object>();
    const s1 = {}, s2 = {};
    let n = 0;
    const build = () => { n++; return buildBoardBody(payload([view('a')])); };
    const b1 = m.get(s1, '0', build);
    expect(m.get(s1, '0', build)).toBe(b1);
    expect(n).toBe(1);
    m.get(s2, '0', build);
    expect(n).toBe(2);
    m.get(s2, '1', build); // a focus request moved
    expect(n).toBe(3);
    m.clear();
    m.get(s2, '1', build);
    expect(n).toBe(4);
  });
});

describe('the page puts ticks back', () => {
  const applyTicks = new Function(`${BOARD_TICKS_JS}; return applyTicks;`)() as (c: Record<string, unknown>[], t: unknown) => Record<string, unknown>[];
  it('restores timestamps and order; rows the ticks do not name stay, at the end', () => {
    const rows = [{ agent: 'claude', session_id: 'a' }, { agent: 'claude', session_id: 'b' }, { agent: 'claude', session_id: 'sample-1', last_active_at: 7 }];
    const out = applyTicks(rows, [['claude:b', 20, 19], ['claude:a', 10, 9]]);
    expect(out.map((c) => c.session_id)).toEqual(['b', 'a', 'sample-1']);
    expect(out[0]).toMatchObject({ last_active_at: 20, last_turn_at: 19 });
    expect(out[2].last_active_at).toBe(7);
    expect(applyTicks(rows, undefined)).toBe(rows);
  });
});

describe('routes', () => {
  async function withServer<T>(fn: (get: (p: string) => Promise<Response>) => Promise<T>): Promise<T> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('server did not bind');
    const get = (p: string) => fetch(`http://127.0.0.1:${address.port}${p}`, { headers: { origin: `http://127.0.0.1:${address.port}`, 'x-loom-token': termToken() } });
    try {
      return await fn(get);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  it('/api/data rows have no summary; /api/chat-summary and /api/chat-text serve it', async () => {
    const db = openDb();
    const parsed = await parseJsonlFile(path.join(__dirname, 'fixtures', 'sample-chat.jsonl'));
    upsertChat(db, parsed, 1000, 5000);
    db.prepare(`UPDATE chats SET overview = 'the overview', breakdown_json = '["moment one"]' WHERE session_id = 'sess-abc'`).run();
    db.close();
    await withServer(async (get) => {
      const d = (await (await get('/api/data')).json()) as { chats: Record<string, unknown>[]; ticks: [string, number, number][] };
      const row = d.chats.find((c) => c.session_id === 'sess-abc')!;
      expect(row).toBeTruthy();
      expect(row).not.toHaveProperty('breakdown');
      expect(row).not.toHaveProperty('overview');
      expect(d.ticks.some((t) => t[0] === 'claude:sess-abc')).toBe(true);
      const s = (await (await get('/api/chat-summary?session=sess-abc&agent=claude')).json()) as Record<string, unknown>;
      expect(s).toMatchObject({ ok: true, session_id: 'sess-abc', overview: 'the overview', breakdown: ['moment one'] });
      expect((await get('/api/chat-summary?session=nope&agent=claude')).status).toBe(404);
      const t = (await (await get('/api/chat-text')).json()) as { text: Record<string, string> };
      expect(t.text['claude:sess-abc']).toContain('the overview');
    });
  });
});
