import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { adminArgs, formatLeft, probeStayAwake, readRun, rootCommand, startStayAwake, stopStayAwake, type Exec } from '../src/stayawake.ts';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'loomawake-'));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(50);
  expect(cond()).toBe(true);
}

/** Stand-ins for pmset and caffeinate that append their arguments to a log. */
function stubs(dir: string): { pmset: string; caffeinate: string; log: () => string[] } {
  const log = path.join(dir, 'calls.log');
  const pmset = path.join(dir, 'pmset');
  const caffeinate = path.join(dir, 'caffeinate');
  fs.writeFileSync(pmset, `#!/bin/sh\necho "pmset $*" >> "${log}"\n`, { mode: 0o755 });
  fs.writeFileSync(caffeinate, `#!/bin/sh\necho "caffeinate $*" >> "${log}"\nexec sleep 30\n`, { mode: 0o755 });
  return { pmset, caffeinate, log: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf-8').trim().split('\n') : []) };
}

describe('stay awake', () => {
  it('reads a run from the flag file and ignores junk or a finished one', () => {
    const f = path.join(tmp(), 'stay-awake.json');
    expect(readRun(1000, f)).toBeNull();
    fs.writeFileSync(f, JSON.stringify({ id: 'ab12', until: 5000 }));
    expect(readRun(1000, f)).toEqual({ id: 'ab12', until: 5000 });
    expect(readRun(5000, f)).toBeNull();
    fs.writeFileSync(f, JSON.stringify({ id: 'x; rm -rf', until: 5000 }));
    expect(readRun(1000, f)).toBeNull();
    fs.writeFileSync(f, 'not json');
    expect(readRun(1000, f)).toBeNull();
  });

  it('formats the time left', () => {
    expect(formatLeft(72 * 60_000)).toBe('1h 12m');
    expect(formatLeft(120 * 60_000)).toBe('2h');
    expect(formatLeft(29.2 * 60_000)).toBe('30m');
    expect(formatLeft(5_000)).toBe('1m');
  });

  it('rejects a run id or duration that is not plain', () => {
    expect(() => rootCommand({ flag: '/x', id: 'a b', seconds: 60 })).toThrow();
    expect(() => rootCommand({ flag: '/x', id: 'ab', seconds: 0 })).toThrow();
  });

  it('escapes the command for AppleScript', () => {
    const [flag, script] = adminArgs('echo "a\\b"', 'Why');
    expect(flag).toBe('-e');
    expect(script).toBe('do shell script "echo \\"a\\\\b\\"" with prompt "Why" with administrator privileges');
  });

  it('disables sleep, then restores it and removes its flag when the time is up', async () => {
    const dir = tmp();
    const s = stubs(dir);
    const flag = path.join(dir, 'a "quoted" $dir', 'stay-awake.json');
    fs.mkdirSync(path.dirname(flag));
    fs.writeFileSync(flag, JSON.stringify({ id: 'aa11', until: 0 }));
    execFileSync('/bin/sh', ['-c', rootCommand({ flag, id: 'aa11', seconds: 3, poll: 0.2, pmset: s.pmset, caffeinate: s.caffeinate })]);
    expect(s.log()[0]).toBe('pmset -b disablesleep 1');
    // Seen while the run is still going: on a loaded machine a one-second run can end before the stand-in logs.
    await waitFor(() => s.log().includes('caffeinate -i -s -t 3'), 2500);
    expect(s.log()).not.toContain('pmset -b disablesleep 0');
    await waitFor(() => s.log().includes('pmset -b disablesleep 0'));
    await waitFor(() => !fs.existsSync(flag));
  });

  it('stops early when the flag goes away, and leaves a newer run\'s flag alone', async () => {
    const dir = tmp();
    const s = stubs(dir);
    const flag = path.join(dir, 'stay-awake.json');
    fs.writeFileSync(flag, JSON.stringify({ id: 'aa11', until: 0 }));
    execFileSync('/bin/sh', ['-c', rootCommand({ flag, id: 'aa11', seconds: 600, poll: 0.2, pmset: s.pmset, caffeinate: s.caffeinate })]);
    await waitFor(() => s.log().length >= 2);
    expect(s.log()).not.toContain('pmset -b disablesleep 0');
    // Stopped, and the next run's flag is already in place.
    fs.writeFileSync(flag, JSON.stringify({ id: 'bb22', until: 0 }));
    await waitFor(() => s.log().includes('pmset -b disablesleep 0'));
    await sleep(300);
    expect(fs.existsSync(flag)).toBe(true);
  });

  it('start writes the flag and removes it when the password dialog is cancelled', async () => {
    const file = path.join(tmp(), 'stay-awake.json');
    const calls: string[][] = [];
    let seen: unknown = null;
    const ok: Exec = async (f, a) => {
      calls.push([f, ...a]);
      seen = readRun(0, file);
      return { ok: true, stdout: '' };
    };
    expect(await startStayAwake(60, { exec: ok, file, now: () => 1000 })).toBe(true);
    expect(seen).not.toBeNull();
    expect(readRun(1000, file)?.until).toBe(1000 + 3600_000);
    expect(calls[0][0]).toBe('/usr/bin/osascript');
    expect(calls[0][2]).toContain('with administrator privileges');
    expect(calls[0][2]).toContain(readRun(1000, file)!.id);

    stopStayAwake(file);
    expect(fs.existsSync(file)).toBe(false);

    const cancelled: Exec = async () => ({ ok: false, stdout: '' });
    expect(await startStayAwake(60, { exec: cancelled, file, now: () => 1000 })).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('probe drops a run whose process is gone and reports sleep left disabled', async () => {
    const file = path.join(tmp(), 'stay-awake.json');
    const exec = (holding: boolean, disabled: boolean): Exec => async (f) =>
      f.endsWith('pgrep') ? { ok: holding, stdout: '' } : { ok: true, stdout: ` SleepDisabled\t\t${disabled ? 1 : 0}\n` };
    const write = (): void => fs.writeFileSync(file, JSON.stringify({ id: 'aa11', until: 9000 }));

    write();
    expect(await probeStayAwake({ exec: exec(true, true), file, now: () => 1000 })).toEqual({ run: { id: 'aa11', until: 9000 }, leftover: false });

    expect(await probeStayAwake({ exec: exec(false, true), file, now: () => 1000 })).toEqual({ run: null, leftover: true });
    expect(fs.existsSync(file)).toBe(false);

    expect(await probeStayAwake({ exec: exec(false, false), file, now: () => 1000 })).toEqual({ run: null, leftover: false });
    // Someone else's caffeinate run (the shell script) is not ours to flag.
    expect(await probeStayAwake({ exec: exec(true, true), file, now: () => 1000 })).toEqual({ run: null, leftover: false });
  });
});
