import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AsyncGitRunner } from './git.ts';
import type { LaunchStage } from './launchstage.ts';
import { safeRepoPath } from './shipdetail.ts';
import type { ShipDetail } from './shipview.ts';
import type { Agent } from './types.ts';

// Settling the Launch modal's "Not staged" files: ask the chat that owns them,
// hand unowned ones to the orchestrator, stage one path, or discard one path
// (untracked to the Trash, tracked after saving its diff as a patch). Every act
// is checked against the modal's current list, so a stale page or a crafted
// request cannot touch a path Loom does not show as unstaged right now.

/* ------------------------------------------------------------ the listed set */

export interface ListedFile {
  path: string;
  state: string; // 'unstaged' | 'untracked'
  owner: string | null; // chat key that claims it, null in Unknown owner
  guess: string | null; // the chat whose transcript last edited it, when unowned
}

/** Every path the modal lists under Not staged, with its owner. */
export function listedUnstaged(d: Pick<ShipDetail, 'notStaged'>): Map<string, ListedFile> {
  const out = new Map<string, ListedFile>();
  for (const c of d.notStaged.chats) for (const f of c.unstaged) out.set(f.path, { path: f.path, state: f.state, owner: c.key, guess: null });
  for (const f of d.notStaged.unknown) out.set(f.path, { path: f.path, state: f.state, owner: null, guess: f.guess?.key ?? null });
  return out;
}

/**
 * The absolute path of `p` inside `repo`, or null when it could leave the repo: an absolute or
 * dotdot path, an option-looking path, anything under .git, or a parent directory that is a
 * symlink pointing outside the checkout.
 */
export function resolveInRepo(repo: string, p: string): string | null {
  if (!safeRepoPath(p) || p.includes('\\')) return null;
  if (p.split('/')[0] === '.git') return null;
  const root = path.resolve(repo);
  const abs = path.resolve(root, p);
  if (!abs.startsWith(root + path.sep)) return null;
  let rootReal = root;
  try {
    rootReal = fs.realpathSync(root);
  } catch {
    return null;
  }
  // The nearest existing parent must resolve inside the repo (a deleted file's folder may be gone too).
  let dir = path.dirname(abs);
  while (dir.length > root.length && !fs.existsSync(dir)) dir = path.dirname(dir);
  try {
    const real = fs.realpathSync(dir);
    if (real !== rootReal && !real.startsWith(rootReal + path.sep)) return null;
  } catch {
    return null;
  }
  return abs;
}

/* ------------------------------------------------------------ row status */

export type SettleKind = 'asked' | 'queued' | 'resuming' | 'orch' | 'staged' | 'discarded' | 'failed';
export interface SettleStatus {
  kind: SettleKind;
  text: string;
  at: number;
  where?: string; // discard: where the file or its patch went
}

const STATUS_TTL_MS = 24 * 3_600_000;
const status = new Map<string, Map<string, SettleStatus>>();

export function setSettleStatus(repo: string, paths: string[], s: SettleStatus): void {
  let m = status.get(repo);
  if (!m) status.set(repo, (m = new Map()));
  for (const p of paths) m.set(p, s);
}

/** What was last done per path in this repo, for the rows. Old entries drop off. */
export function settleStatus(repo: string, now: number = Date.now()): Record<string, SettleStatus> {
  const m = status.get(repo);
  if (!m) return {};
  const out: Record<string, SettleStatus> = {};
  for (const [p, s] of m) {
    if (now - s.at > STATUS_TTL_MS) m.delete(p);
    else out[p] = s;
  }
  return out;
}

export function clearSettleStatus(): void {
  status.clear();
}

/* ------------------------------------------------------------ prompts */

export const SETTLE_PREFIX = '[from Loom › Launch]';
export const LABEL_CMD = 'loom ship-label';

const list = (paths: string[]): string => paths.map((p) => '`' + p + '`').join(', ');

/** What the owning chat is asked. One line: the pane gets it typed in. */
export function ownerPrompt(repoName: string, paths: string[]): string {
  const one = paths.length === 1;
  return (
    `${SETTLE_PREFIX} ${one ? 'This file' : 'These files'} in ${repoName} ${one ? 'is' : 'are'} changed but not staged, and Loom thinks ${one ? 'it is' : 'they are'} yours: ${list(paths)}. ` +
    `Please settle ${one ? 'it' : 'each one'}. If the work is done (or nearly, then finish it), stage only that path with \`git add -- <path>\` and run \`${LABEL_CMD} "<what this is>"\`. ` +
    `If you should not keep the change, revert your own change to that file and say so. Do not commit.`
  );
}

export interface OrchFileFacts {
  path: string;
  status: string; // git status --porcelain line
  stat: string; // diff stat, or "new file, N lines"
  commits: string[]; // last commits that touched it
  chat: string; // the chat that recently edited it, when Loom can tell
}

