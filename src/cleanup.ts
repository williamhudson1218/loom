import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { execText, guardTick } from './asyncexec.ts';
import { openDb } from './db.ts';
import { closeSessionAsync } from './goto.ts';
import { TOOL_DIR } from './paths.ts';
import { agentSessionKey, liveSessionsAsync, type LiveInfo } from './placements.ts';
import { parseEtime } from './orphans.ts';
import { getSetting } from './settingsSchema.ts';
import { standingRefs } from './standingchats.ts';
import { tmuxAsync } from './tmux.ts';
import type { Agent } from './types.ts';

// Clean up this Mac (Settings > Clean up). Chats start headless browsers, dev
// servers and test runs that outlive them. Every process started from a tmux pane
// carries that pane's TMUX and TMUX_PANE in its environment, so which chat a stray
// process came from is read, not guessed from its name.
//
// Killed by itself, on a schedule, only when ALL of these hold:
//   - it is detached: the top of its process tree is a child of launchd (pid 1);
//   - the tree is a kind of thing chats leave behind (browser, dev server, tests,
//     MCP helper, node script) and holds no agent, database, tunnel or tmux;
//   - a process in it names a pane, that pane is gone, and no process in it names a
//     pane, or a chat, that is still open;
//   - it is over 10 minutes old and has been seen without its pane for 10 minutes.
// Everything else worth a look is only listed, with a Stop button.
//
// Environments hold secrets. They are read for four names and dropped; neither they
// nor full command lines are logged, stored or sent to the page.

export const GRACE_MS = 10 * 60_000;
export const HOG_MB = 1024;
export const OLD_SERVER_MB = 300;
export const OLD_SERVER_S = 24 * 3600;
export const IDLE_CHAT_MS = 3 * 86_400_000;
const LOOK_EVERY_MS = 5 * 60_000;
const TERM_WAIT_MS = 4000;
const LOG_KEEP = 50;
export const CLEANUP_LOG_PATH = path.join(TOOL_DIR, 'cleanup-log.json');

export type Kind = 'browser' | 'dev' | 'test' | 'mcp' | 'node';
export const KIND_LABEL: Record<Kind, string> = {
  browser: 'Headless browser',
  dev: 'Dev server',
  test: 'Test run',
  mcp: 'MCP helper',
  node: 'Node process',
};

export interface Proc {
  pid: number;
  ppid: number;
  mb: number;
  ageS: number;
  /** ps lstart: with the pid, the identity of one process across pid reuse. */
  start: string;
  cmd: string;
}

export interface EnvMark {
  pane?: string;
  serverPid?: number;
  session?: string;
  dir?: string;
}

/* ------------------------------------------------------------ parsing */

/** `ps -axww -o pid=,ppid=,rss=,etime=,lstart=,command=` */
export function parseProcs(out: string): Proc[] {
  const rows: Proc[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/.exec(line);
    if (m) rows.push({ pid: +m[1], ppid: +m[2], mb: +m[3] / 1024, ageS: parseEtime(m[4]), start: m[5].replace(/\s+/g, ' '), cmd: m[6] });
  }
  return rows;
}

// ps prints the environment after the arguments, so an argument that merely looks
// like one of these comes first and the last match is the real variable.
const last = (line: string, re: RegExp): string | undefined => [...line.matchAll(re)].at(-1)?.[1];

/** `ps -axww -E -o pid=,command=`: only processes that name a pane are kept. */
export function parseEnvMarks(out: string): Map<number, EnvMark> {
  const marks = new Map<number, EnvMark>();
  for (const line of out.split('\n')) {
    if (!line.includes(' TMUX_PANE=%')) continue;
    const pid = parseInt(line.trim(), 10);
    const pane = last(line, / TMUX_PANE=(%\d+)(?= |$)/g);
    if (!pid || !pane) continue;
    const server = last(line, / TMUX=[^ ,]+,(\d+),\d+(?= |$)/g);
    marks.set(pid, {
      pane,
      serverPid: server ? +server : undefined,
      session: last(line, / CLAUDE_CODE_SESSION_ID=([0-9a-f-]{36})(?= |$)/g),
      dir: last(line, / PWD=(\/[^ ]*)/g),
    });
  }
  return marks;
}

/* ------------------------------------------------------------ what is it */

const PROTECTED = /^(postgres|tmux|ssh|sshd|autossh|session-manager-plugin|aws|docker|com\.docker\S*|colima|limactl|redis-server|mysqld|mongod|gpg-agent|keyboxd|ssh-agent|cloudflared|tailscaled?|caffeinate|loom-\S+)$/;
const SHELL = /^-?(zsh|bash|sh|fish|login)$/;
const NODEISH = /^(node|npm|npx|yarn|pnpm|bun|tsx|deno|next-server|esbuild)$/;

