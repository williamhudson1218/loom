import type Database from 'better-sqlite3';
import type { Agent } from './types.ts';

// Sidebar chat groups: user-named sections a chat can be moved into. A group is a
// row in `chat_groups` (name unique, case-insensitively; id order is creation
// order, which is also the order the sidebar shows them); a chat belongs to at
// most one through `chat_group_members`, keyed by agent + session id like tags.
// Collapsed state is a per-viewer UI preference and lives with the other sidebar
// collapse state in the page (keyed by group id, so a rename keeps it).

export interface GroupInfo {
  id: number;
  name: string;
  count: number;
  /** tmux session name pattern (literal text and `*`) whose chats file themselves here; '' = none. */
  session_pattern: string;
}

export type GroupResult<T = object> = ({ ok: true } & T) | { ok: false; detail: string; code: 400 | 404 | 409 };

const bad = (detail: string, code: 400 | 404 | 409 = 400) => ({ ok: false as const, detail, code });

export function cleanGroupName(v: unknown): string {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 40) : '';
}

export function listGroups(db: Database.Database): GroupInfo[] {
  return db
    .prepare(`SELECT g.id, g.name, (SELECT COUNT(*) FROM chat_group_members m WHERE m.group_id = g.id) AS count, g.session_pattern FROM chat_groups g ORDER BY g.position, g.id`)
    .all() as GroupInfo[];
}

export function cleanSessionPattern(v: unknown): string {
  return typeof v === 'string' ? v.trim().slice(0, 80) : '';
}

