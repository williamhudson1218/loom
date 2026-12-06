// Stay awake: keep the Mac running with the lid closed for a set time (the tray's
// "Stay awake" item and the phone's Settings). Lid-close sleep is `pmset
// disablesleep`, which needs root. The first start asks for the admin password
// once, to install a sudoers rule that lets this user run exactly those two pmset
// commands without one; every start after that, from the Mac or the phone, asks
// for nothing. A run is a detached shell that disables sleep, holds caffeinate,
// and puts sleep back itself: when the time is up, when the flag file goes away
// (that is how a run is stopped early), or when it is signalled. Loom can quit or
// update mid-run; the flag file is what it reads back.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { TOOL_DIR } from './paths.ts';

export const STAY_AWAKE_PATH = path.join(TOOL_DIR, 'stay-awake.json');

export const STAY_AWAKE_CHOICES: { label: string; minutes: number }[] = [
  { label: '30 minutes', minutes: 30 },
  { label: '1 hour', minutes: 60 },
  { label: '2 hours', minutes: 120 },
  { label: '4 hours', minutes: 240 },
];

export interface AwakeRun {
  id: string;
  until: number;
}

/** The run the flag file describes, or null when there is none or its time is up. */
export function readRun(now: number, file: string = STAY_AWAKE_PATH): AwakeRun | null {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<AwakeRun>;
    if (typeof j.id !== 'string' || !/^[a-f0-9]+$/.test(j.id) || typeof j.until !== 'number') return null;
    return j.until > now ? { id: j.id, until: j.until } : null;
  } catch {
    return null;
  }
}

export function formatLeft(ms: number): string {
  const mins = Math.max(1, Math.ceil(ms / 60_000));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h ? (m ? `${h}h ${m}m` : `${h}h`) : `${m}m`;
}

const shDouble = (s: string): string => '"' + s.replace(/[\\"$`]/g, '\\$&') + '"';

export interface RunCommandOpts {
  flag: string;
  id: string;
  seconds: number;
  /** Seconds between looks at the flag file. */
  poll?: number;
  pmset?: string;
  caffeinate?: string;
}

const PMSET = '/usr/bin/pmset';
const SUDO_PMSET = '/usr/bin/sudo -n ' + PMSET;
export const SUDOERS_PATH = '/etc/sudoers.d/loom-stay-awake';

/** The sudoers rule: this user may run the two lid-close commands, and nothing else, without a password. */
export function sudoersRule(user: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(user)) throw new Error('bad user name');
  return `${user} ALL=(root) NOPASSWD: ${PMSET} -b disablesleep 0, ${PMSET} -b disablesleep 1`;
}

/** Root shell command that installs the rule, checked by visudo first so a bad file can never land. */
export function installRuleCommand(user: string): string {
  return [
    'T=$(/usr/bin/mktemp)',
    `printf '%s\\n' '${sudoersRule(user)}' > "$T"`,
    `/usr/sbin/visudo -cf "$T" >/dev/null && /usr/bin/install -m 0440 -o root -g wheel "$T" ${SUDOERS_PATH}`,
    'R=$?',
    'rm -f "$T"',
    'exit $R',
  ].join('; ');
}

/**
 * The one-line /bin/sh command of a run. Sleep is disabled before
 * the command returns; everything after that is a detached subshell, so the
 * caller gets control back at once. The subshell only keeps going while the flag
 * file still names this run's id, so a stopped run cannot be revived by the next
 * one's flag; it only removes a flag that is its own, and leaves sleep off when a
 * newer run has replaced it.
 */
export function runCommand(o: RunCommandOpts): string {
  if (!/^[a-f0-9]+$/.test(o.id)) throw new Error('bad run id');
  const seconds = Math.floor(o.seconds);
  if (!(seconds > 0)) throw new Error('bad duration');
  const pmset = o.pmset ?? SUDO_PMSET;
  const caffeinate = o.caffeinate ?? '/usr/bin/caffeinate';
  const flag = shDouble(o.flag);
  const mine = `/usr/bin/grep -qs ${o.id} ${flag}`;
  const body = [
    `${caffeinate} -i -s -t ${seconds} & C=$!`,
    // Sleep goes back unless a newer run has taken over the flag: that run holds it off now.
    `done_() { trap - EXIT INT TERM HUP; kill $C 2>/dev/null; if [ ! -f ${flag} ] || ${mine}; then ${pmset} -b disablesleep 0; fi; ${mine} && rm -f ${flag}; exit 0; }`,
    'trap done_ EXIT INT TERM HUP',
    `END=$(( $(date +%s) + ${seconds} ))`,
    `while ${mine} && [ $(date +%s) -lt $END ]; do sleep ${o.poll ?? 5}; done`,
    'done_',
  ].join('; ');
  // The braces matter: `a && ( b ) &` would background the whole list, pmset included.
  return `${pmset} -b disablesleep 1 && { ( ${body} ) </dev/null >/dev/null 2>&1 & }`;
}

/** osascript arguments that run `cmd` as root behind the system password dialog. */
export function adminArgs(cmd: string, prompt: string): string[] {
  const as = (s: string): string => '"' + s.replace(/[\\"]/g, '\\$&') + '"';
  return ['-e', `do shell script ${as(cmd)} with prompt ${as(prompt)} with administrator privileges`];
}

export type Exec = (file: string, args: string[]) => Promise<{ ok: boolean; stdout: string }>;

const realExec: Exec = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: 5 * 60_000 }, (err, stdout) => resolve({ ok: !err, stdout: String(stdout ?? '') }));
  });

