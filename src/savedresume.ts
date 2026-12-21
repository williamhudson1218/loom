import type Database from 'better-sqlite3';

/**
 * A saved chat that is running in a pane again was resumed (Resume, Branch, or `claude --resume`
 * typed by hand), so it belongs back on the board. Clears saved and saved_at for chats that are live
 * now and were not live in the previous snapshot. Needing the transition keeps /save safe: it flags the
 * chat while its pane is still open, and that pane is live in the snapshots until it closes.
 * Returns the keys it cleared. A saved chat that is not running is never touched.
 */
export function unsaveResumed(
  db: Database.Database,
  live: { agent: string; session_id: string }[],
  prevLive: ReadonlySet<string>,
  keyOf: (agent: string, sid: string) => string,
): { agent: string; session_id: string }[] {
  const fresh = live.filter((l) => l.session_id && !prevLive.has(keyOf(l.agent, l.session_id)));
  if (!fresh.length) return [];
  const isSaved = db.prepare(`SELECT 1 FROM chats WHERE agent = ? AND session_id = ? AND saved = 1`);
  const clear = db.prepare(`UPDATE chats SET saved = 0, saved_at = 0 WHERE agent = ? AND session_id = ?`);
  const out: { agent: string; session_id: string }[] = [];
  db.transaction(() => {
    for (const l of fresh) {
      if (!isSaved.get(l.agent, l.session_id)) continue;
      clear.run(l.agent, l.session_id);
      out.push({ agent: l.agent, session_id: l.session_id });
    }
  })();
  return out;
}
