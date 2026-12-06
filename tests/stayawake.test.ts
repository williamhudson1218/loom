import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { adminArgs, formatLeft, installRuleCommand, probeStayAwake, readRun, restoreLidSleep, runCommand, startStayAwake, stayAwakeStatus, stopStayAwake, sudoersRule, type Exec } from '../src/stayawake.ts';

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
    expect(() => runCommand({ flag: '/x', id: 'a b', seconds: 60 })).toThrow();
    expect(() => runCommand({ flag: '/x', id: 'ab', seconds: 0 })).toThrow();
  });

  it('escapes the command for AppleScript', () => {
    const [flag, script] = adminArgs('echo "a\\b"', 'Why');
    expect(flag).toBe('-e');
    expect(script).toBe('do shell script "echo \\"a\\\\b\\"" with prompt "Why" with administrator privileges');
  });

  it('writes a sudoers rule for exactly the two lid-close commands', () => {
    expect(sudoersRule('sam')).toBe('sam ALL=(root) NOPASSWD: /usr/bin/pmset -b disablesleep 0, /usr/bin/pmset -b disablesleep 1');
    expect(() => sudoersRule('sam ALL=(ALL) NOPASSWD: ALL #')).toThrow();
    expect(() => sudoersRule("x'y")).toThrow();
    const cmd = installRuleCommand('sam');
    expect(cmd).toContain('/usr/sbin/visudo -cf "$T" >/dev/null && /usr/bin/install -m 0440 -o root -g wheel "$T" /etc/sudoers.d/loom-stay-awake');
    // What the shell writes to the file is the rule and a newline.
    const out = execFileSync('/bin/sh', ['-c', cmd.split('; ')[1].replace('> "$T"', '')]).toString();
    expect(out).toBe(sudoersRule('sam') + '\n');
  });

  it('disables sleep, then restores it and removes its flag when the time is up', async () => {
    const dir = tmp();
    const s = stubs(dir);
    const flag = path.join(dir, 'a "quoted" $dir', 'stay-awake.json');
    fs.mkdirSync(path.dirname(flag));
    fs.writeFileSync(flag, JSON.stringify({ id: 'aa11', until: 0 }));
    execFileSync('/bin/sh', ['-c', runCommand({ flag, id: 'aa11', seconds: 3, poll: 0.2, pmset: s.pmset, caffeinate: s.caffeinate })]);
    expect(s.log()[0]).toBe('pmset -b disablesleep 1');
    // Seen while the run is still going: on a loaded machine a one-second run can end before the stand-in logs.
    await waitFor(() => s.log().includes('caffeinate -i -s -t 3'), 2500);
    expect(s.log()).not.toContain('pmset -b disablesleep 0');
    await waitFor(() => s.log().includes('pmset -b disablesleep 0'));
    await waitFor(() => !fs.existsSync(flag));
  });

  it('stops early and restores sleep when the flag goes away', async () => {
    const dir = tmp();
    const s = stubs(dir);
    const flag = path.join(dir, 'stay-awake.json');
    fs.writeFileSync(flag, JSON.stringify({ id: 'aa11', until: 0 }));
    execFileSync('/bin/sh', ['-c', runCommand({ flag, id: 'aa11', seconds: 600, poll: 0.2, pmset: s.pmset, caffeinate: s.caffeinate })]);
    await waitFor(() => s.log().length >= 2);
    expect(s.log()).not.toContain('pmset -b disablesleep 0');
    fs.rmSync(flag);
    await waitFor(() => s.log().includes('pmset -b disablesleep 0'));
  });

  it('a run replaced by a newer one ends without restoring sleep or touching the new flag', async () => {
    const dir = tmp();
    const s = stubs(dir);
    const flag = path.join(dir, 'stay-awake.json');
    const done = path.join(dir, 'ended');
    fs.writeFileSync(flag, JSON.stringify({ id: 'aa11', until: 0 }));
    // The caffeinate stand-in notes when it is killed, which is how the test sees the old run end.
    // It also notes when its trap is in place, so the test never kills it before it can say so.
    const ready = path.join(dir, 'ready');
    fs.writeFileSync(s.caffeinate, `#!/bin/sh\ntrap 'touch "${done}"; exit 0' TERM\ntouch "${ready}"\nsleep 30 &\nwait\n`, { mode: 0o755 });
    execFileSync('/bin/sh', ['-c', runCommand({ flag, id: 'aa11', seconds: 600, poll: 0.2, pmset: s.pmset, caffeinate: s.caffeinate })]);
    await waitFor(() => s.log().length >= 1 && fs.existsSync(ready));
    fs.writeFileSync(flag, JSON.stringify({ id: 'bb22', until: 0 }));
    await waitFor(() => fs.existsSync(done));
    await sleep(300);
    expect(s.log()).toEqual(['pmset -b disablesleep 1']);
    expect(fs.existsSync(flag)).toBe(true);
  }, 20_000);

  const fake = (file: string, o: { ready: boolean; installs?: boolean; holding?: boolean; disabled?: boolean }) => {
    const calls: string[] = [];
    let ready = o.ready;
    const exec: Exec = async (f, a) => {
      calls.push([path.basename(f), ...a].join(' '));
      if (f.endsWith('osascript')) {
        if (o.installs) ready = true;
        return { ok: !!o.installs, stdout: '' };
      }
      if (f.endsWith('sudo')) return { ok: ready, stdout: '' };
      if (f.endsWith('pgrep')) return { ok: !!o.holding, stdout: '' };
      if (f.endsWith('pmset')) return { ok: true, stdout: ` SleepDisabled\t\t${o.disabled ? 1 : 0}\n` };
      return { ok: true, stdout: '' };
    };
    return { calls, deps: { exec, file, now: () => 1000, user: () => 'sam' } };
  };

  it('starts with no password dialog once the rule is installed', async () => {
    const file = path.join(tmp(), 'stay-awake.json');
    const f = fake(file, { ready: true });
    expect(await startStayAwake(60, false, f.deps)).toEqual({ ok: true });
    expect(readRun(1000, file)?.until).toBe(1000 + 3600_000);
    expect(f.calls.some((c) => c.startsWith('osascript'))).toBe(false);
    const run = f.calls.find((c) => c.startsWith('sh -c'))!;
    expect(run).toContain('/usr/bin/sudo -n /usr/bin/pmset -b disablesleep 1');
    expect(run).toContain(readRun(1000, file)!.id);
    stopStayAwake(file);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('installs the rule behind one password dialog on the Mac, and never asks from the phone', async () => {
    const file = path.join(tmp(), 'stay-awake.json');
    const phone = fake(file, { ready: false, installs: true });
    const r = await startStayAwake(60, false, phone.deps);
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/once from the Loom menu bar/);
    expect(phone.calls.some((c) => c.startsWith('osascript'))).toBe(false);
    expect(fs.existsSync(file)).toBe(false);

    const mac = fake(file, { ready: false, installs: true });
    expect(await startStayAwake(60, true, mac.deps)).toEqual({ ok: true });
    expect(mac.calls.filter((c) => c.startsWith('osascript'))).toHaveLength(1);
    expect(mac.calls.find((c) => c.startsWith('osascript'))).toContain('loom-stay-awake');

    const cancelled = fake(path.join(tmp(), 'stay-awake.json'), { ready: false });
    expect((await startStayAwake(60, true, cancelled.deps)).ok).toBe(false);
    expect((await startStayAwake(0, true, mac.deps)).ok).toBe(false);
  });

  it('probe drops a run whose process is gone and reports sleep left disabled', async () => {
    const file = path.join(tmp(), 'stay-awake.json');
    const write = (): void => fs.writeFileSync(file, JSON.stringify({ id: 'aa11', until: 9000 }));

    write();
    expect(await stayAwakeStatus(fake(file, { ready: true, holding: true, disabled: true }).deps)).toEqual({ run: { id: 'aa11', until: 9000 }, leftover: false, ready: true });

    expect(await probeStayAwake(fake(file, { ready: true, disabled: true }).deps)).toEqual({ run: null, leftover: true });
    expect(fs.existsSync(file)).toBe(false);

    expect(await probeStayAwake(fake(file, { ready: true }).deps)).toEqual({ run: null, leftover: false });
    // Someone else's caffeinate run (a shell script of the user's own) is not ours to flag.
    expect(await probeStayAwake(fake(file, { ready: true, holding: true, disabled: true }).deps)).toEqual({ run: null, leftover: false });

    const r = fake(file, { ready: true });
    expect(await restoreLidSleep(false, r.deps)).toBe(true);
    expect(r.calls).toEqual(['sudo -n /usr/bin/pmset -b disablesleep 0']);
    expect(await restoreLidSleep(false, fake(file, { ready: false }).deps)).toBe(false);
  });
});
