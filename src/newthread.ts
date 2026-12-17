import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { CLAUDE_PROJECTS_DIR, TOOL_DIR, encodeProjectDir } from './paths.ts';
import { openDb } from './db.ts';
import { parseJsonlFileCached } from './parser.ts';
import { upsertChat } from './indexer.ts';
import { defaultRun, laneTargets, nextOpenPane, parseLane, readWorld, type TmuxRunner, type WorldState } from './compact.ts';
import { parentEnv } from './chatparents.ts';
import { launchInPane, type GotoResult } from './goto.ts';
import { isViewSession, paneHome, tmuxAsync } from './tmux.ts';
import { nameNewPanes } from './panenames.ts';
import { isValidProjectDir } from './findchat.ts';
import { acquireManagedPane, pickStrategy } from './managed.ts';
import { explainTmuxFailure, ptyRefusal, ptyUsage } from './ptys.ts';
import { currentTerminal } from './terminal.ts';
import { detectStage, stageText, type LaunchStage } from './launchstage.ts';
import { notifyUser } from './notify.ts';
import { detectFirstRunPrompt, pretrustFolder } from './orchstart.ts';
import type { Agent } from './types.ts';

// The board's "New thread" composer: start a fresh agent session in a pane with
// a first prompt, plus any pasted or dropped images saved where the agent can
// read them. The prompt rides the agent's CLI argument (ansi-quoted by
// buildLaunchCommand), so it is never typed into a composer.

export const INBOX_DIR = path.join(TOOL_DIR, 'inbox');
const MAX_IMAGES = 12;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const IMAGE_EXT: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/heic': 'heic',
};

export interface ImageIn {
  name?: string;
  type: string;
  data: string; // base64, no data: prefix
}

export interface NewThreadInput {
  prompt: string;
  projectDir: string;
  agent: Agent;
  lane?: string; // '' = next open pane anywhere
  prefer?: string; // the lane the composer used last; tried first for 'next'
  focus?: boolean;
  images?: ImageIn[];
  exclude?: string[]; // pane ids not to pick (a retry avoids the pane that just failed)
  parent?: string; // '<agent>:<session id>' of the chat that started this one (`loom route new`); exported to it as LOOM_PARENT
  sessionId?: string; // Claude only: a pre-chosen --session-id, so the caller knows the transcript up front
  systemPromptFile?: string; // Claude only: a file whose contents ride as --append-system-prompt (a Loom agent's identity)
  early?: boolean; // answer as soon as the pane exists; the shell wait, the typing and the stage tracking go on after (the desktop route)
  trust?: boolean; // the composer's "trust this folder" box: pre-accept Claude's trust dialog for projectDir
}

/** Save images to ~/.loom/inbox/<id>/ and return their absolute paths. */
export function saveImages(images: ImageIn[], dir: string = INBOX_DIR, id: string = newId()): string[] {
  if (!images.length) return [];
  const target = path.join(dir, id);
  fs.mkdirSync(target, { recursive: true });
  return images.slice(0, MAX_IMAGES).map((img, i) => {
    const ext = IMAGE_EXT[img.type];
    if (!ext) throw new Error(`unsupported image type ${img.type}`);
    const buf = Buffer.from(img.data, 'base64');
    if (!buf.length || buf.length > MAX_IMAGE_BYTES) throw new Error('image too large or empty');
    const stem = (img.name || '').replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'image';
    const file = path.join(target, `${String(i + 1).padStart(2, '0')}-${stem}.${ext}`);
    fs.writeFileSync(file, buf);
    return file;
  });
}

export function newId(): string {
  return Date.now().toString(36) + '-' + randomBytes(3).toString('hex');
}

/** The prompt the agent receives: the typed text, then one absolute path per image. */
export function promptWithImages(prompt: string, paths: string[]): string {
  const p = prompt.trim();
  if (!paths.length) return p;
  return (p ? p + '\n\n' : '') + paths.join('\n');
}

export type Target = { pane_id: string; split: false } | { split: true; session: string; from: string; horizontal: boolean };

export interface PaneGeom {
  pane_id: string;
  session: string;
  width: number;
  height: number;
}

/**
 * Where a new thread lands. An open pane when there is one: the requested
 * lane's, or for "next", the preferred lane's and then any lane's. Otherwise a
 * split in the session with the most room — fewest panes, then the largest pane
 * — within the requested lane (or any lane for "next"). Split along the pane's
 * long side; terminal cells are about twice as tall as they are wide.
 */
