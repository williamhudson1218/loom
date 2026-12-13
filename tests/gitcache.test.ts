import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { committedSince, sharedStatus, STATUS_ARGS } from '../src/detail.ts';
import type { AsyncGitRunner } from '../src/git.ts';

let repo = '';
const sh = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
beforeAll(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gitcache-')));
  sh('init', '-q', '-b', 'main');
  sh('config', 'user.email', 't@example.com');
  sh('config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'a\n');
  sh('add', 'a.ts');
  sh('commit', '-q', '-m', 'one');
});
afterAll(() => fs.rmSync(repo, { recursive: true, force: true }));

/** A real git runner that counts calls per subcommand. */
function counting(): { git: AsyncGitRunner; calls: string[] } {
  const calls: string[] = [];
  const git: AsyncGitRunner = async (args, cwd) => {
    calls.push(args[0]);
    return execFileSync('git', args, { cwd, encoding: 'utf8' });
  };
  return { git, calls };
}

describe('sharedStatus', () => {
  it('keeps --untracked-files=all: callers match individual new files by path', () => {
    expect(STATUS_ARGS).toContain('--untracked-files=all');
  });

  it('shares one status within the TTL, and refreshes at once when the index or HEAD moves', async () => {
    const { git, calls } = counting();
    fs.mkdirSync(path.join(repo, 'newdir'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'newdir', 'n.ts'), 'n\n');
    const now = Date.now();
    const s1 = await sharedStatus(repo, git, now);
    expect(s1).toContain('?? newdir/n.ts'); // the file, not just the directory
    const [s2, s3] = await Promise.all([sharedStatus(repo, git, now + 1000), sharedStatus(repo, git, now + 2000)]);
    expect([s2, s3]).toEqual([s1, s1]);
    expect(calls.filter((c) => c === 'status')).toHaveLength(1);

    sh('add', 'newdir/n.ts'); // rewrites the index: the next ask runs git again
    const s4 = await sharedStatus(repo, git, now + 3000);
    expect(s4).toContain('A  newdir/n.ts');
    expect(calls.filter((c) => c === 'status')).toHaveLength(2);

    // Past the TTL a tracked edit shows even though the index didn't move.
    fs.writeFileSync(path.join(repo, 'a.ts'), 'changed\n');
    const s5 = await sharedStatus(repo, git, now + 3000 + 11_000);
    expect(s5).toContain(' M a.ts');
    sh('commit', '-q', '-am', 'two');
  });

  it('never shares across runners', async () => {
    const a = counting();
    const b = counting();
    await sharedStatus(repo, a.git);
    await sharedStatus(repo, b.git);
    expect([a.calls, b.calls]).toEqual([['status'], ['status']]);
  });
});

describe('committedSince', () => {
  it('reuses the log until a ref moves', async () => {
    const { git, calls } = counting();
    const since = '2000-01-01T00:00:00Z';
    const one = await committedSince(repo, since, git);
    expect(one).toContain('a.ts');
    expect(await committedSince(repo, since, git)).toEqual(one);
    expect(calls.filter((c) => c === 'log')).toHaveLength(1);

    fs.writeFileSync(path.join(repo, 'b.ts'), 'b\n');
    sh('add', 'b.ts');
    sh('commit', '-q', '-m', 'three');
    expect(await committedSince(repo, since, git)).toContain('b.ts');
    expect(calls.filter((c) => c === 'log')).toHaveLength(2);

    // Another ref (a branch made elsewhere) counts too: --all walks it.
    sh('branch', 'side');
    await committedSince(repo, since, git);
    expect(calls.filter((c) => c === 'log')).toHaveLength(3);
  });
});
