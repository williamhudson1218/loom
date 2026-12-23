import fs from 'node:fs';
import path from 'node:path';
import { LAYOUT_PATH, SESSION_PREFIX } from './paths.ts';
import { agentPaneIds, agentPaneIdsFrom, listTmuxPanes, listTmuxPanesAsync, liveSessions, liveSessionsFrom, psTable, psTableAsync, readPlacements, tmuxServerPid, tmuxServerStart, type TmuxPane } from './placements.ts';
import { readGhosttyWindows, savedWindowsFrom, tabMatchesSession, type SavedGhosttyWindow } from './ghostty.ts';
import { paneNameMap, readPaneNamesAsync } from './panenames.ts';
import { CHAT_TERM_SESSION, tmux, tmuxAsync } from './tmux.ts';
import type { Agent } from './types.ts';

const SEP = '~|LOOM|~';

export type PaneKind = 'claude' | 'nvim' | 'shell' | 'other';

export interface PaneSnap {
  pane_index: string;
  cwd: string;
  command: string; // foreground command (basename, from tmux)
  full_command: string; // best-effort full command line for non-agent/non-nvim
  title: string;
  kind: PaneKind;
  session_id?: string; // for agent panes
  agent?: Agent; // omitted by legacy snapshots, which means Claude
  name?: string; // the pane's @name; absent in legacy snapshots and on unnamed panes
}

export interface WindowSnap {
  window_index: string;
  window_layout: string; // tmux geometry string, replayed via select-layout
  panes: PaneSnap[];
}

export interface SessionSnap {
  name: string;
  windows: WindowSnap[];
}

export interface Layout {
  taken_at: number;
  sessions: SessionSnap[];
  // Ghostty tab titles in on-screen order. `sessions` is sorted by name (stable
  // for diffing), which is NOT the order the tabs sit in, so restore replays the
  // workspace in the wrong order without this. An attached tab's title is its
  // session name (set-titles-string '#S'), so the titles double as the ordering.
  // Kept flat alongside ghostty_windows for older readers.
  ghostty_tabs?: string[];
  // The same tabs grouped by Ghostty window (front-to-back as read), with each
  // window's screen position, so restore can rebuild multiple windows instead of
  // flattening them into one. Absent in legacy snapshots, which restore treats
  // as a single window of ghostty_tabs.
  ghostty_windows?: SavedGhosttyWindow[];
  // When the tab bar was last read — including a read carryTabMap declined,
  // so an uninformative tab bar is not re-read every tick.
  ghostty_tabs_at?: number;
  // When the snapshotter first declined to overwrite this layout with a
  // post-gap capture holding far fewer chats (holdAfterGap). Unset otherwise.
  held_since?: number;
}

export interface CaptureLayoutInput {
  now: number;
  panes: TmuxPane[];
  agentPanes: Map<string, Agent>;
  live: Map<string, { agent: Agent; session_id: string; pane_id: string }>;
  layouts?: Map<string, string>;
  foreground?: Map<string, string>;
  names?: Map<string, string>; // pane_id -> @name
}

// session:window -> window_layout (exact pane geometry)
const LIST_WINDOWS = ['list-windows', '-a', '-F', `#{session_name}${SEP}#{window_index}${SEP}#{window_layout}`];
function windowLayouts(): Map<string, string> {
  let out: string;
  try {
    out = tmux(LIST_WINDOWS);
  } catch {
    return new Map();
  }
  return parseWindowLayouts(out);
}

function parseWindowLayouts(out: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    const p = line.split(SEP);
    m.set(`${p[0]}:${p[1]}`, p.slice(2).join(SEP));
  }
  return m;
}

// pane_pid -> full command line of the program running in it (deepest non-shell
// descendant), so dev-server / editor panes can be reconstructed best-effort.
// The ps table is the shared one (placements.ts), not a second whole-machine ps.
function foregroundCommands(panes: TmuxPane[]): Map<string, string> {
  let out: string;
  try {
    out = psTable();
  } catch {
    return new Map();
  }
  return foregroundCommandsFrom(out, panes);
}

function foregroundCommandsFrom(out: string, panes: TmuxPane[]): Map<string, string> {
  const m = new Map<string, string>();
  const children = new Map<number, number[]>();
  const cmd = new Map<number, string>();
  for (const line of out.split('\n')) {
    const mt = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (!mt) continue;
    const pid = +mt[1], ppid = +mt[2];
    (children.get(ppid) ?? children.set(ppid, []).get(ppid)!).push(pid);
    cmd.set(pid, mt[3]);
  }
  const isShell = (c: string) => /(^|\/)(zsh|bash|fish|sh)( |$)/.test(c);
  for (const pane of panes) {
    const root = Number(pane.pane_pid);
    if (!root) continue;
    // find the first non-shell descendant (the actual program)
    const stack = [root];
    let found = '';
    while (stack.length) {
      const pid = stack.shift()!;
      const c = cmd.get(pid) ?? '';
      if (pid !== root && c && !isShell(c)) { found = c; break; }
      for (const ch of children.get(pid) ?? []) stack.push(ch);
    }
    if (found) m.set(pane.pane_id, found);
  }
  return m;
}

