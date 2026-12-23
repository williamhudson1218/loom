import { openDb } from '../db.ts';
import { chatTermsNow, closeChatTerm, openChatTerm, refreshChatTerms } from '../chatterms.ts';
import { agentSessionKey, liveSessionsAsync } from '../placements.ts';
import type { RouteCtx, RouteDef } from './index.ts';

// Terminals attached to a chat (src/chatterms.ts). The page reads them off the board poll
// (chatTerms); each write answers with the whole map so it can redraw at once.
//   POST /api/chat-terms        {session, agent}  open one in the chat's current directory
//   POST /api/chat-terms/close  {id, stop?}       409 with `running` until stop is true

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

export const routes: RouteDef[] = [
  { method: 'POST', path: '/api/chat-terms', kind: 'browser', handler: postOpen },
  { method: 'POST', path: '/api/chat-terms/close', kind: 'browser', handler: postClose },
];