export function chooseTarget(world: WorldState, geom: PaneGeom[], lane: string, prefer = ''): Target | null {
  if (lane) {
    const p = nextOpenPane(lane, world);
    if (p) return { pane_id: p.pane_id, split: false };
  } else {
    const p = (prefer && nextOpenPane(prefer, world)) || null;
    if (p) return { pane_id: p.pane_id, split: false };
    const any = laneTargets(world)[0];
    if (any) return { pane_id: any.pane_id, split: false };
  }
  const bySession = new Map<string, PaneGeom[]>();
  for (const g of geom) {
    const l = parseLane(g.session);
    if (!l || (lane && l.lane !== lane)) continue;
    (bySession.get(g.session) ?? bySession.set(g.session, []).get(g.session)!).push(g);
  }
  const area = (g: PaneGeom) => g.width * g.height;
  const best = [...bySession.entries()]
    .map(([session, panes]) => ({ session, panes, big: [...panes].sort((a, b) => area(b) - area(a))[0] }))
    .sort((a, b) => a.panes.length - b.panes.length || area(b.big) - area(a.big) || a.session.localeCompare(b.session, undefined, { numeric: true }))[0];
  if (!best) return null;
  return { split: true, session: best.session, from: best.big.pane_id, horizontal: best.big.width > best.big.height * 2.2 };
}

export function readGeometry(run: TmuxRunner = defaultRun): PaneGeom[] {
  try {
    return run(['list-panes', '-a', '-F', '#{pane_id} #{session_name} #{pane_width} #{pane_height}'])
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [pane_id, session, w, h] = l.split(' ');
        return { pane_id, session, width: Number(w), height: Number(h) };
      })
      .filter((g) => !isViewSession(g.session)); // a view repeats its group's panes
  } catch {
    return [];
  }
}

export type LaunchStatus = 'starting' | 'started' | 'failed';

export interface Launched {
  id: string;
  pane_id: string;
  where: string;
  project: string;
  projectDir: string;
  agent: Agent;
  prompt: string; // a 200-char slice for the placeholder card
  at: number;
  status?: LaunchStatus; // absent = a launch made elsewhere (Slack auto-start): never judged
  fullPrompt?: string; // the whole prompt, images included, kept server-side for Retry / Edit
  lines?: string[]; // the pane's last lines, captured when the launch failed
  stage?: LaunchStage; // what the chat is doing now, read off its pane while it starts
  stageAt?: number; // when it entered that stage
}

/** How long a launch may show neither the agent process nor a transcript before it counts as failed. */
export const LAUNCH_CONFIRM_MS = 20_000;
const CAPTURE_LINES = 15;
const MAX_FAILED_KEPT = 20;

// Launches the board has not yet seen a chat for. The card appears the moment
// the launch returns, as a placeholder, and gives way to the real card once the
// chat in that pane is indexed.
const recent: Launched[] = [];
const LAUNCH_TTL_MS = 5 * 60_000;
/** Show a launch made elsewhere (Slack auto-start) as a placeholder card until its chat is indexed. */
export function noteLaunch(l: Omit<Launched, 'id' | 'at'>): void {
  recent.push({ ...l, id: newId(), at: Date.now() });
}

export function recentLaunches(now: number = Date.now()): Launched[] {
  // A failed launch stays until dismissed; the rest age out.
  for (let i = recent.length - 1; i >= 0; i--) if (recent[i].status !== 'failed' && now - recent[i].at > LAUNCH_TTL_MS) recent.splice(i, 1);
  return [...recent];
}

/** What the board receives: the full prompt only for a failed launch, which Edit in composer needs. */
export function launchView(l: Launched, now: number = Date.now()): Omit<Launched, 'fullPrompt'> & { fullPrompt?: string; stageText?: string } {
  const { fullPrompt, ...rest } = l;
  const text = l.status === 'starting' && l.stage ? stageText(l.stage, now - (l.stageAt ?? l.at), l.agent) : undefined;
  const out = text ? { ...rest, stageText: text } : rest;
  return l.status === 'failed' ? { ...out, fullPrompt } : out;
}

