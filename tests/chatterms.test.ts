import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chatTermsTick, chatTermsView, closeChatTerm, closeOwnTerm, commandRefusal, readTerm, sendTermKeys, typeCommand, typeIntoNew, foregroundOf, GONE_GRACE_MS, openChatTerm, parkChatTerms, parseTermPanes, readTermPanes, REOPEN_AFTER_MS, runningTerms, syncChatTerms, termRows, typedCommand, type TermPane } from '../src/chatterms.ts';
import { CHAT_EDITS_SCHEMA_SQL } from '../src/schema.ts';
import { CHAT_TERM_SESSION, tmux } from '../src/tmux.ts';
import { isChatSession } from '../src/terminals.ts';

const mem = () => {
  const db = new Database(':memory:');
  db.exec(CHAT_EDITS_SCHEMA_SQL);
  return db;
};
const chat = { agent: 'claude' as const, session_id: 'c1', pane_id: '%1', cwd: '/tmp' };
const liveOf = (session_id: string, pane_id = '%1') => ({ [`claude:${session_id}`]: { agent: 'claude', session_id, pane_id } });

describe('what a terminal is called', () => {
  it('reads a ps line back as it was typed', () => {
    expect(typedCommand('node /opt/homebrew/bin/yarn dev')).toBe('yarn dev');
    expect(typedCommand('node /w/node_modules/.bin/vite --port 3')).toBe('vite --port 3');
    expect(typedCommand('/usr/bin/tail -f x.log')).toBe('tail -f x.log');
    expect(typedCommand('node scripts/seed.js --all')).toBe('node scripts/seed.js --all');
  });
  it('never keeps a character that would run the command when typed back', () => {
    expect(typedCommand('rm -rf x\nrm y\r')).toBe('rm -rf x rm y');
  });
  it('finds the process in front, not a prompt helper the shell keeps around', () => {
    const ps = ' 10 1 -zsh\n 11 10 /x/gitstatusd -s -1\n 12 10 node /opt/bin/yarn dev\n 13 12 node server.js';
    expect(foregroundOf(ps, '10', 'node')).toBe('yarn dev');
    expect(foregroundOf(ps, '99', 'vim')).toBe('vim');
  });
  it('ignores panes that carry no mark, and calls a shell at its prompt idle', () => {
    const l = (id: string, term: string, cur: string) => [id, term, '10', cur, 'zsh', '/w'].join('~|LOOM|~');
    const got = parseTermPanes([l('%1', '', 'node'), l('%2', '4', '-zsh'), l('%3', '5', 'bash')].join('\n'), '');
    expect(got.map((p) => [p.term_id, p.running])).toEqual([[4, false], [5, true]]);
  });
});

