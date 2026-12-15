import { tmux as runTmux } from './tmux.ts';
import { markRestored, readLayout, savedWindowsOf, type PaneSnap, type Layout } from './snapshot.ts';
import { LAYOUT_PATH } from './paths.ts';
import { attachedSessions, liveSessions } from './placements.ts';
import { orderSessionsByTabs, type SavedGhosttyWindow } from './ghostty.ts';
import { RESUME_FULL_ENV } from './goto.ts';
import { readPaneNames } from './panenames.ts';

function shq(s: string): string {
  return "'" + s.replace(/'/g, `'\\''`) + "'";
}

// What to type into a restored pane, and whether to auto-run it.
// Agent chats and nvim auto-launch; arbitrary "other" commands (dev servers,
// tunnels) are pre-typed but NOT run, so nothing fires unexpectedly.
function paneCommand(p: PaneSnap): { text: string; run: boolean } | null {
  if (p.kind === 'claude') {
    if (!p.session_id) return null; // agent pane but unknown chat -> leave a shell
    if (p.agent === 'codex') return { text: `codex resume ${shq(p.session_id)}`, run: true };
    return {
      text: `${RESUME_FULL_ENV} claude --resume ${shq(p.session_id)} --dangerously-skip-permissions`,
      run: true,
    };
  }
  if (p.kind === 'nvim') return { text: 'nvim', run: true };
  if (p.kind === 'other' && p.full_command) return { text: p.full_command, run: false };
  return null; // shell -> nothing to type (pane already opened in its cwd)
}

export function existingSessions(): Set<string> {
  try {
    return new Set(
      runTmux(['list-sessions', '-F', '#{session_name}'])
        .split('\n')
        .filter(Boolean),
    );
  } catch {
    return new Set(); // tmux server not running yet
  }
}

/** When the tmux server started, in ms, or 0 when there is no server. */
export function tmuxServerStartedAt(): number {
  try {
    return Number(runTmux(['display-message', '-p', '#{start_time}']).trim()) * 1000 || 0;
  } catch {
    return 0;
  }
}

/** The session ids of every agent chat running anywhere in tmux right now. */
export function liveChatIds(): Set<string> {
  try {
    return new Set([...liveSessions().values()].map((l) => l.session_id).filter(Boolean));
  } catch {
    return new Set(); // tmux or ps not answering: nothing reads as live
  }
}

export interface RestoreResult {
  restored: string[];
  // Sessions that were already running but missing saved chats, which restore
  // added back as new windows: "loom-managed (+17 chats)".
  filled: string[];
  skipped: string[];
  attach: string[];
  // The saved Ghostty windows to rebuild `attach` into (pass to
  // attachGhosttyTabs as `saved`). A legacy snapshot with only the flat tab list
  // comes back as one window; no tab record at all comes back empty.
  windows: SavedGhosttyWindow[];
  log: string[];
}

export function restore(
  opts: {
    dryRun?: boolean;
    layout?: Layout | null;
    existing?: Set<string>;
    attached?: Set<string>;
    prefix?: string;
    // pane_id -> @name of the panes already live, for the dry-run path. A real
    // restore reads tmux fresh before every name it sets instead.
    liveNames?: Map<string, string>;
    // Session ids of the agent chats already running anywhere. Defaults to a
    // live read; a chat in here is never resumed a second time.
    liveChats?: Set<string>;
  } = {},
): RestoreResult {
  const layout = opts.layout ?? readLayout();
  if (!layout) {
    throw new Error(`no layout snapshot found at ${LAYOUT_PATH}`);
  }
  const dry = !!opts.dryRun;
  const existing = opts.existing ?? existingSessions();
  const attached = opts.attached ?? attachedSessions();
  // Belt-and-suspenders: snapshots are already prefix-filtered, but an entry
  // point can pass a prefix so a stale/unfiltered layout still only restores the
  // workspace set. Omitted -> restore every session in the layout.
  const sessions = opts.prefix ? layout.sessions.filter((s) => s.name.startsWith(opts.prefix!)) : layout.sessions;
  const restored: string[] = [];
  const filled: string[] = [];
  const skipped: string[] = [];
  let live: Set<string> | null = opts.liveChats ?? null;
  const isLive = (sid: string): boolean => (live ??= liveChatIds()).has(sid);
  // A saved agent pane whose chat is not running anywhere: the panes worth
  // bringing back into a session that survived (or was recreated) without them.
  const missingChat = (p: PaneSnap): boolean => p.kind === 'claude' && !!p.session_id && !isLive(p.session_id);
  const log: string[] = [];

  const tmux = (args: string[]): string => {
    if (dry) {
      log.push('tmux ' + args.map((a) => (/\s/.test(a) ? shq(a) : a)).join(' '));
      return '';
    }
    return runTmux(args).trim();
  };

  // Loom's namer may be ticking while a CLI restore runs, and can hand a
  // snapshot name to some other pane before restore gets to it. The snapshot
  // wins: strip the name from whichever other pane holds it, and the next tick
  // gives that pane a fresh one — never two panes answering to one name.
  const dryNames = new Map(opts.liveNames ?? []);
  const holders = (): Map<string, string> =>
    dry ? dryNames : new Map(readPaneNames().filter((r) => r.name).map((r) => [r.pane_id, r.name]));
  const giveName = (paneId: string, name: string): void => {
    for (const [id, held] of holders()) {
      if (held !== name || id === paneId) continue;
      tmux(['set-option', '-pu', '-t', id, '@name']);
      dryNames.delete(id);
    }
    tmux(['set-option', '-p', '-t', paneId, '@name', name]);
    if (dry) dryNames.set(paneId, name);
  };

  const launchPane = (paneId: string, p: PaneSnap): void => {
    // Give the pane back its name before anything else, so a name Will has
    // been using still points at the same work after the crash — and so the
    // namer tick sees a named pane rather than handing it a fresh one.
    if (p.name) giveName(paneId, p.name);
    // A chat already running somewhere else (moved, or resumed by hand) stays
    // where it is; this pane is left a shell rather than a second copy.
    if (p.kind === 'claude' && p.session_id && isLive(p.session_id)) return;
    const c = paneCommand(p);
    if (!c) return;
    tmux(['send-keys', '-t', paneId, '-l', c.text]);
    if (c.run) tmux(['send-keys', '-t', paneId, 'Enter']);
  };

  // Add the saved windows' missing chats to a live session; returns how many.
  // Detached (-d) so an attached client's current window does not jump, and
  // targeted by pane id so nothing depends on which window is current.
  let dryPane = 0;
  const fillSession = (session: string, windows: Layout['sessions'][number]['windows']): number => {
    let added = 0;
    for (const w of windows) {
      const panes = w.panes.filter(missingChat);
      if (!panes.length) continue;
      const newPane = (args: string[]): string => (dry ? (tmux(args), `%fill${dryPane++}`) : tmux(args));
      const ids = [newPane(['new-window', '-d', '-t', `=${session}:`, '-c', panes[0].cwd || process.env.HOME || '.', '-P', '-F', '#{pane_id}'])];
      for (let i = 1; i < panes.length; i++) {
        ids.push(newPane(['split-window', '-d', '-t', ids[0], '-c', panes[i].cwd, '-P', '-F', '#{pane_id}']));
        tmux(['select-layout', '-t', ids[0], 'tiled']);
      }
      // The saved geometry only fits when the whole window comes back.
      if (w.window_layout && panes.length === w.panes.length) tmux(['select-layout', '-t', ids[0], w.window_layout]);
      for (let i = 0; i < panes.length; i++) launchPane(ids[i], panes[i]);
      added += panes.length;
    }
    return added;
  };

  for (const s of sessions) {
    if (existing.has(s.name)) {
      // A session can exist and still have lost nearly everything: after a
      // reboot Loom starts its orchestrator in a fresh loom-managed before
      // restore runs, and loom-managed is where the chats live (one window per
      // chat). On 2026-12-14 that skip dropped all 17 saved chats. So add back
      // each saved chat that is not running anywhere, in a new window per saved
      // window. Plain shells, editors and dev servers are not re-added: the
      // session is there, and they may simply have been closed.
      const added = fillSession(s.name, s.windows);
      if (added) filled.push(`${s.name} (+${added} chat${added === 1 ? '' : 's'})`);
      else skipped.push(s.name);
      continue;
    }
    restored.push(s.name);
    for (let wi = 0; wi < s.windows.length; wi++) {
      const w = s.windows[wi];
      const cwd0 = w.panes[0]?.cwd || process.env.HOME || '.';
      if (wi === 0) {
        tmux(['new-session', '-d', '-s', s.name, '-c', cwd0, '-x', '250', '-y', '60']);
      } else {
        tmux(['new-window', '-t', s.name, '-c', cwd0]);
      }
      // Build the remaining panes, redistributing space after each so splits fit.
      for (let i = 1; i < w.panes.length; i++) {
        tmux(['split-window', '-t', s.name, '-c', w.panes[i].cwd]);
        tmux(['select-layout', '-t', s.name, 'tiled']);
      }
      // Apply the exact captured geometry.
      if (w.window_layout) tmux(['select-layout', '-t', s.name, w.window_layout]);
      // Resolve the new pane ids in order and launch each pane's program.
      const paneIds = dry
        ? w.panes.map((_, i) => `%win${wi}p${i}`)
        : tmux(['list-panes', '-t', s.name, '-F', '#{pane_id}']).split('\n').filter(Boolean);
      for (let i = 0; i < w.panes.length && i < paneIds.length; i++) launchPane(paneIds[i], w.panes[i]);
    }
  }
  if (!dry && (restored.length || filled.length)) markRestored(Date.now());
  // A session needs a tab when nothing is attached to it — that covers the ones
  // just recreated and, just as importantly, ones that survived detached (their
  // tab died, not the session). Replay them in the order their tabs sat in.
  const needsTab = sessions.map((s) => s.name).filter((n) => restored.includes(n) || !attached.has(n));
  const windows = savedWindowsOf(layout);
  const titles = windows.flatMap((w) => w.tabs);
  return { restored, filled, skipped, attach: orderSessionsByTabs(needsTab, titles), windows, log };
}
