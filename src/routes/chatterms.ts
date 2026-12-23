import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openDb } from '../db.ts';
import { chatTermsNow, closeChatTerm, commandRefusal, openChatTerm, readTerm, refreshChatTerms, sendTermKeys, termRows, typeCommand, typeIntoNew, closeOwnTerm } from '../chatterms.ts';
import { agentSessionKey, liveSessionsAsync } from '../placements.ts';
import type { RouteCtx, RouteDef } from './index.ts';

// Terminals attached to a chat (src/chatterms.ts). The page reads them off the board poll
// (chatTerms); each write answers with the whole map so it can redraw at once.
//   POST /api/chat-terms        {session, agent}  open one in the chat's current directory
//   POST /api/chat-terms/close  {id, stop?}       409 with `running` until stop is true
//
// The chat's own agent reaches the same terminals through `loom term` (kind cli). Every call names
// the calling chat, and only that chat's terminals can be read, typed into or closed.
//   GET  /api/cli/terms         ?session&agent          its terminals
//   GET  /api/cli/terms/read    ?session&agent&id&lines the end of one's output
//   POST /api/cli/terms/new     {session, agent, cwd?, text?, run?}
//   POST /api/cli/terms/type    {session, agent, id, text, run?}
//   POST /api/cli/terms/keys    {session, agent, id, keys}
//   POST /api/cli/terms/close   {session, agent, id, stop?}

async function postOpen(ctx: RouteCtx): Promise<void> {
  const b = (await ctx.body()) ?? {};
  if (typeof b.session !== 'string' || (b.agent !== 'claude' && b.agent !== 'codex')) return ctx.json(400, { ok: false, detail: 'session and a valid agent are required' });
  const chat = (await liveSessionsAsync()).get(agentSessionKey(b.agent, b.session));
  if (!chat) return ctx.json(409, { ok: false, detail: 'This chat is not running. Resume it first.' });
  const db = openDb();
  try {
    const r = openChatTerm(db, chat);
    ctx.json(r.ok ? 200 : 409, r.ok ? { ...r, chatTerms: refreshChatTerms(db) } : r);
  } finally {
    db.close();
  }
}

async function postClose(ctx: RouteCtx): Promise<void> {
  const b = (await ctx.body()) ?? {};
  const db = openDb();
  try {
    const r = closeChatTerm(db, Number(b.id), b.stop === true);
    ctx.json(r.ok ? 200 : r.code, { ...r, chatTerms: r.ok ? refreshChatTerms(db) : chatTermsNow() });
  } finally {
    db.close();
  }
}

interface Caller {
  agent: 'claude' | 'codex';
  session_id: string;
}
const callerOf = (session: unknown, agent: unknown): Caller | null =>
  typeof session === 'string' && session && (agent === 'claude' || agent === 'codex') ? { agent, session_id: session } : null;

/** Run a CLI handler with the calling chat and a db; every reply to a change carries that chat's terminals. */
function forChat(fn: (db: Database.Database, chat: Caller, b: Record<string, unknown>, ctx: RouteCtx) => { ok: boolean; code?: number } | Promise<{ ok: boolean; code?: number }>) {
  return async (ctx: RouteCtx): Promise<void> => {
    const b = ctx.req.method === 'GET' ? Object.fromEntries(ctx.url.searchParams) : ((await ctx.body()) ?? {});
    const chat = callerOf(b.session, b.agent);
    if (!chat) return ctx.json(400, { ok: false, detail: 'session and a valid agent are required' });
    const db = openDb();
    try {
      const { code, ...r } = await fn(db, chat, b, ctx);
      const terms = refreshChatTerms(db)[agentSessionKey(chat.agent, chat.session_id)] ?? [];
      const cwd = new Map(termRows(db).map((t) => [t.id, t.cwd]));
      ctx.json(r.ok ? 200 : (code ?? 409), { ...r, terminals: terms.map((t) => ({ id: t.id, name: t.name, running: t.running, open: !!t.pane, cwd: cwd.get(t.id) ?? '' })) });
    } finally {
      db.close();
    }
  };
}

const cliNew = forChat(async (db, chat, b) => {
  const live = (await liveSessionsAsync()).get(agentSessionKey(chat.agent, chat.session_id));
  if (!live) return { ok: false, detail: 'Loom does not see this chat running in one of its panes, so it cannot attach a terminal to it.' };
  // Checked before anything opens, so a refusal leaves no empty terminal behind.
  const bad = b.text === undefined ? null : commandRefusal(b.text);
  if (bad) return { ok: false, code: 400, detail: bad };
  const cwd = typeof b.cwd === 'string' && b.cwd ? b.cwd : live.cwd;
  if (!path.isAbsolute(cwd) || !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return { ok: false, code: 400, detail: `Not a directory: ${cwd}` };
  const r = openChatTerm(db, { ...live, cwd });
  if (r.ok && b.text !== undefined) typeIntoNew(db, r.id, b.text as string, b.run === true);
  return r;
});

export const routes: RouteDef[] = [
  { method: 'POST', path: '/api/chat-terms', kind: 'browser', handler: postOpen },
  { method: 'POST', path: '/api/chat-terms/close', kind: 'browser', handler: postClose },
  { method: 'GET', path: '/api/cli/terms', kind: 'cli', handler: forChat(() => ({ ok: true })) },
  { method: 'GET', path: '/api/cli/terms/read', kind: 'cli', handler: forChat((db, chat, b) => readTerm(db, chat, Number(b.id), Number(b.lines))) },
  { method: 'POST', path: '/api/cli/terms/new', kind: 'cli', handler: cliNew },
  { method: 'POST', path: '/api/cli/terms/type', kind: 'cli', handler: forChat((db, chat, b) => typeCommand(db, chat, Number(b.id), b.text, b.run === true)) },
  { method: 'POST', path: '/api/cli/terms/keys', kind: 'cli', handler: forChat((db, chat, b) => sendTermKeys(db, chat, Number(b.id), b.keys)) },
  { method: 'POST', path: '/api/cli/terms/close', kind: 'cli', handler: forChat((db, chat, b) => closeOwnTerm(db, chat, Number(b.id), b.stop === true)) },
];