describe('terminals follow their chat', () => {
  let db: Database.Database;
  let calls: string[][];
  let n = 0;
  const fake = (args: string[]) => {
    calls.push(args);
    return args[0] === 'new-window' ? `%${++n}` : '';
  };
  const free = () => null;
  const pane = (over: Partial<TermPane> = {}): TermPane => ({ pane_id: '%1', term_id: 1, cwd: '/tmp', running: false, command: '', ...over });
  const sync = (live: object, panes: TermPane[], now: number, gone = new Map<string, number>(), server = '7') =>
    syncChatTerms(db, live as never, panes, { tmux: fake, server, now, gone, refusal: free });
  const killed = () => calls.filter((c) => c[0] === 'kill-pane').map((c) => c[2]);
  beforeEach(() => {
    db = mem();
    calls = [];
    n = 0;
    expect(openChatTerm(db, chat, { tmux: fake, server: () => '7', refusal: free })).toEqual({ ok: true, id: 1 });
    calls = [];
  });

  it('closing the chat stops them; resuming reopens with the command typed but not run', () => {
    parkChatTerms(db, 'claude', 'c1', { tmux: fake, panes: () => [pane({ running: true, command: 'yarn dev', cwd: '/w' })], now: 1000 });
    expect(killed()).toEqual(['%1']);
    calls = [];
    sync(liveOf('c1'), [], 1000 + REOPEN_AFTER_MS - 1); // the closing chat still reads as live
    expect(calls).toEqual([]);
    sync(liveOf('c1', '%50'), [], 1000 + REOPEN_AFTER_MS);
    expect(calls[0]).toEqual(expect.arrayContaining(['new-window', '-c', '/w']));
    expect(calls.filter((c) => c[0] === 'send-keys')).toEqual([['send-keys', '-t', '%2', '-l', 'yarn dev']]);
    expect(termRows(db)[0]).toMatchObject({ pane_id: '%2', chat_pane: '%50' });
    // Never pressed Enter: closing again must not forget the command.
    const idle = pane({ pane_id: '%2', cwd: '/w' });
    sync(liveOf('c1', '%50'), [idle], 1001 + REOPEN_AFTER_MS);
    parkChatTerms(db, 'claude', 'c1', { tmux: fake, panes: () => [idle] });
    expect(termRows(db)[0]).toMatchObject({ pane_id: '', command: 'yarn dev' });
  });

  it('a chat that ends by itself takes idle terminals after a grace, and never a running one', () => {
    const gone = new Map<string, number>();
    sync({}, [pane()], 0, gone);
    sync({}, [pane()], GONE_GRACE_MS - 1, gone);
    expect(killed()).toEqual([]);
    sync({}, [pane({ running: true, command: 'yarn dev' })], GONE_GRACE_MS * 9, gone);
    expect(killed()).toEqual([]);
    sync({}, [pane()], GONE_GRACE_MS * 10, gone);
    expect(killed()).toEqual(['%1']);
  });

  it('one bad liveness read does not start the clock early', () => {
    const gone = new Map<string, number>();
    sync({}, [pane()], 0, gone);
    sync(liveOf('c1'), [pane()], 1000, gone);
    sync({}, [pane()], GONE_GRACE_MS + 500, gone);
    expect(killed()).toEqual([]);
  });

  it('follow the pane when /clear changes the session id', () => {
    sync(liveOf('c2'), [pane()], 0);
    expect(termRows(db)[0].session_id).toBe('c2');
  });

  it('typing exit closes one for good, but a tmux restart keeps it for the resume', () => {
    sync(liveOf('c1'), [], 0, new Map(), '8');
    expect(termRows(db)[0].pane_id).toBe('');
    sync(liveOf('c1'), [], REOPEN_AFTER_MS, new Map(), '8');
    expect(termRows(db)[0]).toMatchObject({ pane_id: '%2', server_pid: '8' });
    sync(liveOf('c1'), [], REOPEN_AFTER_MS + 1, new Map(), '8');
    expect(termRows(db)).toEqual([]);
  });

  it('closing one with something running needs a yes', () => {
    const panes = () => [pane({ running: true, command: 'yarn dev' })];
    expect(closeChatTerm(db, 1, false, { tmux: fake, panes })).toMatchObject({ ok: false, code: 409, running: ['yarn dev'] });
    expect(killed()).toEqual([]);
    expect(closeChatTerm(db, 1, true, { tmux: fake, panes })).toEqual({ ok: true });
    expect(killed()).toEqual(['%1']);
    expect(runningTerms(db, 'claude', 'c1', panes())).toEqual([]);
  });

  it('an agent types only into an idle terminal of its own chat', () => {
    const idle = { tmux: fake, panes: () => [pane()] };
    const busy = { tmux: fake, panes: () => [pane({ running: true, command: 'yarn dev' })] };
    const other = { agent: 'claude', session_id: 'c2' };
    for (const r of [typeCommand(db, other, 1, 'ls', true, idle), readTerm(db, other, 1, 9, idle), sendTermKeys(db, other, 1, ['C-c'], idle), closeOwnTerm(db, other, 1, true, idle)]) {
      expect(r).toMatchObject({ ok: false, code: 404 });
    }
    expect(typeCommand(db, chat, 1, 'ls', true, busy)).toMatchObject({ ok: false, code: 409 });
    expect(calls).toEqual([]);
    expect(typeCommand(db, chat, 1, '-n x', false, idle)).toEqual({ ok: true });
    expect(calls).toEqual([['send-keys', '-t', '%1', 'C-e', 'C-u'], ['send-keys', '-t', '%1', '-l', '--', '-n x']]);
  });

  it('refuses a command that would run part of itself, and anything that is not a key', () => {
    expect(commandRefusal('a\nb')).toMatch(/single line/);
    expect(commandRefusal('  ')).toBeTruthy();
    expect(commandRefusal('a && b | c')).toBeNull();
    const idle = { tmux: fake, panes: () => [pane()] };
    expect(sendTermKeys(db, chat, 1, ['y', 'Enter', 'kill-server'], idle)).toMatchObject({ ok: false, code: 400 });
    expect(calls).toEqual([]);
  });

  it('never kills a pane whose id now belongs to something else', () => {
    parkChatTerms(db, 'claude', 'c1', { tmux: fake, panes: () => [pane({ term_id: 9 })] });
    expect(killed()).toEqual([]);
  });

  it('names an idle one after the shell and shortens a long command', () => {
    const v = (p: TermPane) => chatTermsView(termRows(db), [p], 'zsh')['claude:c1'][0];
    expect(v(pane())).toEqual({ id: 1, pane: '%1', name: 'zsh', running: false });
    expect(v(pane({ running: true, command: 'x'.repeat(60) })).name).toHaveLength(28);
  });
});

