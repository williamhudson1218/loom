import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { restore } from '../src/restore.ts';
import { sessionsToRestore } from '../src/autorestore.ts';
import { chatCount, holdAfterGap, latestArchive, LAYOUT_HOLD_MS, markRestored, readLayout, saveLayout, SNAPSHOT_GAP_MS, type Layout, type PaneSnap } from '../src/snapshot.ts';
import { restoreSource } from '../src/cli.ts';

// Synthetic stand-ins for a real crash: a workspace whose chats live one per
// window in loom-managed, beside work sessions of shells with the odd chat, and
// the capture taken after the reboot, when only the orchestrator was back.
const chat = (sid: string, name?: string): PaneSnap => ({
  pane_index: '0', cwd: '/work', command: 'claude', full_command: '', title: '', kind: 'claude', session_id: sid, ...(name ? { name } : {}),
});
const shell = (i: string): PaneSnap => ({ pane_index: i, cwd: '/work', command: 'zsh', full_command: '', title: '', kind: 'shell' });

const T0 = 1_000_000_000;
const preCrash: Layout = {
  taken_at: T0,
  sessions: [
    {
      name: 'loom-managed',
      windows: ['a', 'b', 'c', 'd', 'e'].map((x, i) => ({ window_index: String(i + 1), window_layout: 'abcd,250x60,0,0,1', panes: [chat(`chat-${x}`, `name-${x}`)] })),
    },
    {
      name: 'loom-work-2',
      windows: [{ window_index: '1', window_layout: 'ffff,250x60,0,0{125x60,0,0,2,124x60,126,0,3}', panes: [shell('0'), { ...chat('chat-f'), pane_index: '1' }] }],
    },
    { name: 'loom-work-3', windows: [{ window_index: '1', window_layout: '', panes: [shell('0'), shell('1')] }] },
  ],
};
const postCrash: Layout = {
  taken_at: T0 + 30 * 60_000,
  sessions: [{ name: 'loom-managed', windows: [{ window_index: '1', window_layout: '', panes: [chat('orchestrator-new')] }] }],
};

describe('restore into a session that already exists', () => {
  it('adds back every saved chat that is not running, one window per saved window', () => {
    const r = restore({
      dryRun: true, layout: preCrash, prefix: 'loom-',
      existing: new Set(['loom-managed']), attached: new Set(), liveChats: new Set(['orchestrator-new']),
    });
    expect(r.filled).toEqual(['loom-managed (+5 chats)']);
    expect(r.restored).toEqual(['loom-work-2', 'loom-work-3']);
    const log = r.log.join('\n');
    // Detached new windows in the existing session, never a second new-session for it.
    expect(log.match(/new-window -d -t =loom-managed: /g)?.length).toBe(5);
    expect(log).not.toContain('new-session -d -s loom-managed');
    for (const x of ['a', 'b', 'c', 'd', 'e']) {
      expect(log).toMatch(new RegExp(`claude --resume \\S*chat-${x}`));
      expect(log).toContain(`@name name-${x}`);
    }
  });

  it('does not resume a chat that is already running anywhere', () => {
    const r = restore({
      dryRun: true, layout: preCrash, prefix: 'loom-',
      existing: new Set(['loom-managed', 'loom-work-2', 'loom-work-3']), attached: new Set(),
      liveChats: new Set(['chat-a', 'chat-c', 'chat-f']),
    });
    expect(r.filled).toEqual(['loom-managed (+3 chats)']);
    const log = r.log.join('\n');
    expect(log).not.toContain('chat-a');
    expect(log).not.toContain('chat-c');
    expect(log).not.toContain('chat-f');
    expect(log).toContain('chat-b');
  });

  it('does not re-add plain shells to a session that exists', () => {
    const r = restore({
      dryRun: true, layout: preCrash, prefix: 'loom-',
      existing: new Set(['loom-managed', 'loom-work-2', 'loom-work-3']), attached: new Set(),
      liveChats: new Set(['chat-a', 'chat-b', 'chat-c', 'chat-d', 'chat-e']),
    });
    // loom-work-2 gets only its missing chat back; loom-work-3 (shells only) is left alone.
    expect(r.filled).toEqual(['loom-work-2 (+1 chat)']);
    expect(r.skipped).toEqual(['loom-managed', 'loom-work-3']);
    const log = r.log.join('\n');
    expect(log.match(/new-window/g)?.length).toBe(1);
    expect(log).not.toContain('split-window');
    // A part of a window does not fit the saved geometry, so none is replayed.
    expect(log).not.toContain('ffff,250x60');
  });

  it('leaves a new session pane a shell when its chat already runs elsewhere', () => {
    const r = restore({ dryRun: true, layout: preCrash, prefix: 'loom-', existing: new Set(), attached: new Set(), liveChats: new Set(['chat-f']) });
    expect(r.restored).toContain('loom-work-2');
    expect(r.log.join('\n')).not.toContain('chat-f');
  });
});