/** Literal text plus `*`, matched case-insensitively against the whole tmux session name. '' never matches. */
export function sessionPatternMatches(pattern: string, session: string): boolean {
  if (!pattern) return false;
  const re = pattern
    .split('*')
    .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${re}$`, 'is').test(session);
}

/**
 * Which group should this live chat be filed into? The first in display order (callers pass
 * groups in that order) whose pattern matches its tmux session; null when the chat already has a
 * group (`member`) or was considered before (`filed`), which is what keeps a chat the user moved.
 */
export function autoFileTarget(groups: { id: number; session_pattern: string }[], session: string, state: { member: boolean; filed: boolean }): number | null {
  if (state.member || state.filed) return null;
  return groups.find((g) => sessionPatternMatches(g.session_pattern, session))?.id ?? null;
}

export function setGroupPattern(db: Database.Database, id: unknown, patternIn: unknown): GroupResult<{ group: { id: number; session_pattern: string } }> {
  const gid = Number(id);
  if (!db.prepare(`SELECT 1 FROM chat_groups WHERE id = ?`).get(gid)) return bad('unknown group', 404);
  const session_pattern = cleanSessionPattern(patternIn);
  db.prepare(`UPDATE chat_groups SET session_pattern = ? WHERE id = ?`).run(session_pattern, gid);
  return { ok: true, group: { id: gid, session_pattern } };
}

/**
 * File each live chat whose tmux session matches a group's pattern into that group, once. A chat
 * is considered the first time it matches any pattern: it is filed if it has no group, and
 * marked either way, so dragging it out or elsewhere later is never undone. One transaction; a
 * single read of the groups and nothing else when no group has a pattern. Returns what it filed.
 */
export function autoFileLiveChats(
  db: Database.Database,
  live: { agent: string; session_id: string; tmux_session: string }[],
): { agent: string; session_id: string; group: { id: number; name: string } }[] {
  if (!live.length) return [];
  const groups = db.prepare(`SELECT id, name, session_pattern FROM chat_groups WHERE session_pattern <> '' ORDER BY position, id`).all() as { id: number; name: string; session_pattern: string }[];
  if (!groups.length) return [];
  const isMember = db.prepare(`SELECT 1 FROM chat_group_members WHERE agent = ? AND session_id = ?`);
  const isFiled = db.prepare(`SELECT 1 FROM chat_group_autofiled WHERE agent = ? AND session_id = ?`);
  const mark = db.prepare(`INSERT OR IGNORE INTO chat_group_autofiled (agent, session_id) VALUES (?, ?)`);
  const put = db.prepare(`INSERT INTO chat_group_members (agent, session_id, group_id) VALUES (?, ?, ?) ON CONFLICT(agent, session_id) DO NOTHING`);
  const out: { agent: string; session_id: string; group: { id: number; name: string } }[] = [];
  db.transaction(() => {
    for (const l of live) {
      if (!l.session_id || !l.tmux_session) continue;
      if (!groups.some((g) => sessionPatternMatches(g.session_pattern, l.tmux_session))) continue;
      const filed = !!isFiled.get(l.agent, l.session_id);
      if (filed) continue; // the every-pass case: reads only, no write
      const to = autoFileTarget(groups, l.tmux_session, { member: !!isMember.get(l.agent, l.session_id), filed });
      // Not filed now because it already has a group: still mark it, so removing it later sticks.
      mark.run(l.agent, l.session_id);
      if (to === null) continue;
      put.run(l.agent, l.session_id, to);
      out.push({ agent: l.agent, session_id: l.session_id, group: { id: to, name: groups.find((g) => g.id === to)!.name } });
    }
  })();
  return out;
}

export function createGroup(db: Database.Database, nameIn: unknown, now = Date.now()): GroupResult<{ group: { id: number; name: string } }> {
  const name = cleanGroupName(nameIn);
  if (!name) return bad('a group needs a name');
  if (db.prepare(`SELECT 1 FROM chat_groups WHERE name = ?`).get(name)) return bad('a group with that name exists', 409);
  const id = Number(db.prepare(`INSERT INTO chat_groups (name, created_at, position) VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM chat_groups))`).run(name, now).lastInsertRowid);
  return { ok: true, group: { id, name } };
}

export function renameGroup(db: Database.Database, id: unknown, nameIn: unknown): GroupResult<{ group: { id: number; name: string } }> {
  const gid = Number(id);
  if (!db.prepare(`SELECT 1 FROM chat_groups WHERE id = ?`).get(gid)) return bad('unknown group', 404);
  const name = cleanGroupName(nameIn);
  if (!name) return bad('a group needs a name');
  const clash = db.prepare(`SELECT id FROM chat_groups WHERE name = ?`).get(name) as { id: number } | undefined;
  if (clash && clash.id !== gid) return bad('a group with that name exists', 409);
  db.prepare(`UPDATE chat_groups SET name = ? WHERE id = ?`).run(name, gid);
  return { ok: true, group: { id: gid, name } };
}

/** Deleting a group returns its chats to the ungrouped list. */
export function deleteGroup(db: Database.Database, id: unknown): GroupResult {
  const gid = Number(id);
  if (!db.prepare(`SELECT 1 FROM chat_groups WHERE id = ?`).get(gid)) return bad('unknown group', 404);
  db.transaction(() => {
    db.prepare(`DELETE FROM chat_group_members WHERE group_id = ?`).run(gid);
    db.prepare(`DELETE FROM chat_groups WHERE id = ?`).run(gid);
  })();
  return { ok: true };
}

/** Rewrite the display order: ids must be exactly the existing groups, each once. One transaction. */
export function reorderGroups(db: Database.Database, ids: unknown): GroupResult {
  if (!Array.isArray(ids) || !ids.every((v) => Number.isInteger(v))) return bad('ids must be a list of group ids');
  const want = ids as number[];
  const have = (db.prepare(`SELECT id FROM chat_groups`).all() as { id: number }[]).map((r) => r.id);
  if (new Set(want).size !== want.length) return bad('duplicate group id');
  if (want.length !== have.length || !want.every((i) => have.includes(i))) return bad('ids must list every group exactly once');
  const set = db.prepare(`UPDATE chat_groups SET position = ? WHERE id = ?`);
  db.transaction(() => want.forEach((id, i) => set.run(i + 1, id)))();
  return { ok: true };
}

/**
 * Move a chat into a group, or out of every group with groupId null. A chat started a moment ago
 * is live but not indexed yet: `allowUnindexed` files it anyway (membership is keyed by id alone,
 * and the sidebar shows it in the group once it appears). The phone's launch-time pending
 * group (applyPendingGroups) leaves it off, so it retries until the index catches up.
 */
export function setChatGroup(db: Database.Database, agent: Agent, sessionId: string, groupId: unknown, opts: { allowUnindexed?: boolean } = {}): GroupResult<{ group: { id: number; name: string } | null; from: number | null }> {
  const was = db.prepare(`SELECT group_id FROM chat_group_members WHERE agent = ? AND session_id = ?`).get(agent, sessionId) as { group_id: number } | undefined;
  const from = was ? was.group_id : null;
  if (groupId === null || groupId === undefined) {
    db.prepare(`DELETE FROM chat_group_members WHERE agent = ? AND session_id = ?`).run(agent, sessionId);
    return { ok: true, group: null, from };
  }
  const g = db.prepare(`SELECT id, name FROM chat_groups WHERE id = ?`).get(Number(groupId)) as { id: number; name: string } | undefined;
  if (!g) return bad('unknown group', 404);
  if (!sessionId) return bad('unknown session', 404);
  if (!opts.allowUnindexed && !db.prepare(`SELECT 1 FROM chats WHERE agent = ? AND session_id = ?`).get(agent, sessionId)) return bad('unknown session', 404);
  db.prepare(
    `INSERT INTO chat_group_members (agent, session_id, group_id) VALUES (?, ?, ?)
     ON CONFLICT(agent, session_id) DO UPDATE SET group_id = excluded.group_id`,
  ).run(agent, sessionId, g.id);
  return { ok: true, group: g, from };
}

/**
 * One loom.log line per membership change, naming the route that made it. Nothing else records a
 * move, so a chat found out of its group could not be traced to the request that took it out.
 */
export function chatGroupMoveLine(source: string, agent: string, sessionId: string, r: GroupResult<{ group: { id: number } | null; from: number | null }>): string | null {
  if (!r.ok) return `groups: ${source} ${agent}:${sessionId} refused (${r.detail})`;
  const to = r.group ? r.group.id : null;
  if (to === r.from) return null;
  return `groups: ${source} ${agent}:${sessionId} ${r.from ?? 'none'} -> ${to ?? 'none'}`;
}

export function logChatGroupMove(source: string, agent: string, sessionId: string, r: GroupResult<{ group: { id: number } | null; from: number | null }>, log: (m: string) => void = (m) => console.log('[loom] ' + m)): void {
  const line = chatGroupMoveLine(source, agent, sessionId, r);
  if (line) log(line);
}

/** `<agent>:<session>` -> its group, for every grouped chat. */
export function chatGroupMap(db: Database.Database): Map<string, { id: number; name: string }> {
  const out = new Map<string, { id: number; name: string }>();
  const rows = db
    .prepare(`SELECT m.agent, m.session_id, g.id, g.name FROM chat_group_members m JOIN chat_groups g ON g.id = m.group_id`)
    .all() as { agent: string; session_id: string; id: number; name: string }[];
  for (const r of rows) out.set(`${r.agent}:${r.session_id}`, { id: r.id, name: r.name });
  return out;
}
