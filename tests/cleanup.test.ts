import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { addLog, classify, dueLeftovers, findUnits, flagReason, GRACE_MS, isLeftover, killUnits, parseEnvMarks, parseProcs, progName, readLog, type EnvMark, type Proc, type World } from '../src/cleanup.ts';

const CFT = '/x/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing --headless=new';
const SID = '11111111-2222-3333-4444-555555555555';
const p = (pid: number, ppid: number, cmd: string, over: Partial<Proc> = {}): Proc => ({ pid, ppid, cmd, mb: 100, ageS: 3600, start: `s${pid}`, ...over });
const mark = (pane: string, over: Partial<EnvMark> = {}): EnvMark => ({ pane, serverPid: 100, ...over });
const world = (procs: Proc[], marks: [number, EnvMark][], over: Partial<World> = {}): World => ({
  procs: [p(100, 1, '/opt/homebrew/bin/tmux new-session -d'), ...procs],
  marks: new Map(marks),
  panes: new Set(['%1']),
  serverPid: 100,
  openSessions: new Map(),
  protect: [],
  ...over,
});
const ids = (w: World) => findUnits(w).filter(isLeftover).map((u) => u.root.pid);

describe('reading ps', () => {
  it('parses a row, spaces in the command included', () => {
    expect(parseProcs('  42     1 204800 01-02:00:00 Mon Dec 14 20:47:32 2026     node a b  c\njunk')).toEqual([
      { pid: 42, ppid: 1, mb: 200, ageS: 93600, start: 'Mon Dec 14 20:47:32 2026', cmd: 'node a b  c' },
    ]);
  });

  it('takes the environment, not an argument that looks like it', () => {
    const m = parseEnvMarks(` 7 sh -c TMUX_PANE=%9 x TMUX_PANE=%9 y SECRET=abc TMUX=/tmp/t/default,100,0 TMUX_PANE=%3 CLAUDE_CODE_SESSION_ID=${SID} PWD=/a/b`);
    expect(m.get(7)).toEqual({ pane: '%3', serverPid: 100, session: SID, dir: '/a/b' });
    expect(parseEnvMarks(' 8 node x PWD=/a').size).toBe(0);
  });
});

describe('classify', () => {
  it.each([
    [CFT, 'browser'],
    ['/x/bin/agent-browser-darwin-arm64', 'browser'],
    ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless', 'browser'],
    ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', null],
    ['/bin/zsh -c agent-browser open x', 'shell'],
    ['-zsh', 'shell'],
    ['next-server (v16.4.6)', 'dev'],
    ['npm exec next dev --turbo -p 3000', 'dev'],
    ['node /opt/homebrew/bin/yarn.js dev', 'dev'],
    ['node /r/node_modules/.bin/jest a', 'test'],
    ['npm exec @playwright/mcp@latest --headless', 'mcp'],
    ['node server.js', 'node'],
    ['claude --resume x', 'agent'],
    ['/opt/homebrew/opt/postgresql@17/bin/postgres -D /x', 'protected'],
    ['/Applications/Loom.app/Contents/MacOS/Loom', 'protected'],
    ['ssh -N host', 'protected'],
    ['python3 train.py', null],
  ])('%s is %s', (cmd, kind) => expect(classify(cmd)).toBe(kind));

  it('names a program inside an app path with spaces', () => expect(progName(CFT)).toBe('Google Chrome for Testing'));
});

