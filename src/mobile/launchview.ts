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
}

const rides = (s: string): boolean => s === 'staged' || s === 'partial';
const fileRow = (f: DetailFile): LaunchFile => ({ path: f.path, added: f.added, deleted: f.deleted });
const sum = (fs: LaunchFile[], k: 'added' | 'deleted'): number => fs.reduce((n, f) => n + f[k], 0);

export function launchRepo(d: ShipDetail): LaunchRepo {
  const features: LaunchFeature[] = [];
  for (const c of d.chats) {
    if (!c.staged.length) continue;
    const files = c.staged.map(fileRow);
    const labelled = c.labelSource === 'db' || c.labelSource === 'file';
    features.push({ key: c.key, name: c.label || c.title || 'Untitled chat', labelled, files, added: sum(files, 'added'), deleted: sum(files, 'deleted') });
  }
  const loose = d.unattributed.filter((f) => rides(f.state)).map(fileRow);
  if (loose.length) features.push({ key: '', name: 'Not tied to a chat', labelled: false, files: loose, added: sum(loose, 'added'), deleted: sum(loose, 'deleted') });
  return {
    repo: d.repo,
    name: path.basename(d.repo),
    slug: d.slug,
    base: d.base,
    command: d.command,
    can: d.gate.ok,
    reason: d.gate.reason,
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