function setStage(l: Launched, stage: LaunchStage, now: number = Date.now()): void {
  if (l.stage === stage) return;
  l.stage = stage;
  l.stageAt = now;
}

export function dismissLaunch(id: string): boolean {
  const i = recent.findIndex((l) => l.id === id);
  if (i < 0) return false;
  recent.splice(i, 1);
  return true;
}

export function launchById(id: string): Launched | undefined {
  return recent.find((l) => l.id === id);
}

const AGENT_COMMAND = /^(\d+\.\d+\.\d+\S*|claude(?:\.exe)?|node|codex)$/;

/** Is the agent process running in the pane? Claude shows its version as the command. */
export function agentRunningIn(paneId: string, run: TmuxRunner = defaultRun): boolean {
  try {
    return AGENT_COMMAND.test(run(['display-message', '-p', '-t', paneId, '#{pane_current_command}']).trim());
  } catch {
    return false;
  }
}

export function capturePaneLines(paneId: string, run: TmuxRunner = defaultRun, n = CAPTURE_LINES): string[] {
  try {
    const lines = run(['capture-pane', '-p', '-t', paneId]).split('\n').map((l) => l.replace(/\s+$/, ''));
    while (lines.length && !lines[lines.length - 1]) lines.pop();
    return lines.slice(-n);
  } catch {
    return ['(the pane is gone)'];
  }
}

type LiveMap = Record<string, { agent: string; session_id: string; pane_id: string }>;

/**
 * Settle each launch still `starting`. Started the moment the agent process is
 * running in its pane or the placement hook has tied a session to it (a slow
 * start, no transcript yet: all fine), unless the pane is showing a first-run
 * question such as the folder-trust dialog, which never resolves on its own.
 * Failed only when neither
 * has happened LAUNCH_CONFIRM_MS after the launch; the pane's tail and the full
 * prompt stay on the record, and the user is notified once.
 */
export function confirmLaunches(
  live: LiveMap,
  run: TmuxRunner = defaultRun,
  now: number = Date.now(),
  notify: (l: Launched) => void = notifyLaunchFailed,
): void {
  for (const l of [...recent]) {
    if (l.status !== 'starting') continue;
    const tied = Object.values(live).some((x) => x.pane_id === l.pane_id && x.agent === l.agent);
    // An agent sitting on a first-run question (the folder-trust dialog) is running
    // but has not started the chat: it waits there forever, so it is not 'started'.
    if (tied || (agentRunningIn(l.pane_id, run) && !detectFirstRunPrompt(capturePaneLines(l.pane_id, run, 40).join('\n')))) {
      l.status = 'started';
      continue;
    }
    if (now - l.at < LAUNCH_CONFIRM_MS) continue;
    l.status = 'failed';
    l.lines = capturePaneLines(l.pane_id, run);
    notify(l);
    const failed = recent.filter((x) => x.status === 'failed');
    for (const old of failed.slice(0, Math.max(0, failed.length - MAX_FAILED_KEPT))) dismissLaunch(old.id);
  }
}

function notifyLaunchFailed(l: Launched): void {
  notifyUser({ title: "Chat didn't start", body: `${l.where}: ${l.prompt.split('\n')[0].slice(0, 80)}` });
}

/**
 * The summarizer pass that indexes chats runs every ten minutes, far too late
 * for a thread just launched from the board. Once the placement hook has tied
 * a launch's pane to its new session, index that one transcript now, so the
 * real card replaces the placeholder within a poll or two.
 */
const indexing = new Set<string>();
export function indexFreshLaunches(
  launches: Launched[],
  live: Record<string, { agent: string; session_id: string; pane_id: string }>,
  known: (agent: string, sid: string) => boolean,
): void {
  for (const g of launches) {
    if (g.agent !== 'claude') continue; // Codex transcripts are dated paths; the pass picks them up
    const hit = Object.values(live).find((l) => l.pane_id === g.pane_id && l.agent === g.agent && !known(l.agent, l.session_id));
    if (!hit || indexing.has(hit.session_id)) continue;
    const file = path.join(CLAUDE_PROJECTS_DIR, encodeProjectDir(g.projectDir), `${hit.session_id}.jsonl`);
    let mtime: number;
    try {
      mtime = Math.floor(fs.statSync(file).mtimeMs);
    } catch {
      continue;
    }
    indexing.add(hit.session_id);
    parseJsonlFileCached(file)
      .then((parsed) => {
        if (!parsed.session_id) return;
        const db = openDb();
        try {
          upsertChat(db, parsed, mtime, Date.now());
        } finally {
          db.close();
        }
      })
      .catch(() => {})
      .finally(() => indexing.delete(hit.session_id));
  }
}

