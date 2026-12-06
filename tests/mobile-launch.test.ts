import { describe, expect, it } from 'vitest';
import { launchCount, launchRepo, launchSessions, LAUNCH_DONE_SHOW_MS, type LaunchStart } from '../src/mobile/launchview.ts';
import type { ShipDetail } from '../src/shipview.ts';
import type { ShipBoard } from '../src/ships.ts';

const file = (path: string, state: 'staged' | 'unstaged' | 'partial' | 'untracked', added = 1, deleted = 0) => ({ path, state, added, deleted, binary: false });

describe('the phone Launch tab', () => {
  it('lists one feature per chat with staged work, named by its label, plus staged files of no chat', () => {
    const d = {
      repo: '/work/app',
      slug: 'acme/app',
      base: 'main',
      command: '/launch',
      labelRequired: false,
      onMain: true,
      generatedAt: 0,
      totals: { staged: 4, added: 30, deleted: 4, unstaged: 3 },
      lock: null,
      chats: [
        { key: 'claude:a', title: 'Fix rollup', label: 'NE 501N rollup', labelSource: 'db', staged: [file('src/a.ts', 'staged', 10, 2), file('src/b.ts', 'partial', 5, 1)], unstaged: [file('src/b.ts', 'unstaged')] },
        { key: 'claude:b', title: 'Outbox polish', label: '', labelSource: 'none', staged: [file('src/c.ts', 'staged', 12, 1)], unstaged: [] },
      ],
      onlyUnstagedChats: 1,
      unattributed: [{ ...file('README.md', 'staged', 3, 0), guess: null }, { ...file('notes.txt', 'untracked'), guess: null }],
      notStaged: { chats: [{ key: 'claude:c', title: 'WIP', label: '', labelSource: 'none', staged: [], unstaged: [file('x.ts', 'unstaged'), file('y.ts', 'unstaged')] }], unknown: [{ ...file('notes.txt', 'untracked'), guess: null }] },
      gate: { ok: true, reason: '' },
      confirm: 'Starts a new Claude session.',
      commands: { plain: '/launch' },
    } as unknown as ShipDetail;
    const r = launchRepo(d);
    expect(r.name).toBe('app');
    expect(r.can).toBe(true);
    expect(r.features.map((f) => [f.key, f.name, f.labelled, f.files.length, f.added, f.deleted])).toEqual([
      ['claude:a', 'NE 501N rollup', true, 2, 15, 3],
      ['claude:b', 'Outbox polish', false, 1, 12, 1],
      ['', 'Not tied to a chat', false, 1, 3, 0],
    ]);
    expect(r.files).toBe(4);
    expect(r.waiting).toEqual({ chats: 1, files: 3 });
    // While its launch has not committed, a bundled feature leaves the list and Launch is off.
    const early = launchRepo(d, [{ id: 'x', stage: 'starting', startedAt: 0, pr: null, chat: '', features: [], files: 2 }], { startedAt: 0, where: '', features: [], files: ['src/a.ts', 'src/b.ts'] });
    expect(early.features.map((f) => f.key)).toEqual(['claude:b', '']);
    expect(early.can).toBe(false);
    expect(early.reason).toBe('A launch is already in progress.');
  });

  it('follows a launch the phone started until it is done', () => {
    const T = 1_000_000_000;
    const start: LaunchStart = { startedAt: T, where: 'loom-x', features: [{ key: 'claude:a', name: 'NE 501N rollup', files: 2 }], files: ['src/a.ts', 'src/b.ts'] };
    const lock = (stale = false) => ({ sessionId: 's', pane: '', acquiredAt: T + 5000, stale, holderKey: 'claude:run', batch: ['src/a.ts'] });
    const pr = (state: string, o: object = {}) => ({ number: 7, title: 'ship: rollup', url: 'https://github.com/acme/app/pull/7', state, branch: 'ship/x', createdAt: T + 60_000, mergedAt: 0, headAt: T + 60_000, files: 2, members: ['claude:a', 'claude:run'], runner: 'claude:run', ...o });
    const stage = (b: object, now: number) => launchSessions(b as never, start, {}, now);
    expect(stage({ lock: null, shipped: [] }, T + 1000).sessions.map((s) => s.stage)).toEqual(['starting']);
    const c = stage({ lock: lock(), shipped: [] }, T + 10_000);
    expect(c.sessions.map((s) => [s.stage, s.chat, s.features.length, s.files])).toEqual([['committing', 'claude:run', 1, 2]]);
    const k = stage({ lock: lock(true), shipped: [pr('OPEN')] }, T + 30 * 60_000);
    expect(k.sessions.map((s) => [s.stage, s.pr?.number, s.chat])).toEqual([['checks', 7, 'claude:run']]);
    expect(k.keep).toBe(true);
    const merged = pr('MERGED', { mergedAt: T + 40 * 60_000 });
    expect(stage({ lock: null, shipped: [merged] }, T + 41 * 60_000).sessions[0].stage).toBe('merged');
    expect(stage({ lock: null, shipped: [merged] }, T + 40 * 60_000 + LAUNCH_DONE_SHOW_MS + 1)).toEqual({ sessions: [], keep: false });
    // It never started: forgotten after five minutes.
    expect(stage({ lock: null, shipped: [] }, T + 6 * 60_000)).toEqual({ sessions: [], keep: false });
    // An older PR is not this launch.
    expect(stage({ lock: null, shipped: [pr('MERGED', { createdAt: T - 3600_000 })] }, T + 1000).sessions[0].stage).toBe('starting');
  });

  it('shows launches started elsewhere from the ship PR or the lock', () => {
    const T = 1_000_000_000;
    const open = { number: 9, title: 'ship: outbox', url: 'u', state: 'OPEN', branch: 'ship/y', createdAt: T, mergedAt: 0, headAt: T, files: 3, members: ['claude:b', 'claude:run'], runner: 'claude:run' };
    const a = launchSessions({ lock: null, shipped: [open] } as never, null, { 'claude:b': 'Outbox polish' }, T + 5000);
    expect(a.sessions.map((s) => [s.id, s.stage, s.features, s.files])).toEqual([['pr:9', 'checks', [{ key: 'claude:b', name: 'Outbox polish', files: 0 }], 3]]);
    const lock = { sessionId: 's', pane: '', acquiredAt: T, stale: false, holderKey: 'claude:run', batch: ['a', 'b'] };
    expect(launchSessions({ lock, shipped: [] } as never, null, {}, T + 5000).sessions.map((s) => [s.stage, s.chat, s.files])).toEqual([['committing', 'claude:run', 2]]);
    expect(launchSessions({ lock: { ...lock, stale: true }, shipped: [] } as never, null, {}, T + 5000).sessions).toEqual([]);
  });

  it('counts features for the badge', () => {
    const board = (chats: number[], loose: string[]) => ({ next: { chats: chats.map((staged, i) => ({ key: `k${i}`, files: [], staged, unstaged: 0 })), unattributed: loose.map((state) => ({ path: 'p', state })) } }) as unknown as ShipBoard;
    expect(launchCount([])).toBe(0);
    expect(launchCount([board([2, 0, 1], ['untracked']), board([1], ['staged', 'unstaged'])])).toBe(4);
  });
});