/** The program's own file name. Mac app paths hold spaces, so argv[0] cannot just be split off. */
export function progName(cmd: string): string {
  const app = /^(\/.*?\.app\/Contents\/.*?)(?= -|$)/.exec(cmd)?.[1];
  const argv0 = app ?? cmd.split(' ')[0];
  return argv0.slice(argv0.lastIndexOf('/') + 1).replace(/:$/, '');
}

export type Class = Kind | 'agent' | 'protected' | 'shell' | null;

export function classify(cmd: string): Class {
  const name = progName(cmd);
  // Before anything reads the arguments: `zsh -c "… agent-browser …"` is a shell.
  if (SHELL.test(name)) return 'shell';
  if (/^(claude|codex)(\.exe)?$/.test(name)) return 'agent';
  if (PROTECTED.test(name) || /\/Loom\.app\//.test(cmd)) return 'protected';
  const program = cmd.split(' --')[0];
  if (/^agent-browser/.test(name) || /Chrome for Testing|chrome-headless-shell|headless_shell/.test(program)) return 'browser';
  if (/(Chrome|Chromium)/i.test(program) && / --headless\b/.test(cmd)) return 'browser';
  if (!NODEISH.test(name)) return null;
  if (/\/bin\/(claude|codex)(\s|$)|claude-code\/cli/.test(cmd)) return 'agent';
  if (/\b(jest|vitest|mocha)\b|playwright test/.test(cmd)) return 'test';
  if (/\bmcp\b/i.test(cmd)) return 'mcp';
  if (name === 'next-server' || /\bnext dev\b|\bvite\b|\bwebpack\b|\bnodemon\b|\btsx watch\b|\b(astro|nuxt) dev\b|\bstorybook\b|\b(yarn|npm|pnpm|bun)(\.js)?( -\S+)*( run)? (dev|start)\b/.test(cmd)) return 'dev';
  return 'node';
}

/* ------------------------------------------------------------ units */

export type Owner = 'gone' | 'open' | 'unknown';

/** One process tree that lives or dies together. */
export interface Unit {
  /** root pid and start time: names this tree and never a later one with its pid. */
  id: string;
  root: Proc;
  procs: Proc[];
  kind: Kind;
  mb: number;
  owner: Owner;
  /** The pane an open owner sits in. */
  pane?: string;
  dir?: string;
  detached: boolean;
}

export interface World {
  procs: Proc[];
  marks: Map<number, EnvMark>;
  /** Every pane id on Loom's tmux server. */
  panes: Set<string>;
  serverPid: number;
  /** Session ids of open chats and the pane each is in. */
  openSessions: Map<string, string>;
  /** Text in a command line that keeps its whole tree out of this. */
  protect: string[];
}

const KIND_ORDER: Kind[] = ['browser', 'dev', 'test', 'mcp', 'node'];

export const procId = (p: Pick<Proc, 'pid' | 'start'>): string => `${p.pid}@${p.start}`;

function ownerOf(m: EnvMark | undefined, w: World, pids: Set<number>): { owner: Owner; pane?: string } | null {
  if (!m?.pane) return null;
  // A chat resumed in another pane still owns what it started from the old one.
  const moved = m.session ? w.openSessions.get(m.session) : undefined;
  if (moved) return { owner: 'open', pane: moved };
  if (m.serverPid === undefined) return { owner: 'unknown' };
  if (m.serverPid === w.serverPid) return w.panes.has(m.pane) ? { owner: 'open', pane: m.pane } : { owner: 'gone' };
  // Pane ids start over with each tmux server, so another server's %5 says nothing about ours.
  return pids.has(m.serverPid) ? { owner: 'unknown' } : { owner: 'gone' };
}

/** Every tree worth judging: detached ones, and heavy known kinds inside a live pane. */
export function findUnits(w: World): Unit[] {
  // A failed or empty tmux read must never make every process look abandoned.
  if (!w.serverPid || !w.panes.size) return [];
  const pids = new Set(w.procs.map((p) => p.pid));
  const kids = new Map<number, Proc[]>();
  for (const p of w.procs) (kids.get(p.ppid) ?? kids.set(p.ppid, []).get(p.ppid)!).push(p);
  const tree = (root: Proc): Proc[] => {
    const out = [root];
    for (let i = 0; i < out.length; i++) out.push(...(kids.get(out[i].pid) ?? []));
    return out;
  };
  const make = (root: Proc, detached: boolean): Unit | null => {
    const procs = tree(root);
    const classes = procs.map((p) => classify(p.cmd));
    if (classes.some((c) => c === 'agent' || c === 'protected')) return null;
    if (w.protect.some((t) => t && procs.some((p) => p.cmd.includes(t)))) return null;
    const kind = KIND_ORDER.find((k) => classes.includes(k));
    if (!kind) return null;
    const owners = procs.map((p) => ownerOf(w.marks.get(p.pid), w, pids)).filter((o) => o !== null);
    const open = owners.find((o) => o.owner === 'open');
    const owner: Owner = open ? 'open' : owners.length && owners.every((o) => o.owner === 'gone') ? 'gone' : 'unknown';
    return {
      id: procId(root),
      root,
      procs,
      kind,
      mb: procs.reduce((n, p) => n + p.mb, 0),
      owner,
      pane: open?.pane,
      dir: procs.map((p) => w.marks.get(p.pid)?.dir).find((d) => d),
      detached,
    };
  };
  const out: Unit[] = [];
  const walkPane = (p: Proc): void => {
    const c = classify(p.cmd);
    if (c && c !== 'agent' && c !== 'protected' && c !== 'shell' && c !== 'mcp') {
      const u = make(p, false);
      if (u) out.push(u);
      return;
    }
    for (const k of kids.get(p.pid) ?? []) walkPane(k);
  };
  for (const p of w.procs) {
    if (p.pid === w.serverPid) for (const k of kids.get(p.pid) ?? []) walkPane(k);
    else if (p.ppid === 1) {
      const u = make(p, true);
      if (u) out.push(u);
    }
  }
  return out;
}

export const isLeftover = (u: Unit): boolean => u.detached && u.owner === 'gone' && u.root.ageS * 1000 >= GRACE_MS;

/** Leftovers whose pane has been gone for the grace period. `seen` keeps when each was first seen so. */
export function dueLeftovers(units: Unit[], seen: Map<string, number>, now: number): Unit[] {
  const left = units.filter(isLeftover);
  const ids = new Set(left.map((u) => u.id));
  for (const id of seen.keys()) if (!ids.has(id)) seen.delete(id);
  for (const u of left) if (!seen.has(u.id)) seen.set(u.id, now);
  return left.filter((u) => now - seen.get(u.id)! >= GRACE_MS);
}

/** Why a tree is worth a person's look; null when it is not. */
export function flagReason(u: Unit): string | null {
  if (isLeftover(u) || u.owner === 'gone') return null;
  if (u.mb >= HOG_MB) return `Using ${sizeText(u.mb)}`;
  if (u.detached && u.root.ageS >= OLD_SERVER_S && u.mb >= OLD_SERVER_MB) return `Running for ${Math.floor(u.root.ageS / 86400)}d`;
  return null;
}

export const sizeText = (mb: number): string => (mb >= 1024 ? (mb / 1024).toFixed(1) + ' GB' : Math.round(mb) + ' MB');

/* ------------------------------------------------------------ reading the machine */

const PS = '/bin/ps';
const psOpts = { env: { ...process.env, LC_ALL: 'C' }, timeout: 10_000, maxBuffer: 64 * 1024 * 1024 };
const readProcs = async (): Promise<Proc[]> => parseProcs(await execText(PS, ['-axww', '-o', 'pid=,ppid=,rss=,etime=,lstart=,command='], psOpts));

async function readWorld(live: Map<string, LiveInfo>, protect: string[]): Promise<World> {
  // The panes come after ps, so one opened in between is known and never read as gone.
  const [procs, env] = await Promise.all([readProcs(), execText(PS, ['-axww', '-E', '-o', 'pid=,command='], psOpts)]);
  const out = await tmuxAsync(['list-panes', '-a', '-F', '#{pid} #{pane_id}']);
  const rows = out.split('\n').filter(Boolean).map((l) => l.split(' '));
  return {
    procs,
    marks: parseEnvMarks(env),
    panes: new Set(rows.map((r) => r[1])),
    serverPid: Number(rows[0]?.[0]) || 0,
    openSessions: new Map([...live.values()].map((l) => [l.session_id, l.pane_id])),
    protect,
  };
}

/* ------------------------------------------------------------ killing */

export interface KillDeps {
  signal(pid: number, sig: 'SIGTERM' | 'SIGKILL'): void;
  procs(): Promise<Proc[]>;
  wait(ms: number): Promise<void>;
}
const realKill: KillDeps = {
  signal: (pid, sig) => process.kill(pid, sig),
  procs: readProcs,
  wait: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/**
 * End these trees: SIGTERM, then SIGKILL for what is still there. The process table
 * is read again before each signal, and only a pid with the same start time is
 * touched, so a pid reused in between is safe. Returns the trees that are gone.
 */
export async function killUnits(units: Unit[], deps: KillDeps = realKill): Promise<Unit[]> {
  if (!units.length) return [];
  const want = new Set(units.flatMap((u) => u.procs.map(procId)));
  const still = async () => (await deps.procs()).filter((p) => want.has(procId(p)));
  const send = (ps: Proc[], sig: 'SIGTERM' | 'SIGKILL') => {
    for (const p of ps) {
      try {
        deps.signal(p.pid, sig);
      } catch {
        /* already gone, or not ours */
      }
    }
  };
  send(await still(), 'SIGTERM');
  await deps.wait(TERM_WAIT_MS);
  let left = await still();
  if (left.length) {
    send(left, 'SIGKILL');
    await deps.wait(500);
    left = await still();
  }
  const alive = new Set(left.map(procId));
  return units.filter((u) => !u.procs.some((p) => alive.has(procId(p))));
}

/* ------------------------------------------------------------ log */

export interface LogItem {
  what: string;
  dir: string;
  mb: number;
}
export interface LogRun {
  at: number;
  by: 'schedule' | 'you';
  mb: number;
  items: LogItem[];
}

export function readLog(file = CLEANUP_LOG_PATH): LogRun[] {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf-8')) as unknown;
    return Array.isArray(j) ? (j as LogRun[]) : [];
  } catch {
    return [];
  }
}

export function addLog(run: LogRun, file = CLEANUP_LOG_PATH): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify([run, ...readLog(file)].slice(0, LOG_KEEP)), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function record(by: LogRun['by'], units: Unit[]): number {
  const mb = units.reduce((n, u) => n + u.mb, 0);
  if (!units.length) return 0;
  try {
    addLog({ at: Date.now(), by, mb: Math.round(mb), items: units.map((u) => ({ what: KIND_LABEL[u.kind], dir: u.dir ?? '', mb: Math.round(u.mb) })) });
  } catch (e) {
    console.error('[loom] cleanup log:', (e as Error).message);
  }
  console.log(`[loom] cleanup: ended ${units.map((u) => `${KIND_LABEL[u.kind]} pid ${u.root.pid}`).join(', ')}, about ${sizeText(mb)}`);
  return mb;
}

/* ------------------------------------------------------------ chats idle for days */

export interface IdleChat {
  agent: Agent;
  session_id: string;
  pane: string;
  title: string;
  at: number;
  mb: number;
}

function idleChats(db: Database.Database, live: Map<string, LiveInfo>, procs: Proc[], panePids: Map<string, number>, now: number): IdleChat[] {
  const standing = standingRefs(db);
  const orch = getSetting(db, 'orchestrator_pane_id') as string;
  const q = db.prepare(
    `SELECT COALESCE(NULLIF(t.title, ''), NULLIF(c.title, ''), c.claude_auto_title, '') AS title, c.last_active_at AS active, c.last_turn_at AS turn
     FROM chats c LEFT JOIN chat_titles t ON t.agent = c.agent AND t.session_id = c.session_id
     WHERE c.agent = ? AND c.session_id = ?`,
  );
  const kids = new Map<number, Proc[]>();
  for (const p of procs) (kids.get(p.ppid) ?? kids.set(p.ppid, []).get(p.ppid)!).push(p);
  const treeMb = (pid: number): number => {
    let mb = procs.find((p) => p.pid === pid)?.mb ?? 0;
    for (const k of kids.get(pid) ?? []) mb += treeMb(k.pid);
    return mb;
  };
  const out: IdleChat[] = [];
  for (const l of live.values()) {
    if (l.pane_id === orch || (l.agent === 'claude' && standing.has(l.session_id))) continue;
    const row = q.get(l.agent, l.session_id) as { title: string; active: number; turn: number } | undefined;
    // Both clocks: a long unattended run has no recent turn but its file is still moving.
    const at = row ? Math.max(row.active, row.turn) : 0;
    if (!row || !at || now - at < IDLE_CHAT_MS) continue;
    out.push({ agent: l.agent, session_id: l.session_id, pane: l.pane_id, title: row.title, at, mb: treeMb(panePids.get(l.pane_id) ?? -1) });
  }
  return out.sort((a, b) => a.at - b.at);
}

/* ------------------------------------------------------------ the feature */

function withDb<T>(fn: (db: Database.Database) => T): T {
  const db = openDb();
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const config = () =>
  withDb((db) => ({
    on: getSetting(db, 'cleanup_enabled') as boolean,
    everyMs: (getSetting(db, 'cleanup_every_min') as number) * 60_000,
    protect: getSetting(db, 'cleanup_protect') as string[],
  }));

const seen = new Map<string, number>();
let lastRunAt = 0;

async function look(): Promise<{ units: Unit[]; world: World; live: Map<string, LiveInfo> }> {
  const live = await liveSessionsAsync();
  const world = await readWorld(live, config().protect);
  return { units: findUnits(world), world, live };
}

/** What the Settings page shows. No command lines and no environments. */
export async function cleanupStatus(now = Date.now()) {
  const c = config();
  const { units, world, live } = await look();
  const panePids = new Map(
    (await tmuxAsync(['list-panes', '-a', '-F', '#{pane_id} #{pane_pid}'])).split('\n').filter(Boolean).map((l) => {
      const [id, pid] = l.split(' ');
      return [id, +pid] as const;
    }),
  );
  const names = withDb((db) => {
    const q = db.prepare(`SELECT COALESCE(NULLIF(t.title, ''), NULLIF(c.title, ''), c.claude_auto_title, '') AS title FROM chats c LEFT JOIN chat_titles t ON t.agent = c.agent AND t.session_id = c.session_id WHERE c.agent = ? AND c.session_id = ?`);
    return new Map([...live.values()].map((l) => [l.pane_id, (q.get(l.agent, l.session_id) as { title: string } | undefined)?.title ?? '']));
  });
  const view = (u: Unit) => ({
    id: u.id,
    what: KIND_LABEL[u.kind],
    dir: u.dir ?? '',
    mb: Math.round(u.mb),
    ageS: u.root.ageS,
    chat: u.pane ? names.get(u.pane) || 'an open chat' : '',
    count: u.procs.length,
  });
  const bySize = (a: Unit, b: Unit) => b.mb - a.mb;
  return {
    enabled: c.on,
    lastRunAt,
    nextRunAt: c.on ? Math.max(now, lastRunAt + c.everyMs) : 0,
    leftovers: units.filter(isLeftover).sort(bySize).map(view),
    flagged: units.filter((u) => flagReason(u)).sort(bySize).map((u) => ({ ...view(u), why: flagReason(u)! })),
    chats: withDb((db) => idleChats(db, live, world.procs, panePids, now)).map((x) => ({
      id: agentSessionKey(x.agent, x.session_id),
      title: x.title || 'Untitled chat',
      at: x.at,
      mb: Math.round(x.mb),
    })),
    log: readLog().slice(0, 10),
  };
}

export interface CleanupOutcome {
  ended: number;
  mb: number;
  /** Asked for, but no longer there or no longer allowed. */
  skipped: number;
}

/** Clean up now: end the leftovers the person was shown, each judged again first. */
export async function cleanupNow(ids: string[]): Promise<CleanupOutcome> {
  const { units } = await look();
  const go = units.filter((u) => isLeftover(u) && ids.includes(u.id));
  const done = await killUnits(go);
  return { ended: done.length, mb: Math.round(record('you', done)), skipped: ids.length - done.length };
}

/** Stop one flagged tree. The person chose it, so only its identity is checked again. */
export async function stopFlagged(id: string): Promise<CleanupOutcome> {
  const { units } = await look();
  const done = await killUnits(units.filter((u) => u.id === id && (flagReason(u) || isLeftover(u))));
  return { ended: done.length, mb: Math.round(record('you', done)), skipped: done.length ? 0 : 1 };
}

/** Close a chat that has been idle for days, the way Loom closes any chat; it can be resumed. */
export async function closeIdleChat(id: string, now = Date.now()): Promise<{ ok: boolean; detail: string }> {
  const { world, live } = await look();
  const chat = withDb((db) => idleChats(db, live, world.procs, new Map(), now)).find((c) => agentSessionKey(c.agent, c.session_id) === id);
  if (!chat) return { ok: false, detail: 'That chat is no longer idle, or is already closed.' };
  return closeSessionAsync(chat.pane, chat.agent);
}

/** One scheduled pass: note what has lost its pane, and on the chosen interval end what has been so for the grace period. */
export async function cleanupTick(now = Date.now()): Promise<void> {
  const c = config();
  if (!c.on) {
    seen.clear();
    return;
  }
  const due = dueLeftovers((await look()).units, seen, now);
  if (now - lastRunAt < c.everyMs) return;
  lastRunAt = now;
  record('schedule', await killUnits(due));
}

export function startCleanupTicks(): void {
  setInterval(() => void tick(), LOOK_EVERY_MS).unref?.();
}
const tick = guardTick(() => cleanupTick(), (e) => console.error('[loom] cleanup failed:', (e as Error).message));