/**
 * A shell pane to launch into: an open one per chooseTarget, or a fresh split
 * (named, and given a beat for its shell to start reading the tty) when the
 * lanes are full. Shared by the composer and the Slack-thread hotkey's resume.
 */
function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Block until a freshly split shell has finished starting up, so the launch
 * command is typed at a real prompt. A fixed 400ms was not enough for a zsh
 * with p10k's instant prompt and an nvm auto-use hook: keys typed while it was
 * still initialising came back garbled (`cd` arrived as `cccd`) and the resume
 * never ran. Ready = the screen has output and has not changed for 500ms;
 * gives up after 8s and types anyway, as before.
 */
/**
 * A stable screen that ends on a one-key question ("[oh-my-zsh] Would you like to
 * update? [Y/n]") is not a shell prompt: the question reads one key, so the first
 * character of a typed command answers it and the rest runs without it ("cd" became
 * "d"). It is answered with a space, which oh-my-zsh and read -q both take as "not
 * now" without recording a choice, and the wait goes on for the real prompt.
 */
export function pendingYesNo(screen: string): boolean {
  const lines = screen.split('\n').map((l) => l.trimEnd()).filter(Boolean);
  const last = lines[lines.length - 1] ?? '';
  return /\[(?:Y\/n|y\/N|y\/n|Y\/N)\]\??$/.test(last);
}
const YES_NO_ANSWERS_MAX = 2;

/**
 * Where a shell's startup leaves the cursor. A shell still initialising after its
 * last line of output (oh-my-zsh's "You can update manually", then a silent nvm
 * load of about a second) sits at column 0 of an empty line; a drawn prompt puts
 * the cursor after it. Measured on a zsh with oh-my-zsh + nvm auto-use: the
 * screen held still for 0.8-1.2 s in that gap, so a 500 ms quiet window called it
 * ready and the typed launch was lost to the shell's own terminal setup. null when
 * tmux does not say (a test runner, an old tmux).
 */
