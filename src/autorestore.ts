import type { Layout } from './snapshot.ts';
import { isViewSession } from './tmux.ts';

// Automatic workspace restore. The snapshot (layout.json) only ever holds what was
// running: closing a session drops it from the next snapshot, and an empty tmux
// never overwrites it (writeLayout). So a saved session that is not running means
// the workspace went away without being closed one by one: a reboot, a quit, or a
// tmux server crash. Loom brings it back on its own; the Restore sessions menu item
// stays as the manual fallback.

export type AutoRestoreMode = 'startup' | 'running';

/** One automatic restore, shown once on the page as a toast. */
export interface AutoRestoreEvent {
  at: number;
  ok: boolean;
  restored: string[];
  detail: string;
}

/** A second automatic restore inside this window is held: something is killing the sessions again, so don't loop. */
export const AUTO_RESTORE_COOLDOWN_MS = 5 * 60_000;

export interface RestoreSignals {
  // The tmux server's start time in ms (#{start_time}). A server younger than
  // the snapshot means the workspace was lost (crash, reboot, killed server),
  // whatever has been started in it since.
  serverStartedAt?: number;
  // Session ids of the agent chats running anywhere; read only when needed.
  liveChats?: () => Set<string>;
}

/**
 * The saved sessions to bring back.
 * startup: every saved session that is not running (after a reboot or a quit, some or all are gone).
 * running: only when no workspace session is running at all, which is the tmux server dying. One
 *   session missing while others run is someone closing it; the next snapshot drops it.
 * Either way, when the tmux server started after the snapshot was taken, the whole saved workspace
 * was lost, so a session that is running again but lacks saved chats counts too: after the
 * 2026-12-14 reboot Loom's orchestrator had recreated loom-managed (where every chat lives) before
 * the first tick, and a by-name check read the workspace as present. Partial sessions are never
 * counted without that signal, since a chat missing from a live server is one somebody closed.
 */
export function sessionsToRestore(layout: Layout | null, running: Set<string>, mode: AutoRestoreMode, prefix: string, signals: RestoreSignals = {}): string[] {
  if (!layout) return [];
  // Loom's own terminal-view sessions share the prefix but are not workspace sessions.
  const mine = (n: string): boolean => n.startsWith(prefix) && !isViewSession(n);
  const saved = layout.sessions.filter((s) => mine(s.name));
  const lost = !!signals.serverStartedAt && signals.serverStartedAt > layout.taken_at;
  if (mode === 'running' && !lost && [...running].some(mine)) return [];
  let live: Set<string> | null = null;
  const short = (s: Layout['sessions'][number]): boolean => {
    if (!lost || !signals.liveChats) return false;
    live ??= signals.liveChats();
    return s.windows.some((w) => w.panes.some((p) => p.kind === 'claude' && !!p.session_id && !live!.has(p.session_id)));
  };
  return saved.filter((s) => !running.has(s.name) || short(s)).map((s) => s.name);
}

/** go: restore now. held: one ran inside the cooldown, so wait for a person (the menu item). */
export function autoRestoreGate(missing: string[], lastAt: number, now: number): 'none' | 'go' | 'held' {
  if (!missing.length) return 'none';
  return lastAt && now - lastAt < AUTO_RESTORE_COOLDOWN_MS ? 'held' : 'go';
}

/**
 * The 15 s snapshot tick, shared by Loom.app (app/main.ts) and the standalone
 * server: restore first ('startup' on the first tick, 'running' after), then
 * snapshot, so nothing Loom itself starts is written over the saved workspace
 * before the restore has looked at it.
 *
 * Until 2026-12-14 only the standalone server ran the restore; Loom.app's own
 * layout tick just wrote the snapshot, so the automatic restore never ran in
 * the app at all, and after that night's reboot nothing came back by itself.
 */
export function makeSnapshotTick(deps: { autoRestore: (mode: AutoRestoreMode) => void; write: () => Promise<unknown> }): () => Promise<void> {
  let first = true;
  return async () => {
    const mode: AutoRestoreMode = first ? 'startup' : 'running';
    first = false;
    try {
      deps.autoRestore(mode);
    } catch {
      /* autoRestore logs its own failures; the snapshot still runs */
    }
    try {
      await deps.write();
    } catch {
      /* tmux not running */
    }
  };
}