/** What the orchestrator is asked about files no chat claims. One line, like any relay. */
export function orchestratorPrompt(repo: string, files: OrchFileFacts[]): string {
  const facts = files
    .map((f) => {
      const parts = [`\`${f.path}\``, `status: ${f.status || 'unknown'}`, `change: ${f.stat || 'unknown'}`];
      parts.push(`last commits: ${f.commits.length ? f.commits.join('; ') : 'none'}`);
      if (f.chat) parts.push(`recently edited by chat ${f.chat}`);
      return parts.join(', ');
    })
    .join(' | ');
  return (
    `${SETTLE_PREFIX} ${files.length === 1 ? 'A file' : files.length + ' files'} in ${repo} ${files.length === 1 ? 'is' : 'are'} changed but not staged, and no chat claims ${files.length === 1 ? 'it' : 'them'}: ${facts}. ` +
    `Work out what each one is, then do one of three things: assign it to the chat it belongs to and ask that chat to settle it (finish it, \`git add -- <path>\` only that path and run \`${LABEL_CMD} "<what this is>"\`, or revert its own change and say so, never commit); ` +
    `stage it yourself with \`git add -- <path>\` if it is clearly finished and belongs in the batch; or raise a needs_you item for the user. Never discard, revert or delete anything yourself.`
  );
}

/* ------------------------------------------------------------ deps */

export interface SettleDeps {
  isShipRepo: (repo: string) => boolean;
  /** The modal's detail as it is right now (gatherShipDetail). */
  detail: (repo: string) => Promise<Pick<ShipDetail, 'notStaged'>>;
  /** Git that may write (add, restore). Argument arrays only. */
  git: AsyncGitRunner;
  /** Move one absolute path to the Trash. */
  trash: (abs: string) => Promise<void>;
  discardDir: string;
  /** Live chats by key (agent:session_id) with their pane and pane name. */
  live: () => Record<string, { agent: Agent; session_id: string; pane_id: string; name?: string }>;
  /** A chat's display name for the row when it is not live. */
  chatName: (key: string) => string;
  /** The pane the user is looking at (never typed into; the message is queued instead). */
  focused: () => string | null;
  send: (paneId: string, text: string, agent: Agent) => { ok: boolean; detail: string };
  /** Queue a message for a pane the user is viewing; it goes out once they leave it. */
  queue: (agent: Agent, sid: string, label: string, text: string) => void;
  /** Resume an ended chat in a pane with no prompt; returns the pane. */
  resume: (sid: string) => Promise<{ ok: boolean; detail: string; paneId?: string }>;
  /** The launch stage of a pane (newthread.paneStage). */
  stage: (paneId: string) => Promise<LaunchStage>;
  /** The orchestrator's session id when it is on. */
  orchSid: () => string | null;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  readyPollMs?: number;
  readyMaxMs?: number;
}

/* ------------------------------------------------------------ delivery */

type Delivered = { ok: true; queued: boolean; label: string } | { ok: false; detail: string };

function sendOrQueue(d: SettleDeps, agent: Agent, sid: string, paneId: string, label: string, text: string): Delivered {
  if (d.focused() === paneId) {
    d.queue(agent, sid, label, text);
    return { ok: true, queued: true, label };
  }
  const r = d.send(paneId, text, agent);
  return r.ok ? { ok: true, queued: false, label } : { ok: false, detail: r.detail };
}

const splitKey = (key: string): { agent: Agent; sid: string } => {
  const i = key.indexOf(':');
  return { agent: key.slice(0, i) as Agent, sid: key.slice(i + 1) };
};

/** Wait until a resumed chat can take input. Resolves the last stage seen. */
export async function waitReady(d: SettleDeps, paneId: string): Promise<LaunchStage | 'timeout'> {
  const step = d.readyPollMs ?? 500, max = d.readyMaxMs ?? 120_000;
  for (let waited = 0; waited < max; waited += step) {
    await d.sleep(step);
    let s: LaunchStage;
    try {
      s = await d.stage(paneId);
    } catch {
      continue;
    }
    if (s === 'ready' || s === 'started' || s === 'question') return s;
  }
  return 'timeout';
}

/* ------------------------------------------------------------ the acts */

export type SettleAction = 'ask' | 'orch' | 'stage' | 'discard';
export type SettleResult = { status: number; body: { ok: boolean; detail: string; where?: string; pending?: Promise<void> } };

const fail = (status: number, detail: string): SettleResult => ({ status, body: { ok: false, detail } });

const tildify = (p: string): string => {
  const h = os.homedir();
  return p === h || p.startsWith(h + path.sep) ? '~' + p.slice(h.length) : p;
};