function kindOf(pane: TmuxPane, isAgent: boolean): PaneKind {
  if (isAgent) return 'claude';
  if (/(^|\/)(nvim|vim)( |$)|^n?vim$/.test(pane.command)) return 'nvim';
  if (/^(zsh|bash|fish|sh)$/.test(pane.command)) return 'shell';
  return 'other';
}

export function captureLayoutFrom(input: CaptureLayoutInput): Layout {
  const layouts = input.layouts ?? new Map<string, string>();
  const fg = input.foreground ?? new Map<string, string>();
  const names = input.names ?? new Map<string, string>();
  const paneToLive = new Map<string, { agent: Agent; session_id: string }>();
  for (const info of input.live.values()) {
    if (input.agentPanes.get(info.pane_id) === info.agent) paneToLive.set(info.pane_id, info);
  }

  const sessions = new Map<string, Map<string, WindowSnap>>();
  for (const p of input.panes) {
    const agent = input.agentPanes.get(p.pane_id);
    const live = paneToLive.get(p.pane_id);
    const snap: PaneSnap = {
      pane_index: p.pane_index,
      cwd: p.cwd,
      command: p.command,
      full_command: fg.get(p.pane_id) ?? '',
      title: p.title,
      kind: kindOf(p, !!agent),
      session_id: agent && live && agent === live.agent ? live.session_id : undefined,
      agent,
    };
    const name = names.get(p.pane_id);
    if (name) snap.name = name;
    const winMap = sessions.get(p.tmux_session) ?? sessions.set(p.tmux_session, new Map()).get(p.tmux_session)!;
    const win = winMap.get(p.window_index) ?? winMap.set(p.window_index, {
      window_index: p.window_index,
      window_layout: layouts.get(`${p.tmux_session}:${p.window_index}`) ?? '',
      panes: [],
    }).get(p.window_index)!;
    win.panes.push(snap);
  }

  const out: SessionSnap[] = [];
  for (const [name, winMap] of sessions) {
    const windows = [...winMap.values()].sort((a, b) => Number(a.window_index) - Number(b.window_index));
    for (const w of windows) w.panes.sort((a, b) => Number(a.pane_index) - Number(b.pane_index));
    out.push({ name, windows });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return { taken_at: input.now, sessions: out };
}

export function captureLayout(now: number, prefix: string = SESSION_PREFIX): Layout {
  // Only snapshot the workspace sessions (prefix-matched); scratch sessions are
  // left out so the crash-recovery layout is the curated set restore rebuilds.
  const panes = listTmuxPanes().filter((p) => p.tmux_session.startsWith(prefix) && p.tmux_session !== CHAT_TERM_SESSION);
  return captureLayoutFrom({
    now,
    panes,
    agentPanes: agentPaneIds(panes),
    live: liveSessions({ titleToSession: undefined }),
    layouts: windowLayouts(),
    foreground: foregroundCommands(panes),
    names: paneNameMap(),
  });
}

/** captureLayout with every tmux and ps call off the main thread (the 15 s snapshot tick). */
export async function captureLayoutAsync(now: number, prefix: string = SESSION_PREFIX): Promise<Layout> {
  const all = await listTmuxPanesAsync();
  const panes = all.filter((p) => p.tmux_session.startsWith(prefix) && p.tmux_session !== CHAT_TERM_SESSION);
  let ps = '';
  try {
    ps = await psTableAsync();
  } catch {
    /* no ps: no agents, no foreground commands */
  }
  let windows = '';
  try {
    windows = await tmuxAsync(LIST_WINDOWS);
  } catch {
    /* tmux down */
  }
  const names = paneNameMap(await readPaneNamesAsync());
  return captureLayoutFrom({
    now,
    panes,
    agentPanes: agentPaneIdsFrom(ps, panes),
    live: liveSessionsFrom(all, agentPaneIdsFrom(ps, all), readPlacements(), undefined, tmuxServerStart(), tmuxServerPid()),
    layouts: parseWindowLayouts(windows),
    foreground: foregroundCommandsFrom(ps, panes),
    names,
  });
}

// Reading Ghostty's tab bar means an accessibility round-trip, which is far too
// slow to do on every 15s snapshot. Tab order changes rarely, so refresh it on
// its own slow cadence and carry the last reading forward in between.
export const GHOSTTY_TABS_TTL_MS = 120_000;

export interface WriteLayoutOpts {
  path?: string;
  prefix?: string;
  readWindows?: () => SavedGhosttyWindow[];
  lastRestoreAt?: number; // tests; defaults to the mark restore leaves beside the layout
}

// The snapshotter writes every 15s, so a saved layout this much older than now
// means it stopped — Loom was quit, or tmux died and writeLayout refused the
// empty server. The next write would overwrite the last pre-crash layout with
// whatever restore just rebuilt, along with the remembered tab order 120s later,
// which leaves nothing to compare a bad restore against or retry it from. That
// happened on 2026-10-02.
export const SNAPSHOT_GAP_MS = 5 * 60_000;
export const LAYOUT_ARCHIVE_KEEP = 20;

// Copy `prev` into layouts/ beside `file` when it predates a gap; returns the
// archive path, or null when there was no gap. Keeps the newest
// LAYOUT_ARCHIVE_KEEP. Restore from one with `cp` over layout.json.
export function archiveStaleLayout(prev: Layout | null, now: number, file: string): string | null {
  if (!prev || now - prev.taken_at < SNAPSHOT_GAP_MS) return null;
  const dir = path.join(path.dirname(file), 'layouts');
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `layout-${prev.taken_at}.json`);
  if (!fs.existsSync(out)) fs.writeFileSync(out, JSON.stringify(prev, null, 2), 'utf-8');
  const old = fs.readdirSync(dir).filter((f) => /^layout-\d+\.json$/.test(f)).sort();
  for (const f of old.slice(0, Math.max(0, old.length - LAYOUT_ARCHIVE_KEEP))) fs.rmSync(path.join(dir, f));
  return out;
}