describe('sessionsToRestore after the tmux server restarted', () => {
  const live = (...ids: string[]) => () => new Set(ids);

  it('counts a running session that lacks saved chats once the server is younger than the snapshot', () => {
    const running = new Set(['loom-managed']);
    const signals = { serverStartedAt: T0 + 60_000, liveChats: live('orchestrator-new') };
    expect(sessionsToRestore(preCrash, running, 'startup', 'loom-', signals)).toEqual(['loom-managed', 'loom-work-2', 'loom-work-3']);
    // While running, a recreated loom-managed no longer hides that the server died.
    expect(sessionsToRestore(preCrash, running, 'running', 'loom-', signals)).toEqual(['loom-managed', 'loom-work-2', 'loom-work-3']);
  });

  it('does not count a partial session on a server that predates the snapshot (a chat was closed)', () => {
    const running = new Set(['loom-managed', 'loom-work-2', 'loom-work-3']);
    const signals = { serverStartedAt: T0 - 60_000, liveChats: live('chat-a') };
    expect(sessionsToRestore(preCrash, running, 'startup', 'loom-', signals)).toEqual([]);
    expect(sessionsToRestore(preCrash, running, 'running', 'loom-', signals)).toEqual([]);
    expect(sessionsToRestore(preCrash, running, 'startup', 'loom-')).toEqual([]);
  });

  it('leaves a session whose chats are all running', () => {
    const running = new Set(['loom-managed', 'loom-work-2', 'loom-work-3']);
    const signals = { serverStartedAt: T0 + 60_000, liveChats: live('chat-a', 'chat-b', 'chat-c', 'chat-d', 'chat-e', 'chat-f') };
    expect(sessionsToRestore(preCrash, running, 'startup', 'loom-', signals)).toEqual([]);
  });
});

describe('the snapshot hold after a gap', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-hold-'));
    file = path.join(dir, 'layout.json');
    fs.writeFileSync(file, JSON.stringify(preCrash));
  });
  const opts = (extra = {}) => ({ path: file, readWindows: () => [], ...extra });

  it('keeps the pre-crash layout when the first capture after a gap holds far fewer chats', () => {
    expect(chatCount(preCrash)).toBe(6);
    expect(saveLayout(structuredClone(postCrash), postCrash.taken_at, opts())).toBeNull();
    const kept = readLayout(file)!;
    expect(chatCount(kept)).toBe(6);
    expect(kept.held_since).toBe(postCrash.taken_at);
    // It was archived on the way, as before.
    expect(latestArchive(file)).toBe(path.join(dir, 'layouts', `layout-${T0}.json`));
  });

  it('writes once a restore has run since the old snapshot', () => {
    markRestored(postCrash.taken_at - 1000, file);
    expect(saveLayout(structuredClone(postCrash), postCrash.taken_at, opts())).not.toBeNull();
    expect(chatCount(readLayout(file))).toBe(1);
  });

  it('gives up holding after LAYOUT_HOLD_MS (the smaller workspace is real)', () => {
    const held = { ...preCrash, held_since: postCrash.taken_at };
    expect(holdAfterGap(held, postCrash, postCrash.taken_at + LAYOUT_HOLD_MS - 1, 0)).toBe(true);
    expect(holdAfterGap(held, postCrash, postCrash.taken_at + LAYOUT_HOLD_MS, 0)).toBe(false);
  });

  it('never holds on the steady cadence, for a small workspace, or when most chats are back', () => {
    expect(holdAfterGap(preCrash, postCrash, T0 + SNAPSHOT_GAP_MS - 1, 0)).toBe(false);
    const small: Layout = { taken_at: T0, sessions: [{ name: 'loom-x', windows: [{ window_index: '1', window_layout: '', panes: [chat('a'), chat('b')] }] }] };
    const empty: Layout = { taken_at: T0 + SNAPSHOT_GAP_MS, sessions: [{ name: 'loom-x', windows: [] }] };
    expect(holdAfterGap(small, empty, T0 + SNAPSHOT_GAP_MS, 0)).toBe(false);
    const mostBack: Layout = { ...preCrash, taken_at: T0 + SNAPSHOT_GAP_MS, sessions: preCrash.sessions.slice(0, 1) };
    expect(holdAfterGap(preCrash, mostBack, T0 + SNAPSHOT_GAP_MS, 0)).toBe(false);
  });
});

describe('restore source', () => {
  it('reads layout.json by default, --from <file>, or the newest archive', () => {
    const deps = { layoutPath: '/x/layout.json', latest: () => '/x/layouts/layout-2.json' };
    expect(restoreSource([], deps)).toEqual({ file: '/x/layout.json' });
    expect(restoreSource(['--from', '/y/l.json', '--dry-run'], deps)).toEqual({ file: '/y/l.json' });
    expect(restoreSource(['--latest-archive'], deps)).toEqual({ file: '/x/layouts/layout-2.json' });
    expect(restoreSource(['--from'], deps)).toHaveProperty('error');
    expect(restoreSource(['--from', 'a', '--latest-archive'], deps)).toHaveProperty('error');
    expect(restoreSource(['--latest-archive'], { ...deps, latest: () => null })).toHaveProperty('error');
  });

  it('latestArchive picks the newest by its timestamp', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-arch-'));
    fs.mkdirSync(path.join(dir, 'layouts'));
    for (const t of [900, 1000, 99]) fs.writeFileSync(path.join(dir, 'layouts', `layout-${t}.json`), '{}');
    expect(latestArchive(path.join(dir, 'layout.json'))).toBe(path.join(dir, 'layouts', 'layout-1000.json'));
    expect(latestArchive(path.join(dir, 'nope', 'layout.json'))).toBeNull();
  });
});
