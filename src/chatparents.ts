import type Database from 'better-sqlite3';
import type { Agent } from './types.ts';
import type { Placement } from './placements.ts';

// Parent/child chats. A chat started by another chat's `loom route new` is launched with
// LOOM_PARENT=<agent>:<session id> in its environment; the placement hook copies that onto the
// chat's placements.jsonl line and recordParents() files the FIRST parent seen for each chat in
// chat_parents. The sidebar nests children under their parent (src/chattree.ts).

export interface ParentRef {
  agent: Agent;
  session_id: string;
}

// The value is typed into a shell command (launchInPane), so it is checked strictly: a known
// agent, a colon, and a session id of uuid-safe characters. Anything else is refused.
const PARENT_RE = /^(claude|codex):([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/;

/** '<agent>:<sid>' -> a ParentRef, or null when it is not a safe, well-formed value. */
export function parseParent(v: unknown): ParentRef | null {
  if (typeof v !== 'string') return null;
  const m = PARENT_RE.exec(v);
  return m ? { agent: m[1] as Agent, session_id: m[2] } : null;
}

/** The env value for a validated parent, or '' (never throws, never returns anything unsafe). */
export function parentEnv(v: unknown): string {
  const p = parseParent(v);
  return p ? `${p.agent}:${p.session_id}` : '';
}

const keyOf = (agent: string, sid: string): string => `${agent}:${sid}`;

/** Every recorded parent edge, child key -> parent key. */
export function chatParentMap(db: Database.Database): Map<string, string> {
  const m = new Map<string, string>();
  for (const r of db.prepare(`SELECT agent, session_id, parent_agent, parent_session_id FROM chat_parents`).all() as { agent: string; session_id: string; parent_agent: string; parent_session_id: string }[]) {
    m.set(keyOf(r.agent, r.session_id), keyOf(r.parent_agent, r.parent_session_id));
  }
  return m;
}

/**
 * Record child -> parent unless the child already has a parent (first wins, never overwritten),
 * the edge is a self-parent, or it would close a cycle. Returns whether a row was written.
 */
export function recordParent(db: Database.Database, child: ParentRef, parent: ParentRef, now = Date.now()): boolean {
  const ck = keyOf(child.agent, child.session_id);
  const pk = keyOf(parent.agent, parent.session_id);
  if (ck === pk) return false;
  if (db.prepare(`SELECT 1 FROM chat_parents WHERE agent = ? AND session_id = ?`).get(child.agent, child.session_id)) return false;
  // Walk up from the proposed parent: reaching the child means the edge would make a loop.
  const up = db.prepare(`SELECT parent_agent, parent_session_id FROM chat_parents WHERE agent = ? AND session_id = ?`);
  const seen = new Set<string>();
  let cur: ParentRef | null = parent;
  while (cur) {
    const k = keyOf(cur.agent, cur.session_id);
    if (k === ck) return false;
    if (seen.has(k)) break;
    seen.add(k);
    const r = up.get(cur.agent, cur.session_id) as { parent_agent: Agent; parent_session_id: string } | undefined;
    cur = r ? { agent: r.parent_agent, session_id: r.parent_session_id } : null;
  }
  db.prepare(`INSERT INTO chat_parents (agent, session_id, parent_agent, parent_session_id, created_at) VALUES (?, ?, ?, ?, ?)`).run(child.agent, child.session_id, parent.agent, parent.session_id, now);
  return true;
}

// Placements already filed, so the snapshot tick does not re-query rows it has seen.
const filed = new Set<string>();

/** File the parent of every placement that carries one. Cheap: only parented rows are looked at. */
export function recordParents(db: Database.Database, placements: ReadonlyMap<string, Placement>, now = Date.now()): number {
  let n = 0;
  for (const p of placements.values()) {
    if (!p.parent || !p.agent) continue;
    const parent = parseParent(p.parent);
    if (!parent) continue;
    const k = keyOf(p.agent, p.session_id) + '<' + p.parent;
    if (filed.has(k)) continue;
    filed.add(k);
    if (recordParent(db, { agent: p.agent, session_id: p.session_id }, parent, now)) n++;
  }
  return n;
}

/** Tests only: forget what recordParents has filed. */
export function resetFiledParents(): void {
  filed.clear();
}
