import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultGitAsync } from '../src/git.ts';
import { makeSettleRoutes } from '../src/routes/shipsettle.ts';
import { ROUTES, type RouteCtx, type RouteDef } from '../src/routes/index.ts';
import {
  clearSettleStatus, listedUnstaged, orchestratorPrompt, ownerPrompt, patchName, resolveInRepo, settle, settleStatus, type SettleDeps,
} from '../src/shipsettle.ts';
import type { LaunchStage } from '../src/launchstage.ts';
import type { Agent } from '../src/types.ts';

// Synthetic fixtures only: a throwaway git repo under the OS temp dir, fake chats, fake panes.

let tmp: string;
let repo: string;
let trashDir: string;
let sent: { pane: string; text: string; agent: Agent }[];
let queued: { sid: string; label: string; text: string }[];
let trashed: string[];
let resumed: string[];
let live: Record<string, { agent: Agent; session_id: string; pane_id: string; name?: string }>;
let focused: string | null;
let orchSid: string | null;
let stages: LaunchStage[];

const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf-8' });

const detail = () => ({
  notStaged: {
    chats: [{ key: 'claude:s-owner', title: 'Owner chat', label: '', labelSource: 'none' as const, staged: [], unstaged: [
      { path: 'src/a.txt', state: 'unstaged' as const, added: 1, deleted: 1, binary: false },
      { path: 'src/b.txt', state: 'unstaged' as const, added: 1, deleted: 0, binary: false },
    ] }],
    unknown: [
      { path: 'notes/new.txt', state: 'untracked' as const, added: 0, deleted: 0, binary: false, guess: { key: 'claude:s-guess', at: 1 } },
      { path: 'src/c.txt', state: 'unstaged' as const, added: 1, deleted: 1, binary: false, guess: null },
    ],
  },
});

const deps = (over: Partial<SettleDeps> = {}): SettleDeps => ({
  isShipRepo: (r) => r === repo,
  detail: async () => detail(),
  git: defaultGitAsync,
  trash: async (abs) => {
    trashed.push(abs);
    fs.renameSync(abs, path.join(trashDir, path.basename(abs)));
  },
  discardDir: path.join(tmp, 'discarded'),
  live: () => live,
  chatName: (k) => (k === 'claude:s-owner' ? 'Owner chat' : 'some chat'),
  focused: () => focused,
  send: (pane, text, agent) => (sent.push({ pane, text, agent }), { ok: true, detail: 'sent' }),
  queue: (_agent, sid, label, text) => void queued.push({ sid, label, text }),
  resume: async (sid) => (resumed.push(sid), { ok: true, detail: 'resumed', paneId: '%42' }),
  stage: async () => stages.shift() ?? 'ready',
  orchSid: () => orchSid,
  now: () => Date.now(),
  sleep: async () => {},
  readyPollMs: 10,
  readyMaxMs: 100,
  ...over,
});

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-settle-'));
  repo = path.join(tmp, 'repo');
  trashDir = path.join(tmp, 'trash');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'notes'), { recursive: true });
  fs.mkdirSync(trashDir);
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  for (const f of ['a', 'b', 'c']) fs.writeFileSync(path.join(repo, 'src', f + '.txt'), `${f} one\n`);
  git('add', '-A');
  git('commit', '-q', '-m', 'seed files');
  for (const f of ['a', 'b', 'c']) fs.writeFileSync(path.join(repo, 'src', f + '.txt'), `${f} two\n`);
  fs.writeFileSync(path.join(repo, 'notes', 'new.txt'), 'draft\nmore\n');
  sent = [];
  queued = [];
  trashed = [];
  resumed = [];
  live = { 'claude:s-owner': { agent: 'claude', session_id: 's-owner', pane_id: '%7', name: 'seaside-visor' } };
  focused = null;
  orchSid = 'orch-sid';
  stages = [];
  clearSettleStatus();
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const run = (body: Record<string, unknown>, over: Partial<SettleDeps> = {}) =>
  settle(deps(over), { repo: String(body.repo ?? repo), action: String(body.action ?? ''), paths: body.paths, key: body.key });

describe('the listed set and the path guard', () => {
  it('lists Not staged files with their owner, unowned ones with the guess', () => {
    const m = listedUnstaged(detail());
    expect(m.get('src/a.txt')).toMatchObject({ owner: 'claude:s-owner' });
    expect(m.get('notes/new.txt')).toMatchObject({ owner: null, guess: 'claude:s-guess', state: 'untracked' });
  });

  it('refuses anything that could leave the repo or reach .git', () => {
    expect(resolveInRepo(repo, 'src/a.txt')).toBe(path.join(repo, 'src', 'a.txt'));
    for (const bad of ['../x', 'src/../../x', '/etc/hosts', '-rf', '--', '.git/config', 'a\\b', '', 'a\0b']) expect(resolveInRepo(repo, bad), bad).toBeNull();
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(repo, 'link'));
    expect(resolveInRepo(repo, 'link/file.txt')).toBeNull();
    expect(resolveInRepo(repo, 'gone/deeper/file.txt')).toBe(path.join(repo, 'gone', 'deeper', 'file.txt'));
  });
});