/** How many agent chats a layout holds (agent panes with a known chat). */
export function chatCount(layout: Layout | null): number {
  if (!layout) return 0;
  let n = 0;
  for (const s of layout.sessions) for (const w of s.windows) for (const p of w.panes) if (p.kind === 'claude' && p.session_id) n++;
  return n;
}

// Restore leaves a mark beside layout.json, so the snapshotter can tell "the
// workspace came back short and nobody has restored yet" from "a restore ran
// and this is what it rebuilt".
const restoreMarkPath = (file: string): string => path.join(path.dirname(file), 'last-restore.json');

export function markRestored(now: number, file: string = LAYOUT_PATH): void {
  try {
    fs.writeFileSync(restoreMarkPath(file), JSON.stringify({ at: now }), 'utf-8');
  } catch {
    /* no mark: the hold falls back to its time limit */
  }
}

export function lastRestoreAt(file: string = LAYOUT_PATH): number {
  try {
    return Number(JSON.parse(fs.readFileSync(restoreMarkPath(file), 'utf-8')).at) || 0;
  } catch {
    return 0;
  }
}

// How long the snapshotter keeps declining a short post-gap capture before it
// accepts it as the new workspace. The archive in layouts/ still holds the old one.
export const LAYOUT_HOLD_MS = 2 * 60 * 60_000;

/**
 * Whether to keep `prev` instead of writing `next` over it. The rule: after a
 * gap (the snapshotter stopped for SNAPSHOT_GAP_MS: a crash, a reboot, a quit),
 * a capture holding fewer than half of the previous snapshot's chats, when the
 * previous one held at least 3, is a workspace that has not come back yet, not
 * one Will trimmed. Keep the old layout so `restore` still has the chats to
 * bring back, until a restore runs (then the capture is what it rebuilt) or
 * LAYOUT_HOLD_MS passes (then the smaller workspace is real).
 *
 * On 2026-12-14 the first capture after a reboot held only the orchestrator's
 * fresh loom-managed, and it replaced a 12-session, 17-chat layout; restore,
 * which reads only layout.json, then had nothing to do.
 */
export function holdAfterGap(prev: Layout | null, next: Layout, now: number, restoredAt: number): boolean {
  if (!prev || now - prev.taken_at < SNAPSHOT_GAP_MS) return false;
  if (restoredAt > prev.taken_at) return false;
  if (prev.held_since && now - prev.held_since >= LAYOUT_HOLD_MS) return false;
  const before = chatCount(prev);
  return before >= 3 && chatCount(next) * 2 < before;
}

/** The newest archived layout (layouts/layout-<taken_at>.json beside `file`), or null. */
export function latestArchive(file: string = LAYOUT_PATH): string | null {
  const dir = path.join(path.dirname(file), 'layouts');
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((f) => /^layout-\d+\.json$/.test(f));
  } catch {
    return null;
  }
  names.sort((a, b) => Number(a.slice(7, -5)) - Number(b.slice(7, -5)));
  return names.length ? path.join(dir, names[names.length - 1]) : null;
}

