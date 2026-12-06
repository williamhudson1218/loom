import { describe, expect, it } from 'vitest';
import { launchCount, launchRepo } from '../src/mobile/launchview.ts';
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
  });

  it('counts features for the badge', () => {
    const board = (chats: number[], loose: string[]) => ({ next: { chats: chats.map((staged, i) => ({ key: `k${i}`, files: [], staged, unstaged: 0 })), unattributed: loose.map((state) => ({ path: 'p', state })) } }) as unknown as ShipBoard;
    expect(launchCount([])).toBe(0);
    expect(launchCount([board([2, 0, 1], ['untracked']), board([1], ['staged', 'unstaged'])])).toBe(4);
  });
});