describe('POST /api/ship/settle guards', () => {
  it('is a guarded browser route in the table', () => {
    const r = makeSettleRoutes()[0];
    expect(r).toMatchObject({ method: 'POST', path: '/api/ship/settle', kind: 'browser' });
    expect(ROUTES.some((x) => x.method === 'POST' && x.path === '/api/ship/settle' && x.kind === 'browser')).toBe(true);
  });

  it('refuses an unknown repo, a bad action, a bad path and a path not listed now', async () => {
    expect((await run({ repo: '/elsewhere', action: 'stage', paths: ['src/a.txt'] })).status).toBe(404);
    expect((await run({ action: 'nuke', paths: ['src/a.txt'] })).status).toBe(400);
    expect((await run({ action: 'stage', paths: ['../outside.txt'] })).status).toBe(400);
    expect((await run({ action: 'stage', paths: [] })).status).toBe(400);
    expect((await run({ action: 'stage', paths: ['src/a.txt', 7] })).status).toBe(400);
    const r = await run({ action: 'stage', paths: ['README.md'] });
    expect(r.status).toBe(409);
    expect(git('diff', '--cached', '--name-only')).toBe('');
  });

  it('answers through the route handler with the same result', async () => {
    const t: RouteDef = makeSettleRoutes(deps())[0];
    let out: { status: number; body: any } | null = null;
    const ctx = {
      req: {} as never, res: {} as never, url: new URL('http://localhost:4317/api/ship/settle'),
      json: (status: number, body: unknown) => (out = { status, body }),
      body: async () => ({ repo, action: 'stage', paths: ['src/a.txt'] }),
    } as RouteCtx;
    await t.handler!(ctx);
    expect(out).toEqual({ status: 200, body: { ok: true, detail: 'staged src/a.txt' } });
  });
});

describe('stage', () => {
  it('git adds that one path and nothing else, and records it', async () => {
    const r = await run({ action: 'stage', paths: ['src/a.txt'] });
    expect(r.status).toBe(200);
    expect(git('diff', '--cached', '--name-only').trim()).toBe('src/a.txt');
    expect(settleStatus(repo)['src/a.txt']).toMatchObject({ kind: 'staged' });
    expect((await run({ action: 'stage', paths: ['src/a.txt', 'src/b.txt'] })).status).toBe(400);
  });
});

describe('discard', () => {
  it('saves a tracked file’s diff as a patch, then restores the working tree; the patch puts it back', async () => {
    const r = await run({ action: 'discard', paths: ['src/c.txt'] });
    expect(r.status).toBe(200);
    expect(fs.readFileSync(path.join(repo, 'src', 'c.txt'), 'utf-8')).toBe('c one\n');
    const patches = fs.readdirSync(path.join(tmp, 'discarded'));
    expect(patches).toHaveLength(1);
    const patch = path.join(tmp, 'discarded', patches[0]);
    expect(fs.statSync(patch).mode & 0o777).toBe(0o600);
    expect(r.body.where).toContain(patches[0]);
    git('apply', patch);
    expect(fs.readFileSync(path.join(repo, 'src', 'c.txt'), 'utf-8')).toBe('c two\n');
    expect(settleStatus(repo)['src/c.txt']).toMatchObject({ kind: 'discarded' });
  });

  it('moves an untracked file to the Trash, never deletes it', async () => {
    const r = await run({ action: 'discard', paths: ['notes/new.txt'] });
    expect(r.status).toBe(200);
    expect(trashed).toEqual([path.join(repo, 'notes', 'new.txt')]);
    expect(fs.existsSync(path.join(trashDir, 'new.txt'))).toBe(true);
    expect(r.body.where).toBe('the Trash');
  });

  it('discards nothing when the patch cannot be saved', async () => {
    const r = await run({ action: 'discard', paths: ['src/c.txt'] }, { discardDir: '/dev/null/nope' });
    expect(r.status).toBe(500);
    expect(fs.readFileSync(path.join(repo, 'src', 'c.txt'), 'utf-8')).toBe('c two\n');
  });

  it('names patches by time and a flattened path', () => {
    expect(patchName('src/deep dir/x.ts', Date.UTC(2026, 0, 2, 3, 4, 5))).toBe('20260102T030405-src_deep_dir_x.ts.patch');
  });
});