describe('leftovers', () => {
  it('finds a detached browser whose pane is gone, with its whole tree', () => {
    const w = world([p(10, 1, '/x/agent-browser-darwin-arm64'), p(11, 10, CFT)], [[10, mark('%9')], [11, mark('%9')]]);
    const [u] = findUnits(w);
    expect(u).toMatchObject({ kind: 'browser', owner: 'gone', mb: 200 });
    expect(u.procs.map((x) => x.pid)).toEqual([10, 11]);
    expect(ids(w)).toEqual([10]);
  });

  it('leaves it when the pane, or the chat in another pane, is open', () => {
    expect(ids(world([p(10, 1, CFT)], [[10, mark('%1')]]))).toEqual([]);
    expect(ids(world([p(10, 1, CFT)], [[10, mark('%9', { session: SID })]], { openSessions: new Map([[SID, '%1']]) }))).toEqual([]);
  });

  it('leaves a tree when any process in it belongs to an open pane', () => {
    expect(ids(world([p(10, 1, 'node a'), p(11, 10, 'node b')], [[10, mark('%9')], [11, mark('%1')]]))).toEqual([]);
  });

  it('never judges what names no pane', () => {
    expect(ids(world([p(10, 1, 'node daemon.js')], []))).toEqual([]);
  });

  it('another live tmux server is unknown; a dead one is gone', () => {
    const other = mark('%1', { serverPid: 500 });
    expect(ids(world([p(500, 1, 'tmux -L other'), p(10, 1, CFT)], [[10, other]]))).toEqual([]);
    expect(ids(world([p(10, 1, CFT)], [[10, other]]))).toEqual([10]);
  });

  it('never touches a tree holding an agent, a database, a tunnel or a protected text', () => {
    for (const child of ['claude -p x', 'postgres -D /x', 'session-manager-plugin {}'])
      expect(findUnits(world([p(10, 1, 'node a'), p(11, 10, child)], [[10, mark('%9')]])), child).toEqual([]);
    expect(findUnits(world([p(10, 1, 'node /r/keep-me.ts')], [[10, mark('%9')]], { protect: ['keep-me'] }))).toEqual([]);
  });

  it('finds nothing when tmux could not be read', () => {
    const w = world([p(10, 1, CFT)], [[10, mark('%9')]]);
    expect(findUnits({ ...w, panes: new Set() })).toEqual([]);
    expect(findUnits({ ...w, serverPid: 0 })).toEqual([]);
  });

  it('ignores the prompt helpers every open shell has', () => {
    expect(findUnits(world([p(10, 1, '-zsh'), p(11, 10, '/x/gitstatusd-darwin-arm64 -G')], [[11, mark('%9')]]))).toEqual([]);
  });

  it('waits out the grace period, and starts over if the pane comes back', () => {
    const gone = findUnits(world([p(10, 1, CFT)], [[10, mark('%9')]]));
    const seen = new Map<string, number>();
    expect(dueLeftovers(gone, seen, 1000)).toEqual([]);
    expect(dueLeftovers(gone, seen, 1000 + GRACE_MS)).toHaveLength(1);
    dueLeftovers([], seen, 2000 + GRACE_MS);
    expect(dueLeftovers(gone, seen, 3000 + GRACE_MS)).toEqual([]);
    expect(findUnits(world([p(10, 1, CFT, { ageS: 60 })], [[10, mark('%9')]])).filter(isLeftover)).toEqual([]);
  });
});

describe('flags', () => {
  const one = (w: World) => findUnits(w).map(flagReason);
  it('flags a heavy process in an open pane and an old detached server', () => {
    expect(one(world([p(20, 100, '-zsh'), p(21, 20, 'claude'), p(22, 21, 'next-server (v1)', { mb: 2048 })], [[22, mark('%1')]]))).toEqual(['Using 2.0 GB']);
    expect(one(world([p(10, 1, 'node s.js', { mb: 700, ageS: 8 * 86400 })], [[10, mark('%1')]]))).toEqual(['Running for 8d']);
  });
  it('does not flag small, young or abandoned ones', () => {
    expect(one(world([p(10, 1, 'node s.js', { mb: 700 })], [[10, mark('%1')]]))).toEqual([null]);
    expect(one(world([p(10, 1, 'node s.js', { mb: 5000 })], [[10, mark('%9')]]))).toEqual([null]);
  });
});

describe('killing', () => {
  const units = findUnits(world([p(10, 1, CFT), p(11, 10, CFT)], [[10, mark('%9')]]));
  const run = async (reads: Proc[][]) => {
    const sent: string[] = [];
    let i = 0;
    const done = await killUnits(units, { signal: (pid, s) => void sent.push(`${s} ${pid}`), procs: async () => reads[Math.min(i++, reads.length - 1)], wait: async () => {} });
    return { sent, done: done.length };
  };
  const both = [p(10, 1, CFT), p(11, 10, CFT)];

  it('asks first, then forces only what stayed', async () => {
    expect(await run([both, [both[1]], []])).toEqual({ sent: ['SIGTERM 10', 'SIGTERM 11', 'SIGKILL 11'], done: 1 });
  });
  it('never signals a pid that was reused', async () => {
    expect(await run([[p(10, 1, 'other', { start: 'later' })]])).toEqual({ sent: [], done: 1 });
  });
  it('reports a tree that would not die as not ended', async () => {
    expect((await run([both])).done).toBe(0);
  });
});

it('keeps the newest 50 runs in the log', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'loom-cleanup-')), 'log.json');
  expect(readLog(f)).toEqual([]);
  for (let at = 1; at <= 60; at++) addLog({ at, by: 'schedule', mb: 1, items: [] }, f);
  expect(readLog(f)).toHaveLength(50);
  expect(readLog(f)[0].at).toBe(60);
});