// Only overwrite the saved snapshot when tmux actually has sessions — never clobber
// a good snapshot with an empty one (e.g. right after a crash before restore).
export function writeLayout(now: number, opts: WriteLayoutOpts = {}): Layout | null {
  return saveLayout(captureLayout(now, opts.prefix ?? SESSION_PREFIX), now, opts);
}

/** writeLayout with the capture off the main thread (the periodic snapshot). */
export async function writeLayoutAsync(now: number, opts: WriteLayoutOpts = {}): Promise<Layout | null> {
  return saveLayout(await captureLayoutAsync(now, opts.prefix ?? SESSION_PREFIX), now, opts);
}

/** Write a capture over the saved layout, unless it is empty or held (holdAfterGap). */
export function saveLayout(layout: Layout, now: number, opts: WriteLayoutOpts): Layout | null {
  const file = opts.path ?? LAYOUT_PATH;
  if (layout.sessions.length === 0) return null;

  const prev = readLayout(file);
  archiveStaleLayout(prev, now, file);
  if (prev && holdAfterGap(prev, layout, now, opts.lastRestoreAt ?? lastRestoreAt(file))) {
    if (!prev.held_since) {
      prev.held_since = now;
      fs.writeFileSync(file, JSON.stringify(prev, null, 2), 'utf-8');
      console.error(`[loom] snapshot held: ${chatCount(layout)} chat(s) running after a gap, ${chatCount(prev)} saved; keeping layout.json until a restore runs`);
    }
    return null;
  }
  const stale = now - (prev?.ghostty_tabs_at ?? 0) >= GHOSTTY_TABS_TTL_MS;
  const read = stale ? (opts.readWindows ?? (() => savedWindowsFrom(readGhosttyWindows())))() : null;
  carryTabMap(layout, prev, read, now);
  fs.writeFileSync(file, JSON.stringify(layout, null, 2), 'utf-8');
  return layout;
}

// The windows a snapshot remembers. A legacy snapshot with only the flat tab
// list is one window; no tab record at all is none.
export function savedWindowsOf(layout: Layout): SavedGhosttyWindow[] {
  if (layout.ghostty_windows?.length) return layout.ghostty_windows;
  return layout.ghostty_tabs?.length ? [{ tabs: layout.ghostty_tabs }] : [];
}

// How many of the layout's sessions a tab map can put in a window.
export function placeable(windows: SavedGhosttyWindow[], layout: Layout): number {
  const titles = windows.flatMap((w) => w.tabs);
  return layout.sessions.filter((s) => titles.some((t) => tabMatchesSession(t, s.name))).length;
}

// Carry the tab map onto a fresh snapshot: the new read when it places at
// least one of the live sessions and no fewer of them than the saved map does,
// otherwise the saved map. `read` is null when the tab bar was not consulted.
//
// A tab only carries its session name while a tmux client is attached to it.
// Once the server dies every tab reverts to its shell prompt, and while a
// restore is attaching only some have been retitled — so a non-empty read can
// know less than the map it would replace. On 2026-10-20 the first snapshot
// after a restore recreated the sessions read 16 bare shells, replaced the
// two-window map with it, and the `loom restore` that followed, able to place
// nothing, piled all 19 sessions into one window. Counting against the
// snapshot's own sessions means a session that has been closed does not pin
// the old map; a session left alive without a tab does, until it is closed or
// reattached.
//
// An empty read (Ghostty closed, accessibility denied) keeps the saved read
// time so the next tick tries again; a declined read takes the new time so
// a dead tab bar is only re-read on the slow cadence.
export function carryTabMap(layout: Layout, prev: Layout | null, read: SavedGhosttyWindow[] | null, now: number): void {
  const saved = prev ? savedWindowsOf(prev) : [];
  if (read?.length) {
    const known = placeable(read, layout);
    if (known > 0 && known >= placeable(saved, layout)) {
      layout.ghostty_tabs = read.flatMap((w) => w.tabs);
      layout.ghostty_windows = read;
      layout.ghostty_tabs_at = now;
      return;
    }
  }
  if (prev?.ghostty_tabs) {
    layout.ghostty_tabs = prev.ghostty_tabs;
    if (prev.ghostty_windows) layout.ghostty_windows = prev.ghostty_windows;
    layout.ghostty_tabs_at = read?.length ? now : prev.ghostty_tabs_at;
  }
}

export function readLayout(path: string = LAYOUT_PATH): Layout | null {
  try {
    return JSON.parse(fs.readFileSync(path, 'utf-8')) as Layout;
  } catch {
    return null;
  }
}