export async function settle(d: SettleDeps, input: { repo: string; action: string; paths: unknown; key?: unknown }): Promise<SettleResult> {
  const { repo, action } = input;
  if (!d.isShipRepo(repo)) return fail(404, 'unknown repo');
  if (!['ask', 'orch', 'stage', 'discard'].includes(action)) return fail(400, 'unknown action');
  const paths = Array.isArray(input.paths) ? input.paths.filter((p): p is string => typeof p === 'string') : [];
  if (!paths.length || paths.length !== (input.paths as unknown[]).length) return fail(400, 'paths are required');
  if (paths.length > 200) return fail(400, 'too many paths');
  for (const p of paths) if (!resolveInRepo(repo, p)) return fail(400, `bad path: ${p}`);
  const listed = listedUnstaged(await d.detail(repo));
  for (const p of paths) if (!listed.has(p)) return fail(409, `${p} is not listed as unstaged any more; refresh`);
  const files = paths.map((p) => listed.get(p)!);
  if ((action === 'stage' || action === 'discard') && paths.length !== 1) return fail(400, 'one path at a time');

  if (action === 'stage') return stageOne(d, repo, files[0]);
  if (action === 'discard') return discardOne(d, repo, files[0]);
  if (action === 'ask') {
    const key = typeof input.key === 'string' ? input.key : '';
    if (!key || files.some((f) => f.owner !== key)) return fail(409, 'those files are not all claimed by that chat');
    return askOwner(d, repo, key, paths);
  }
  if (files.some((f) => f.owner)) return fail(409, 'only files no chat claims go to the orchestrator');
  return toOrchestrator(d, repo, files);
}

async function stageOne(d: SettleDeps, repo: string, f: ListedFile): Promise<SettleResult> {
  try {
    await d.git(['add', '--', f.path], repo);
  } catch (e) {
    return fail(500, 'git add failed: ' + (e as Error).message.split('\n')[0]);
  }
  setSettleStatus(repo, [f.path], { kind: 'staged', text: 'Staged', at: d.now() });
  return { status: 200, body: { ok: true, detail: `staged ${f.path}` } };
}

/** A file name for a discarded diff: when, then the path made safe. */
export function patchName(p: string, now: number): string {
  const t = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
  return `${t}-${p.replace(/[^A-Za-z0-9._-]+/g, '_').slice(-120)}.patch`;
}

async function discardOne(d: SettleDeps, repo: string, f: ListedFile): Promise<SettleResult> {
  const abs = resolveInRepo(repo, f.path)!;
  if (f.state === 'untracked') {
    try {
      fs.lstatSync(abs);
    } catch {
      return fail(409, `${f.path} is gone already`);
    }
    try {
      await d.trash(abs);
    } catch (e) {
      return fail(500, 'could not move it to the Trash: ' + (e as Error).message.split('\n')[0]);
    }
    const where = 'the Trash';
    setSettleStatus(repo, [f.path], { kind: 'discarded', text: 'Moved to the Trash', at: d.now(), where });
    return { status: 200, body: { ok: true, detail: `moved ${f.path} to the Trash`, where } };
  }
  let diff: string;
  try {
    diff = await d.git(['--no-pager', 'diff', '--binary', '--no-color', '--no-ext-diff', '--no-renames', '--', f.path], repo);
  } catch (e) {
    return fail(500, 'could not read its diff: ' + (e as Error).message.split('\n')[0]);
  }
  if (!diff.trim()) return fail(409, `${f.path} has no unstaged change to discard`);
  const now = d.now();
  const file = path.join(d.discardDir, patchName(f.path, now));
  try {
    fs.mkdirSync(d.discardDir, { recursive: true, mode: 0o700 });
    const head = `# Discarded by Loom from ${repo} at ${new Date(now).toISOString()}\n# Restore: cd <repo> && git apply <this file>\n`;
    fs.writeFileSync(file, head + diff, { mode: 0o600, flag: 'wx' });
  } catch (e) {
    return fail(500, 'could not save the patch, nothing was discarded: ' + (e as Error).message);
  }
  try {
    await d.git(['restore', '--worktree', '--', f.path], repo);
  } catch (e) {
    return fail(500, `git restore failed (the patch is saved at ${tildify(file)}): ` + (e as Error).message.split('\n')[0]);
  }
  const where = tildify(file);
  setSettleStatus(repo, [f.path], { kind: 'discarded', text: 'Reverted, patch saved', at: now, where });
  return { status: 200, body: { ok: true, detail: `reverted ${f.path}; its diff is saved at ${where}`, where } };
}