describe('against a real tmux', { timeout: 20_000 }, () => {
  const saved = process.env.LOOM_TMUX_SOCKET;
  const savedZ = process.env.ZDOTDIR;
  beforeAll(() => {
    // An empty shell config: the developer's own can take seconds to reach a prompt.
    process.env.ZDOTDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-zdot-'));
    fs.writeFileSync(path.join(process.env.ZDOTDIR, '.zshrc'), '');
    process.env.LOOM_TMUX_SOCKET = `loom-test-${randomBytes(4).toString('hex')}`;
  });
  afterAll(() => {
    try {
      tmux(['kill-server']); // the throwaway socket above, never the user's server
    } catch {
      /* closing the last terminal already ended it */
    } finally {
      fs.rmSync(process.env.ZDOTDIR!, { recursive: true, force: true });
      if (savedZ === undefined) delete process.env.ZDOTDIR;
      else process.env.ZDOTDIR = savedZ;
      if (saved === undefined) delete process.env.LOOM_TMUX_SOCKET;
      else process.env.LOOM_TMUX_SOCKET = saved;
    }
  });
  const until = async (f: () => boolean) => {
    let ok = f();
    for (let i = 0; i < 100 && !ok; i++) {
      await new Promise((r) => setTimeout(r, 50));
      ok = f();
    }
    expect(ok).toBe(true);
  };

  it('opens, sees what is running, and closes', async () => {
    const db = mem();
    const read = () => readTermPanes((a) => tmux(a));
    expect(read()).toEqual([]); // no server at all
    expect(openChatTerm(db, chat, { refusal: () => null })).toEqual({ ok: true, id: 1 });
    expect(openChatTerm(db, chat, { refusal: () => null })).toEqual({ ok: true, id: 2 });
    expect(read().map((p) => p.term_id)).toEqual([1, 2]);
    tmux(['send-keys', '-t', termRows(db)[0].pane_id, 'sleep 300', 'Enter']);
    await until(() => runningTerms(db, 'claude', 'c1').join() === 'sleep 300');
    expect(closeChatTerm(db, 1, false)).toMatchObject({ ok: false, code: 409 });
    expect(closeChatTerm(db, 1, true)).toEqual({ ok: true });
    expect(read().map((p) => p.term_id)).toEqual([2]);
    parkChatTerms(db, 'claude', 'c1');
    expect(read()).toEqual([]);
  });

  // tmux takes its shell from $SHELL when its server starts, so each run gets a server of its own.
  it.each(['/bin/zsh', '/bin/bash'])('fills in without running, replaces what is on the prompt, runs, reads and stops (%s)', async (shell) => {
    const was = { SHELL: process.env.SHELL, LOOM_TMUX_SOCKET: process.env.LOOM_TMUX_SOCKET };
    process.env.SHELL = shell;
    process.env.LOOM_TMUX_SOCKET = `loom-test-${randomBytes(4).toString('hex')}`;
    onTestFinished(() => {
      try {
        tmux(['kill-server']); // this run's throwaway socket
      } catch {
        /* closing its only terminal already ended it */
      }
      for (const [k, v] of Object.entries(was)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    const db = mem();
    expect(openChatTerm(db, chat, { refusal: () => null }).ok).toBe(true);
    typeIntoNew(db, 1, 'echo left-over', false);
    const screen = () => (readTerm(db, chat, 1, 50) as { screen: string }).screen;
    await until(() => /[%$] echo left-over$/.test(screen()));
    expect(typeCommand(db, chat, 1, 'echo out-$((40+2)); sleep 300', true)).toEqual({ ok: true });
    await until(() => /^out-42$/m.test(screen()) && runningTerms(db, 'claude', 'c1').length === 1);
    expect(screen()).not.toMatch(/^left-over/m);
    expect(typeCommand(db, chat, 1, 'ls', true)).toMatchObject({ ok: false, code: 409 });
    expect(sendTermKeys(db, chat, 1, ['C-c'])).toEqual({ ok: true });
    await until(() => !runningTerms(db, 'claude', 'c1').length);
    expect(closeOwnTerm(db, chat, 1, false)).toEqual({ ok: true });
  });

  it('keeps terminals through a tmux crash and reopens them with the chat', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'loom-ct-')), 'm.db');
    const open = () => new Database(file);
    const db = open();
    db.exec(CHAT_EDITS_SCHEMA_SQL);
    expect(openChatTerm(db, chat, { refusal: () => null }).ok).toBe(true);
    await chatTermsTick(open, liveOf('c1'));
    expect(termRows(db)).toHaveLength(1);
    tmux(['kill-server']); // the throwaway socket
    await until(() => {
      try {
        tmux(['new-session', '-d', '-s', 'other']);
        return true;
      } catch {
        return false;
      }
    });
    await chatTermsTick(open, {});
    expect(termRows(db)).toMatchObject([{ pane_id: '' }]);
    await chatTermsTick(open, liveOf('c1'));
    expect(readTermPanes((a) => tmux(a)).map((p) => p.term_id)).toEqual([1]);
    db.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });

  it('keeps its session out of the Terminals list', () => {
    expect(isChatSession(CHAT_TERM_SESSION)).toBe(true);
  });
});
