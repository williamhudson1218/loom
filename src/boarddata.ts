// The board poll's payload (/api/data): what each chat row carries, and how the reply is
// split so its ETag survives the clock.
//
// Every row used to carry its summary ("key moments" breakdown, overview), its activity
// histogram, message count and transcript path: ~2/3 of a ~960 KB reply polled every 5 s,
// none of it read by the board. The aside fetches a chat's summary on selection
// (/api/chat-summary) and the sidebar search fetches the long text once a query is typed
// (/api/chat-text). first_message is kept, trimmed: it is the untitled row's label.
//
// The live timestamps (last_active_at, last_turn_at) move on every poll while any chat is
// working, and the rows were sorted by them, so the body (and its hash) changed every time.
// They now ride apart as `ticks`: [key, last_active_at, last_turn_at] in the board's order,
// while the rows themselves are sent in a fixed (key) order without them. The ETag is
// "<hash of the rest>.<hash of ticks>": both match -> 304; only the first -> a small
// {unchanged, ticks} reply; neither -> the full body. The page puts ticks back on its rows
// and restores the order (applyTicks in dashboard.ts).
import { createHash } from 'node:crypto';
import type { ChatView } from './dashboard.ts';

/** Row fields only the selected chat's panel or the search read; never on the board poll. */
export const BOARD_ROW_OMIT = ['breakdown', 'overview', 'activity', 'message_count', 'jsonl_path'] as const;
/** first_message labels an untitled row (90 chars shown); the full text is searched via /api/chat-text. */
export const FIRST_MESSAGE_MAX = 200;

export type BoardRow = Omit<ChatView, (typeof BOARD_ROW_OMIT)[number]>;
export type BoardTick = [key: string, lastActiveAt: number, lastTurnAt: number];

const rowKey = (c: { agent: string; session_id: string }) => `${c.agent}:${c.session_id}`;

/** A chat as the board needs it: no summary, activity or transcript path; a short first message. */
export function boardRow(v: ChatView): BoardRow {
  const { breakdown: _b, overview: _o, activity: _a, message_count: _m, jsonl_path: _j, ...row } = v;
  if (row.first_message && row.first_message.length > FIRST_MESSAGE_MAX) row.first_message = row.first_message.slice(0, FIRST_MESSAGE_MAX);
  return row;
}

export interface BoardBody {
  /** The full reply's JSON, without its leading generatedAt (sendBoardData adds it). */
  full: string;
  /** The "unchanged" reply: ticks only. */
  ticksOnly: string;
  /** hash(rest) */
  stableTag: string;
  /** "<stableTag>.<hash(ticks)>", quoted. */
  etag: string;
}

const hash = (s: string) => createHash('sha1').update(s).digest('base64url');

/**
 * The board reply for `payload`. Its chats become key-ordered rows without timestamps plus
 * `ticks` in the given order; a ship board's per-build generatedAt (read by nothing on the
 * page) is dropped so it does not churn the hash.
 */
export function buildBoardBody(payload: { chats: ChatView[]; ships?: unknown } & Record<string, unknown>): BoardBody {
  const ticks: BoardTick[] = payload.chats.map((c) => [rowKey(c), c.last_active_at, c.last_turn_at ?? 0]);
  const rows = payload.chats
    .map((c) => {
      const { last_active_at: _a, last_turn_at: _t, ...r } = boardRow(c);
      return r;
    })
    .sort((a, b) => (rowKey(a) < rowKey(b) ? -1 : rowKey(a) > rowKey(b) ? 1 : 0));
  const ships = Array.isArray(payload.ships)
    ? payload.ships.map((s) => {
        if (!s || typeof s !== 'object') return s;
        const { generatedAt: _g, ...rest } = s as Record<string, unknown>;
        return rest;
      })
    : payload.ships;
  const stable = JSON.stringify({ ...payload, chats: rows, ...(ships !== undefined ? { ships } : {}) });
  const ticksJson = JSON.stringify(ticks);
  const stableTag = hash(stable);
  return {
    full: `${stable.slice(0, -1)}${stable.length > 2 ? ',' : ''}"ticks":${ticksJson}}`,
    ticksOnly: `{"unchanged":true,"ticks":${ticksJson}}`,
    stableTag,
    etag: `"${stableTag}.${hash(ticksJson)}"`,
  };
}

/** What to answer an If-None-Match with: 304, the ticks-only reply, or the full body. */
export function boardReplyFor(inm: string | string[] | undefined, b: BoardBody): 'not-modified' | 'ticks' | 'full' {
  if (typeof inm !== 'string' || !inm) return 'full';
  const tags = inm.split(',').map((t) => t.trim());
  if (tags.includes(b.etag)) return 'not-modified';
  if (tags.some((t) => t.replace(/^W\//, '').replace(/^"|"$/g, '').split('.')[0] === b.stableTag)) return 'ticks';
  return 'full';
}

/**
 * One built reply per snapshot: repeat polls inside the same snapshot (two windows, a poll
 * right after a tick) reuse the serialized body and its hashes instead of rebuilding them.
 * Cleared by any request that may have written (server.ts), so a write's own refresh is fresh.
 */
export class BoardMemo<K extends object> {
  private key: K | null = null;
  private salt = '';
  private body: BoardBody | null = null;
  /** `salt`: cheap state outside the snapshot that must not wait for the next one (a focus request). */
  get(key: K, salt: string, build: () => BoardBody): BoardBody {
    if (this.body && this.key === key && this.salt === salt) return this.body;
    this.body = build();
    this.key = key;
    this.salt = salt;
    return this.body;
  }
  clear(): void {
    this.key = null;
    this.body = null;
  }
}

/**
 * The page's half (embedded in the dashboard script): put a reply's ticks back on its rows
 * and restore the board's order. Rows the ticks do not name keep their place at the end.
 */
export const BOARD_TICKS_JS = String.raw`
function applyTicks(chats,ticks){if(!Array.isArray(ticks)||!Array.isArray(chats))return chats||[];
  var by={},out=[];chats.forEach(function(c){by[c.agent+':'+c.session_id]=c;});
  ticks.forEach(function(t){var c=by[t[0]];if(!c)return;c.last_active_at=t[1];c.last_turn_at=t[2];out.push(c);delete by[t[0]];});
  chats.forEach(function(c){if(by[c.agent+':'+c.session_id])out.push(c);});
  return out;}
`;