function cursorColumn(run: TmuxRunner, paneId: string): number | null {
  try {
    const n = Number.parseInt(run(['display-message', '-p', '-t', paneId, '#{cursor_x}']).trim(), 10);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/** A still screen with the cursor at column 0 is waited on this long before typing anyway (a prompt ending in a newline). */
export const COLUMN_ZERO_QUIET_MS = 3000;

type ReadyStep = { done: true; ok: boolean } | { done: false };

/** One poll of the shell-ready wait, shared by the blocking and async versions. */
function shellReadyWatcher(paneId: string, run: TmuxRunner, quietMs: number, stepMs: number): () => ReadyStep {
  let last = '';
  let stableFor = 0;
  let answered = 0;
  return () => {
    let screen = '';
    try {
      screen = run(['capture-pane', '-p', '-t', paneId]).trim();
    } catch {
      return { done: true, ok: false };
    }
    if (!screen || screen !== last) {
      stableFor = 0;
      last = screen;
      return { done: false };
    }
    stableFor += stepMs;
    if (stableFor < quietMs) return { done: false };
    if (pendingYesNo(screen) && answered < YES_NO_ANSWERS_MAX) {
      answered++;
      try {
        run(['send-keys', '-t', paneId, '-l', ' ']);
      } catch {
        return { done: true, ok: false };
      }
      stableFor = 0;
      last = '';
      return { done: false };
    }
    if (stableFor < COLUMN_ZERO_QUIET_MS && cursorColumn(run, paneId) === 0) return { done: false };
    return { done: true, ok: true };
  };
}

export function waitForShellReady(paneId: string, run: TmuxRunner = defaultRun, opts: { maxMs?: number; quietMs?: number; stepMs?: number; sleep?: (ms: number) => void } = {}): boolean {
  const maxMs = opts.maxMs ?? 8000, quietMs = opts.quietMs ?? 500, stepMs = opts.stepMs ?? 100, sleep = opts.sleep ?? sleepMs;
  const step = shellReadyWatcher(paneId, run, quietMs, stepMs);
  for (let waited = 0; waited < maxMs; waited += stepMs) {
    sleep(stepMs);
    const r = step();
    if (r.done) return r.ok;
  }
  return false;
}

export function acquirePane(
  projectDir: string,
  lane: string,
  prefer: string,
  run: TmuxRunner = defaultRun,
  exclude: string[] = [],
  wait = true, // false: the caller waits for the new shell itself (waitForShellReadyAsync)
): { ok: true; paneId: string; split: boolean } | { ok: false; detail: string } {
  const world = readWorld(run);
  const target = chooseTarget(exclude.length ? { ...world, panes: world.panes.filter((p) => !exclude.includes(p.pane_id)) } : world, readGeometry(run), lane, prefer);
  if (!target) return { ok: false, detail: lane ? `no loom-${lane}-N session to split` : 'no lane sessions found' };
  if (!target.split) return { ok: true, paneId: target.pane_id, split: false };
  const short = ptyRefusal(ptyUsage());
  if (short) return { ok: false, detail: short };
  let paneId: string;
  try {
    paneId = run(['split-window', '-d', target.horizontal ? '-h' : '-v', '-t', target.from, '-c', projectDir, '-P', '-F', '#{pane_id}']).trim();
  } catch (e) {
    const msg = (e as Error).message;
    const why = explainTmuxFailure(msg);
    return { ok: false, detail: why === msg ? 'split failed: ' + msg : why };
  }
  nameNewPanes();
  if (wait) waitForShellReady(paneId, run);
  return { ok: true, paneId, split: true };
}

export type AcquiredPane = { ok: true; paneId: string; split: boolean; managed: boolean } | { ok: false; detail: string };

/**
 * Where a new chat goes. With lane sessions (the owner's workflow) this is
 * acquirePane exactly as before. With none, it is a fresh Loom-managed window.
 */
export function acquirePaneAuto(projectDir: string, lane: string, prefer: string, run: TmuxRunner = defaultRun, exclude: string[] = []): AcquiredPane {
  if (pickStrategy(readWorld(run)) === 'lanes') {
    const r = acquirePane(projectDir, lane, prefer, run, exclude);
    return r.ok ? { ...r, managed: false } : r;
  }
  const m = acquireManagedPane(projectDir, { run, ready: (id) => waitForShellReady(id, run) });
  return m.ok ? { ok: true, paneId: m.paneId, split: false, managed: true } : m;
}

// The async wait polls twice as often and needs less quiet than the blocking one: a prompt that has
// sat unchanged for 300 ms (150 ms in a pane that was already idle) is a prompt, and the yes/no and
// cursor-column checks below still guard the cases a short quiet could miss.
export const ASYNC_STEP_MS = 50;
export const ASYNC_QUIET_MS = 300;
export const IDLE_QUIET_MS = 150;

/**
 * waitForShellReady without blocking the thread. Loom's server runs inside the
 * Electron main process, so the blocking version froze the whole app (every
 * request, the hotkey, the pick overlay) for 0.6-8 s on each managed launch.
 */
export async function waitForShellReadyAsync(
  paneId: string,
  run: TmuxRunner = defaultRun,
  opts: { maxMs?: number; quietMs?: number; stepMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<boolean> {
  const maxMs = opts.maxMs ?? 8000, quietMs = opts.quietMs ?? ASYNC_QUIET_MS, stepMs = opts.stepMs ?? ASYNC_STEP_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const step = shellReadyWatcher(paneId, run, quietMs, stepMs);
  for (let waited = 0; waited < maxMs; waited += stepMs) {
    await sleep(stepMs);
    const r = step();
    if (r.done) return r.ok;
  }
  return false;
}

/** acquirePaneAuto, waiting for a new shell without blocking. `readyMs` is how long that wait took. */
export async function acquirePaneAutoAsync(
  projectDir: string,
  lane: string,
  prefer: string,
  run: TmuxRunner = defaultRun,
  exclude: string[] = [],
  wait = true, // false: the caller waits for a fresh pane's shell itself (`fresh` says whether it must)
): Promise<AcquiredPane & { readyMs?: number; ready?: boolean; fresh?: boolean }> {
  let r: AcquiredPane;
  let fresh = false;
  if (pickStrategy(readWorld(run)) === 'lanes') {
    const a = acquirePane(projectDir, lane, prefer, run, exclude, false);
    r = a.ok ? { ...a, managed: false } : a;
    fresh = a.ok && a.split;
  } else {
    const m = acquireManagedPane(projectDir, { run });
    r = m.ok ? { ok: true, paneId: m.paneId, split: false, managed: true } : m;
    fresh = m.ok;
  }
  if (!r.ok) return r;
  if (!wait || !fresh) return { ...r, fresh };
  const t = Date.now();
  const ready = await waitForShellReadyAsync(r.paneId, run);
  return { ...r, readyMs: Date.now() - t, ready };
}

/**
 * Make a pane safe to type into: leave copy/scroll mode (it swallows keys), and
 * require a shell that has finished starting. Typing into anything else lost a
 * whole prompt once, silently.
 */
export function prepareForTyping(paneId: string, run: TmuxRunner = defaultRun, ready: (id: string) => boolean = (id) => waitForShellReady(id, run)): { ok: true } | { ok: false; detail: string } {
  const inMode = () => {
    try {
      return run(['display-message', '-p', '-t', paneId, '#{pane_in_mode}']).trim() === '1';
    } catch {
      return false;
    }
  };
  if (inMode()) {
    try {
      run(['send-keys', '-t', paneId, '-X', 'cancel']);
    } catch {
      /* rechecked below */
    }
    if (inMode()) return { ok: false, detail: `pane ${paneId} is stuck in copy mode; nothing was typed` };
  }
  if (!ready(paneId)) return { ok: false, detail: `pane ${paneId} has no shell ready; nothing was typed` };
  return { ok: true };
}

export interface StartDeps {
  launch?: typeof launchInPane;
  ready?: (paneId: string) => boolean;
  liveByPane?: () => LiveMap;
  pretrust?: (dir: string) => unknown;
}

type StartResult = GotoResult & { pane_id?: string; where?: string; images?: string[]; id?: string };

function beginThread(input: NewThreadInput): { ok: true; id: string; images: string[] } | { ok: false; detail: string } {
  if (!isValidProjectDir(input.projectDir)) return { ok: false, detail: 'invalid project dir' };
  if (!input.prompt.trim() && !input.images?.length) return { ok: false, detail: 'empty prompt' };
  const id = newId();
  try {
    return { ok: true, id, images: saveImages(input.images ?? [], INBOX_DIR, id) };
  } catch (e) {
    return { ok: false, detail: (e as Error).message };
  }
}

function paneWhere(paneId: string, run: TmuxRunner): string {
  let where = paneId;
  try {
    where = run(['display-message', '-p', '-t', paneId, '#{session_name} · pane #{pane_index}']).trim();
    // A bare pane resolves to an attached view of its group; name the real session.
    if (isViewSession(where.split(' · ')[0])) where = (paneHome(paneId, run)?.session ?? paneId) + ' · pane ' + where.split(' · pane ')[1];
  } catch {
    /* the id is still a usable address */
  }
  return where;
}

/** Type the launch command into a pane that is ready for it. */
function typeLaunch(
  input: NewThreadInput,
  pane: { paneId: string; split: boolean; managed: boolean },
  ready: (paneId: string) => boolean,
  prompt: string,
  run: TmuxRunner,
  deps: StartDeps,
): GotoResult {
  const { paneId, managed } = pane;
  const prep = prepareForTyping(paneId, run, ready);
  if (!prep.ok) return prep;
  // A folder Claude Code has never been trusted in opens on its "do you trust this
  // folder" dialog, which a chat in a background pane waits on forever. The user
  // ticked the composer's box to trust it, so accept it up front.
  if (input.trust && input.agent === 'claude') (deps.pretrust ?? pretrustFolder)(input.projectDir);
  return (deps.launch ?? launchInPane)({
    paneId,
    projectDir: input.projectDir,
    sessionId: input.agent === 'claude' ? input.sessionId ?? '' : '',
    systemPromptFile: input.agent === 'claude' ? input.systemPromptFile : undefined,
    sourceAgent: input.agent,
    selectedAgent: input.agent,
    fresh: true,
    prompt,
    parent: parentEnv(input.parent) || undefined,
    focus: !!input.focus && !(managed && currentTerminal() === 'inside'), // Loom's own terminal shows a managed window; an external one is switched to it
  });
}

function judgeLater(deps: StartDeps, run: TmuxRunner): void {
  // Judge it even when no board is open to poll: a silent failure is what this exists to catch.
  const timer = setTimeout(() => confirmLaunches(deps.liveByPane?.() ?? {}, run), LAUNCH_CONFIRM_MS + 1000);
  timer.unref?.();
}

function finishThread(
  input: NewThreadInput,
  pane: { paneId: string; split: boolean; managed: boolean },
  ready: (paneId: string) => boolean,
  begun: { id: string; images: string[] },
  run: TmuxRunner,
  deps: StartDeps,
): StartResult {
  const { paneId, split } = pane;
  const { id, images } = begun;
  const prompt = promptWithImages(input.prompt, images);
  const r = typeLaunch(input, pane, ready, prompt, run, deps);
  if (!r.ok) return r;
  const where = paneWhere(paneId, run);
  recent.push({ id, pane_id: paneId, where, project: path.basename(input.projectDir), projectDir: input.projectDir, agent: input.agent, prompt: prompt.slice(0, 200), at: Date.now(), status: 'starting', fullPrompt: prompt, stage: 'agent', stageAt: Date.now() });
  judgeLater(deps, run);
  return { ...r, pane_id: paneId, where, images, id, detail: r.detail + (split ? ' (split a new pane)' : '') };
}

export function startThread(input: NewThreadInput, run: TmuxRunner = defaultRun, deps: StartDeps = {}): StartResult {
  const begun = beginThread(input);
  if (!begun.ok) return begun;
  const pane = acquirePaneAuto(input.projectDir, input.lane ?? '', input.prefer ?? '', run, input.exclude ?? []);
  if (!pane.ok) return pane;
  return finishThread(input, pane, deps.ready ?? ((id) => waitForShellReady(id, run)), begun, run, deps);
}

/**
 * startThread for the HTTP routes. Loom's server runs in Electron's main process,
 * and the sync version's two shell-ready waits (a fresh pane's, then the
 * typing check's 500 ms of quiet even on a ready shell) froze the whole app for
 * 0.6-8 s on every New thread. Here both waits are one async wait.
 */
let launchChain: Promise<unknown> = Promise.resolve();

type AsyncDeps = StartDeps & { readyAsync?: (paneId: string) => Promise<boolean>; observe?: (paneId: string) => Promise<{ command: string; screen: string }> };

export function startThreadAsync(input: NewThreadInput, run: TmuxRunner = defaultRun, deps: AsyncDeps = {}): Promise<StartResult> {
  // One at a time, as the blocking version was: two launches in flight would both pick the same idle pane.
  if (input.early) {
    const slot = launchChain.then(() => startThreadEarly(input, run, deps));
    // The next launch waits for this one's typing, not for its chat to come up.
    launchChain = slot.then((s) => s.done).catch(() => {});
    return slot.then((s) => s.early);
  }
  const next = launchChain.then(() => startThreadNow(input, run, deps));
  launchChain = next.catch(() => {});
  return next;
}

async function startThreadNow(input: NewThreadInput, run: TmuxRunner, deps: AsyncDeps): Promise<StartResult> {
  const begun = beginThread(input);
  if (!begun.ok) return begun;
  const pane = await acquirePaneAutoAsync(input.projectDir, input.lane ?? '', input.prefer ?? '', run, input.exclude ?? []);
  if (!pane.ok) return pane;
  const ready = pane.ready ?? (await (deps.readyAsync ?? ((id: string) => waitForShellReadyAsync(id, run, { quietMs: IDLE_QUIET_MS })))(pane.paneId));
  return finishThread(input, pane, () => ready, begun, run, deps);
}

/** What the watcher reads off a starting chat's pane. */
async function observePane(paneId: string, run: TmuxRunner): Promise<{ command: string; screen: string }> {
  const ask = run === defaultRun ? tmuxAsync : (a: string[]) => Promise.resolve().then(() => run(a));
  const [command, screen] = await Promise.all([ask(['display-message', '-p', '-t', paneId, '#{pane_current_command}']), ask(['capture-pane', '-p', '-t', paneId])]);
  return { command: command.trim(), screen };
}

/** The launch stage a pane is in right now (the New thread watcher's reading), for anything waiting on a chat to come up. */
export async function paneStage(paneId: string, run: TmuxRunner = defaultRun): Promise<LaunchStage> {
  const o = await observePane(paneId, run);
  const running = AGENT_COMMAND.test(o.command);
  const first = running && detectFirstRunPrompt(capturePaneText(o.screen));
  return detectStage({ agentRunning: running, typed: true, screen: o.screen, firstRunPrompt: !!first });
}

export const STAGE_POLL_MS = 250;
export const STAGE_WATCH_MS = LAUNCH_CONFIRM_MS + 5000;

/**
 * Follow a launch's pane until it is judged: each tick reads the pane's process and screen and
 * files the stage on the launch, so the loading screen names what is really happening.
 * Stops once the launch is started or failed, or after STAGE_WATCH_MS.
 */
export async function watchLaunchStage(
  l: Launched,
  observe: (paneId: string) => Promise<{ command: string; screen: string }>,
  opts: { pollMs?: number; maxMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number; liveByPane?: () => LiveMap } = {},
): Promise<void> {
  const pollMs = opts.pollMs ?? STAGE_POLL_MS, maxMs = opts.maxMs ?? STAGE_WATCH_MS, now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.()));
  const t0 = now();
  while (l.status === 'starting' && now() - t0 < maxMs) {
    try {
      const o = await observe(l.pane_id);
      const running = AGENT_COMMAND.test(o.command);
      const first = running && detectFirstRunPrompt(capturePaneText(o.screen));
      const live = opts.liveByPane?.() ?? {};
      const tied = Object.values(live).some((x) => x.pane_id === l.pane_id && x.agent === l.agent);
      if (l.status !== 'starting') return;
      setStage(l, tied ? 'started' : detectStage({ agentRunning: running, typed: true, screen: o.screen, firstRunPrompt: !!first }), now());
    } catch {
      /* the pane may be mid-change; the next tick reads it again */
    }
    await sleep(pollMs);
  }
}

function capturePaneText(screen: string): string {
  return screen.split('\n').slice(-40).join('\n');
}

function markFailed(l: Launched, detail: string, run: TmuxRunner): void {
  l.status = 'failed';
  l.lines = [detail, ...capturePaneLines(l.pane_id, run)].slice(0, CAPTURE_LINES);
  notifyLaunchFailed(l);
}

/**
 * startThread that answers as soon as the pane exists. The launch is on the board at once as
 * 'starting', and the rest (the new shell's wait, typing the command, following the chat's start)
 * goes on behind the reply; a failure there turns the launch into the red card, as one that never
 * started always did.
 */
async function startThreadEarly(input: NewThreadInput, run: TmuxRunner, deps: AsyncDeps): Promise<{ early: StartResult; done: Promise<void> }> {
  const none = Promise.resolve();
  const begun = beginThread(input);
  if (!begun.ok) return { early: begun, done: none };
  const pane = await acquirePaneAutoAsync(input.projectDir, input.lane ?? '', input.prefer ?? '', run, input.exclude ?? [], false);
  if (!pane.ok) return { early: pane, done: none };
  const prompt = promptWithImages(input.prompt, begun.images);
  const where = paneWhere(pane.paneId, run);
  const t = Date.now();
  const l: Launched = { id: begun.id, pane_id: pane.paneId, where, project: path.basename(input.projectDir), projectDir: input.projectDir, agent: input.agent, prompt: prompt.slice(0, 200), at: t, status: 'starting', fullPrompt: prompt, stage: 'shell', stageAt: t };
  recent.push(l);
  const early: StartResult = { ok: true, detail: 'starting' + (pane.split ? ' (split a new pane)' : ''), pane_id: pane.paneId, where, images: begun.images, id: begun.id };
  const done = (async () => {
    try {
      const wait = deps.readyAsync ?? ((id: string) => waitForShellReadyAsync(id, run, { quietMs: pane.fresh ? ASYNC_QUIET_MS : IDLE_QUIET_MS }));
      const ready = await wait(pane.paneId);
      const r = typeLaunch(input, pane, () => ready, prompt, run, deps);
      if (!r.ok) {
        markFailed(l, r.detail, run);
        return;
      }
      setStage(l, 'agent');
      judgeLater(deps, run);
      void watchLaunchStage(l, deps.observe ?? ((id) => observePane(id, run)), { liveByPane: deps.liveByPane });
    } catch (e) {
      markFailed(l, (e as Error).message, run);
    }
  })();
  return { early, done };
}