function askOwner(d: SettleDeps, repo: string, key: string, paths: string[]): SettleResult {
  const { agent, sid } = splitKey(key);
  const prompt = ownerPrompt(path.basename(repo), paths);
  const L = d.live()[key];
  if (L) {
    const label = L.name ? '@' + L.name : d.chatName(key);
    const r = sendOrQueue(d, agent, sid, L.pane_id, label, prompt);
    if (!r.ok) {
      setSettleStatus(repo, paths, { kind: 'failed', text: 'Ask failed: ' + r.detail, at: d.now() });
      return fail(502, r.detail);
    }
    setSettleStatus(repo, paths, { kind: r.queued ? 'queued' : 'asked', text: r.queued ? `Queued for ${label} (open now)` : `Asked ${label}`, at: d.now() });
    return { status: 200, body: { ok: true, detail: r.queued ? `${label} is open; it goes out when you leave it` : `asked ${label}` } };
  }
  const name = d.chatName(key);
  setSettleStatus(repo, paths, { kind: 'resuming', text: `Resuming ${name}…`, at: d.now() });
  const pending = (async () => {
    const r = await d.resume(sid);
    if (!r.ok || !r.paneId) {
      setSettleStatus(repo, paths, { kind: 'failed', text: 'Resume failed: ' + r.detail, at: d.now() });
      return;
    }
    const s = await waitReady(d, r.paneId);
    if (s === 'question' || s === 'timeout') {
      setSettleStatus(repo, paths, { kind: 'failed', text: s === 'question' ? `${name} is waiting on a question in its pane` : `${name} did not come up in time`, at: d.now() });
      return;
    }
    const L2 = d.live()[key];
    const label = L2?.name ? '@' + L2.name : name;
    const sent = sendOrQueue(d, agent, sid, r.paneId, label, prompt);
    setSettleStatus(
      repo,
      paths,
      sent.ok
        ? { kind: sent.queued ? 'queued' : 'asked', text: sent.queued ? `Queued for ${label} (open now)` : `Asked ${label}`, at: d.now() }
        : { kind: 'failed', text: 'Ask failed: ' + sent.detail, at: d.now() },
    );
  })().catch((e) => setSettleStatus(repo, paths, { kind: 'failed', text: 'Resume failed: ' + (e as Error).message, at: d.now() }));
  return { status: 202, body: { ok: true, detail: `resuming ${name}, then asking it`, pending } };
}

async function q(git: AsyncGitRunner, args: string[], cwd: string): Promise<string> {
  try {
    return await git(args, cwd);
  } catch {
    return '';
  }
}

/** The facts the orchestrator gets per file: status, change size, last commits, the chat that last edited it. */
export async function orchFacts(d: SettleDeps, repo: string, f: ListedFile): Promise<OrchFileFacts> {
  const [st, stat, log] = await Promise.all([
    q(d.git, ['status', '--porcelain=v1', '--untracked-files=all', '--', f.path], repo),
    f.state === 'untracked' ? Promise.resolve('') : q(d.git, ['--no-pager', 'diff', '--no-color', '--no-ext-diff', '--shortstat', '--', f.path], repo),
    q(d.git, ['--no-pager', 'log', '-n', '3', '--format=%h %cs %s', '--', f.path], repo),
  ]);
  let change = stat.trim().replace(/^1 file changed,\s*/, '');
  if (f.state === 'untracked') {
    try {
      const abs = resolveInRepo(repo, f.path)!;
      const s = fs.statSync(abs);
      change = s.isFile() && s.size < 2_000_000 ? `new file, ${fs.readFileSync(abs, 'utf-8').split('\n').length} lines` : 'new file';
    } catch {
      change = 'new file';
    }
  }
  const L = f.guess ? d.live()[f.guess] : undefined;
  return {
    path: f.path,
    status: st.trim().split('\n')[0] ?? '',
    stat: change,
    commits: log.trim() ? log.trim().split('\n').map((l) => l.slice(0, 100)) : [],
    chat: f.guess ? (L?.name ? '@' + L.name : d.chatName(f.guess)) : '',
  };
}

async function toOrchestrator(d: SettleDeps, repo: string, files: ListedFile[]): Promise<SettleResult> {
  const sid = d.orchSid();
  const L = sid ? d.live()['claude:' + sid] : undefined;
  if (!sid || !L) return fail(409, 'the orchestrator is not running; turn it on in Settings › Orchestrator');
  const facts = await Promise.all(files.map((f) => orchFacts(d, repo, f)));
  const paths = files.map((f) => f.path);
  const r = sendOrQueue(d, 'claude', sid, L.pane_id, 'orchestrator', orchestratorPrompt(repo, facts));
  if (!r.ok) {
    setSettleStatus(repo, paths, { kind: 'failed', text: 'Send failed: ' + r.detail, at: d.now() });
    return fail(502, r.detail);
  }
  setSettleStatus(repo, paths, { kind: 'orch', text: r.queued ? 'Queued for the orchestrator (open now)' : 'Sent to orchestrator', at: d.now() });
  return { status: 200, body: { ok: true, detail: r.queued ? 'the orchestrator is open; it goes out when you leave it' : 'sent to the orchestrator' } };
}