describe('ask owner', () => {
  it('types the prompt into the live owner’s pane and records who was asked', async () => {
    const r = await run({ action: 'ask', paths: ['src/a.txt', 'src/b.txt'], key: 'claude:s-owner' });
    expect(r.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ pane: '%7', agent: 'claude' });
    expect(sent[0].text).toBe(ownerPrompt('repo', ['src/a.txt', 'src/b.txt']));
    expect(settleStatus(repo)['src/b.txt']).toMatchObject({ kind: 'asked', text: 'Asked @seaside-visor' });
  });

  it('queues instead of typing when the user is looking at that pane', async () => {
    focused = '%7';
    await run({ action: 'ask', paths: ['src/a.txt'], key: 'claude:s-owner' });
    expect(sent).toHaveLength(0);
    expect(queued).toHaveLength(1);
    expect(settleStatus(repo)['src/a.txt'].kind).toBe('queued');
  });

  it('refuses a chat that does not own every file', async () => {
    expect((await run({ action: 'ask', paths: ['src/c.txt'], key: 'claude:s-owner' })).status).toBe(409);
    expect((await run({ action: 'ask', paths: ['src/a.txt'], key: 'claude:s-other' })).status).toBe(409);
    expect(sent).toHaveLength(0);
  });

  it('resumes an ended owner, waits until it is ready, then sends', async () => {
    live = {};
    stages = ['agent', 'hooks', 'ready'];
    const r = await run({ action: 'ask', paths: ['src/a.txt'], key: 'claude:s-owner' });
    expect(r.status).toBe(202);
    expect(settleStatus(repo)['src/a.txt'].kind).toBe('resuming');
    await r.body.pending;
    expect(resumed).toEqual(['s-owner']);
    expect(stages).toEqual([]);
    expect(sent).toEqual([{ pane: '%42', agent: 'claude', text: ownerPrompt('repo', ['src/a.txt']) }]);
    expect(settleStatus(repo)['src/a.txt']).toMatchObject({ kind: 'asked', text: 'Asked Owner chat' });
  });

  it('sends nothing when the resumed chat stops on a question or never comes up', async () => {
    live = {};
    stages = ['agent', 'question'];
    await (await run({ action: 'ask', paths: ['src/a.txt'], key: 'claude:s-owner' })).body.pending;
    expect(sent).toHaveLength(0);
    expect(settleStatus(repo)['src/a.txt'].kind).toBe('failed');
    stages = Array(50).fill('agent');
    await (await run({ action: 'ask', paths: ['src/a.txt'], key: 'claude:s-owner' })).body.pending;
    expect(sent).toHaveLength(0);
    expect(settleStatus(repo)['src/a.txt'].text).toMatch(/did not come up/);
  });
});

describe('send to orchestrator', () => {
  it('refuses when the orchestrator is not running', async () => {
    expect((await run({ action: 'orch', paths: ['src/c.txt'] })).status).toBe(409);
    orchSid = null;
    expect((await run({ action: 'orch', paths: ['src/c.txt'] })).status).toBe(409);
  });

  it('refuses files a chat claims', async () => {
    live['claude:orch-sid'] = { agent: 'claude', session_id: 'orch-sid', pane_id: '%3' };
    expect((await run({ action: 'orch', paths: ['src/a.txt'] })).status).toBe(409);
  });

  it('sends each file’s status, change, last commits and recent chat to the orchestrator pane', async () => {
    live['claude:orch-sid'] = { agent: 'claude', session_id: 'orch-sid', pane_id: '%3' };
    live['claude:s-guess'] = { agent: 'claude', session_id: 's-guess', pane_id: '%9', name: 'cozy-lamp' };
    const r = await run({ action: 'orch', paths: ['notes/new.txt', 'src/c.txt'] });
    expect(r.status).toBe(200);
    expect(sent).toHaveLength(1);
    const t = sent[0].text;
    expect(sent[0].pane).toBe('%3');
    expect(t).toContain('`notes/new.txt`, status: ?? notes/new.txt, change: new file, 3 lines');
    expect(t).toContain('recently edited by chat @cozy-lamp');
    expect(t).toMatch(/`src\/c\.txt`, status: {1,2}M src\/c\.txt, change: 1 insertion\(\+\), 1 deletion\(-\), last commits: [0-9a-f]+ \d{4}-\d\d-\d\d seed files/);
    expect(t).toContain('Never discard');
    expect(settleStatus(repo)['src/c.txt']).toMatchObject({ kind: 'orch', text: 'Sent to orchestrator' });
  });
});

describe('prompt builders', () => {
  it('owner prompt: one line, names the files, stage-or-revert, never commit', () => {
    const p = ownerPrompt('acme', ['src/x.ts']);
    expect(p).not.toContain('\n');
    expect(p).toContain('`src/x.ts`');
    expect(p).toContain('git add -- <path>');
    expect(p).toContain('loom ship-label "<what this is>"');
    expect(p).toContain('revert your own change');
    expect(p).toContain('Do not commit.');
    expect(p).toMatch(/^\[from Loom › Launch\] This file in acme is/);
    expect(ownerPrompt('acme', ['a', 'b'])).toMatch(/These files in acme are .* each one/);
  });

  it('orchestrator prompt: the facts, the three outcomes, and no discarding', () => {
    const p = orchestratorPrompt('/work/acme', [{ path: 'x.ts', status: ' M x.ts', stat: '2 insertions(+)', commits: ['abc1234 2026-01-01 Add x'], chat: '' }]);
    expect(p).not.toContain('\n');
    expect(p).toContain('`x.ts`, status:  M x.ts, change: 2 insertions(+), last commits: abc1234 2026-01-01 Add x');
    expect(p).not.toContain('recently edited');
    expect(p).toContain('assign it to the chat');
    expect(p).toContain('stage it yourself');
    expect(p).toContain('needs_you');
    expect(p).toContain('Never discard, revert or delete anything yourself.');
  });
});