export interface AwakeDeps {
  exec: Exec;
  file: string;
  now: () => number;
  user: () => string;
}

const realDeps: AwakeDeps = { exec: realExec, file: STAY_AWAKE_PATH, now: Date.now, user: () => os.userInfo().username };

/** The sudoers rule is in place: sudo would run the lid-close command without asking. */
export async function awakeReady(deps: AwakeDeps = realDeps): Promise<boolean> {
  return (await deps.exec('/usr/bin/sudo', ['-n', '-l', PMSET, '-b', 'disablesleep', '1'])).ok;
}

/** With the rule missing: install it (one password dialog on the Mac) when `ask`, else say what is needed. */
async function ensureReady(deps: AwakeDeps, ask: boolean): Promise<string | null> {
  if (await awakeReady(deps)) return null;
  if (!ask) return 'Start it once from the Loom menu bar icon on your Mac first. It asks for your password that one time.';
  const r = await deps.exec('/usr/bin/osascript', adminArgs(installRuleCommand(deps.user()), 'Loom wants to keep this Mac awake with the lid closed. You are asked this once.'));
  if (!r.ok || !(await awakeReady(deps))) return 'Stay awake was not set up (the password dialog was cancelled or the rule did not install).';
  return null;
}

export interface AwakeResult {
  ok: boolean;
  detail?: string;
}

let starting = false;

/**
 * Start a run. `ask` (the Mac's own menu) allows the one-time password dialog;
 * the phone passes false, since a dialog on the Mac is no use to it.
 */
export async function startStayAwake(minutes: number, ask: boolean, deps: AwakeDeps = realDeps): Promise<AwakeResult> {
  if (starting) return { ok: false, detail: 'Already starting' };
  const seconds = Math.round(minutes * 60);
  if (!(seconds > 0) || seconds > 24 * 3600) return { ok: false, detail: 'Pick a time up to 24 hours' };
  starting = true;
  try {
    const need = await ensureReady(deps, ask);
    if (need) return { ok: false, detail: need };
    const id = randomBytes(8).toString('hex');
    // The flag has to exist before the run first looks for it. Writing it also ends a run already going.
    fs.mkdirSync(path.dirname(deps.file), { recursive: true });
    fs.writeFileSync(deps.file, JSON.stringify({ id, until: deps.now() + seconds * 1000 }) + '\n', 'utf-8');
    const r = await deps.exec('/bin/sh', ['-c', runCommand({ flag: deps.file, id, seconds })]);
    if (!r.ok) {
      fs.rmSync(deps.file, { force: true });
      return { ok: false, detail: 'Could not turn off lid-close sleep' };
    }
    return { ok: true };
  } finally {
    starting = false;
  }
}

/** Stop the run early: it sees the flag gone within a few seconds and restores sleep. */
export function stopStayAwake(file: string = STAY_AWAKE_PATH): void {
  fs.rmSync(file, { force: true });
}

/** Put lid-close sleep back after a run that died without doing it. */
export async function restoreLidSleep(ask: boolean, deps: AwakeDeps = realDeps): Promise<boolean> {
  if ((await deps.exec('/usr/bin/sudo', ['-n', PMSET, '-b', 'disablesleep', '0'])).ok) return true;
  if (!ask) return false;
  return (await deps.exec('/usr/bin/osascript', adminArgs(`${PMSET} -b disablesleep 0`, 'Loom wants to restore lid-close sleep.'))).ok;
}

export interface AwakeStatus {
  run: AwakeRun | null;
  /** Lid-close sleep is disabled and no run is holding it: something died without cleaning up. */
  leftover: boolean;
}

/**
 * What the tray should show. Also clears a flag whose run is gone (a
 * reboot, a kill -9), so the menu never counts down a run that is not running.
 */
export async function probeStayAwake(deps: AwakeDeps = realDeps): Promise<AwakeStatus> {
  let run = readRun(deps.now(), deps.file);
  if (starting) return { run, leftover: false };
  const [holding, pm] = await Promise.all([deps.exec('/usr/bin/pgrep', ['-f', 'caffeinate -i -s -t']), deps.exec('/usr/bin/pmset', ['-g'])]);
  if (starting) return { run: readRun(deps.now(), deps.file), leftover: false };
  if (run && !holding.ok) {
    if (readRun(deps.now(), deps.file)?.id === run.id) fs.rmSync(deps.file, { force: true });
    run = null;
  }
  const disabled = /SleepDisabled\s+1\b/.test(pm.stdout);
  return { run, leftover: disabled && !run && !holding.ok };
}

/** The phone's view: the run, whether the one-time setup is done, and a leftover to restore. */
export async function stayAwakeStatus(deps: AwakeDeps = realDeps): Promise<AwakeStatus & { ready: boolean }> {
  const [st, ready] = await Promise.all([probeStayAwake(deps), awakeReady(deps)]);
  return { ...st, ready };
}
