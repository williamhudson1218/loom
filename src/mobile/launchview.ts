import path from 'node:path';
import type { ShipBoard } from '../ships.ts';
import type { ShipDetail, DetailFile } from '../shipview.ts';

// The phone's Launch tab: what the next launch of each ship repo carries, one feature per chat
// with staged work (named by its ship label), as the desktop's Ship window shows it.

export interface LaunchFile {
  path: string;
  added: number;
  deleted: number;
}

export interface LaunchFeature {
  key: string; // the chat, '' for staged files no chat is known to have written
  name: string;
  labelled: boolean;
  files: LaunchFile[];
  added: number;
  deleted: number;
}

export interface LaunchRepo {
  repo: string;
  name: string;
  slug: string;
  base: string;
  command: string;
  can: boolean;
  reason: string;
  confirm: string;
  features: LaunchFeature[];
  files: number;
  added: number;
  deleted: number;
  /** Work that will not ride: chats with only unstaged files, and unstaged files of no known chat. */
  waiting: { chats: number; files: number };
  /** Launches under way (and one just finished), newest first. */
  sessions: LaunchSession[];
}

/** What the phone asked to launch, remembered so the page can show the bundle until it is done. */
export interface LaunchStart {
  startedAt: number;
  where: string;
  features: { key: string; name: string; files: number }[];
  files: string[];
}

export type LaunchStage = 'starting' | 'committing' | 'checks' | 'merged' | 'closed';

export interface LaunchSession {
  id: string;
  stage: LaunchStage;
  startedAt: number;
  pr: { number: number; title: string; url: string } | null;
  /** The chat running the launch, when it is known. */
  chat: string;
  features: { key: string; name: string; files: number }[];
  files: number;
}

export const LAUNCH_DONE_SHOW_MS = 10 * 60_000;
const START_GIVE_UP_MS = 5 * 60_000;
const START_MAX_MS = 3 * 3600_000;

/**
 * The launches to show for a repo: the one the phone started (through starting, committing, the
 * PR's checks and, for ten minutes, merged), then any other open ship/ PR, then a held lock nobody
 * here started. `keep` is false once the phone's own launch has nothing more to show.
 */
export function launchSessions(board: Pick<ShipBoard, 'lock' | 'shipped'>, start: LaunchStart | null, titles: Record<string, string>, now: number): { sessions: LaunchSession[]; keep: boolean } {
  const sessions: LaunchSession[] = [];
  const prs = [...board.shipped].sort((a, b) => b.createdAt - a.createdAt);
  const lockLive = !!board.lock && !board.lock.stale;
  const named = (keys: string[]) => keys.map((key) => ({ key, name: titles[key] || 'A chat', files: 0 }));
  let mine = 0;
  let keep = false;
  if (start) {
    const pr = prs.find((p) => p.createdAt >= start.startedAt - 60_000);
    let stage: LaunchStage = lockLive ? 'committing' : 'starting';
    if (pr) stage = pr.state === 'MERGED' ? 'merged' : pr.state === 'CLOSED' ? 'closed' : 'checks';
    const age = now - start.startedAt;
    keep = pr ? (stage === 'checks' ? age < START_MAX_MS : now - (pr.mergedAt || pr.createdAt) < LAUNCH_DONE_SHOW_MS) : lockLive || age < START_GIVE_UP_MS;
    if (keep) {
      mine = pr?.number ?? -1;
      sessions.push({ id: `start:${start.startedAt}`, stage, startedAt: start.startedAt, pr: pr ? { number: pr.number, title: pr.title, url: pr.url } : null, chat: pr?.runner || board.lock?.holderKey || '', features: start.features, files: start.files.length });
    }
  }
  for (const p of prs) {
    if (p.state !== 'OPEN' || p.number === mine) continue;
    sessions.push({ id: `pr:${p.number}`, stage: 'checks', startedAt: p.createdAt, pr: { number: p.number, title: p.title, url: p.url }, chat: p.runner, features: named(p.members.filter((k) => k !== p.runner)), files: p.files });
  }
  if (lockLive && !sessions.some((s) => s.stage === 'starting' || s.stage === 'committing') && !prs.some((p) => p.state === 'OPEN' && p.createdAt >= board.lock!.acquiredAt - 60_000)) {
    sessions.push({ id: `lock:${board.lock!.acquiredAt}`, stage: 'committing', startedAt: board.lock!.acquiredAt, pr: null, chat: board.lock!.holderKey, features: [], files: board.lock!.batch.length });
  }
  return { sessions, keep };
}

const rides = (s: string): boolean => s === 'staged' || s === 'partial';
const fileRow = (f: DetailFile): LaunchFile => ({ path: f.path, added: f.added, deleted: f.deleted });
const sum = (fs: LaunchFile[], k: 'added' | 'deleted'): number => fs.reduce((n, f) => n + f[k], 0);

export function launchRepo(d: ShipDetail, sessions: LaunchSession[] = [], start: LaunchStart | null = null): LaunchRepo {
  let features: LaunchFeature[] = [];
  for (const c of d.chats) {
    if (!c.staged.length) continue;
    const files = c.staged.map(fileRow);
    const labelled = c.labelSource === 'db' || c.labelSource === 'file';
    features.push({ key: c.key, name: c.label || c.title || 'Untitled chat', labelled, files, added: sum(files, 'added'), deleted: sum(files, 'deleted') });
  }
  const loose = d.unattributed.filter((f) => rides(f.state)).map(fileRow);
  if (loose.length) features.push({ key: '', name: 'Not tied to a chat', labelled: false, files: loose, added: sum(loose, 'added'), deleted: sum(loose, 'deleted') });
  // A launch that has not committed yet still has its files staged: they are in the session's
  // card, not waiting for the next launch, and a second launch cannot start under it.
  const early = sessions.some((s) => s.stage === 'starting' || s.stage === 'committing');
  if (early && start) {
    const gone = new Set(start.files);
    features = features.filter((f) => !f.files.every((x) => gone.has(x.path)));
  }
  const can = d.gate.ok && !early;
  return {
    sessions,
    repo: d.repo,
    name: path.basename(d.repo),
    slug: d.slug,
    base: d.base,
    command: d.command,
    can,
    reason: d.gate.ok && early ? 'A launch is already in progress.' : d.gate.reason,
    confirm: d.confirm,
    features,
    files: d.totals.staged,
    added: d.totals.added,
    deleted: d.totals.deleted,
    waiting: { chats: d.notStaged.chats.length, files: d.notStaged.chats.reduce((n, c) => n + c.unstaged.length, 0) + d.notStaged.unknown.length },
  };
}

/** Features waiting to launch across the ship repos, for the tab's badge: chats with staged files, plus one per repo for staged files of no chat. */
export function launchCount(boards: ShipBoard[]): number {
  let n = 0;
  for (const b of boards) {
    n += b.next.chats.filter((c) => c.staged > 0).length;
    if (b.next.unattributed.some((f) => rides(f.state))) n += 1;
  }
  return n;
}
