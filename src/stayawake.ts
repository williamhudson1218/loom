// Stay awake: keep the Mac running with the lid closed for a set time (the tray's
// "Stay awake" item). Lid-close sleep is `pmset disablesleep`, which needs root,
// so one admin password dialog starts a detached root process that does the whole
// run and puts sleep back itself: when the time is up, when the flag file goes
// away (that is how Loom stops it early, with no second password), or when it is
// signalled. Loom can quit or update mid-run; the flag file is what it reads back.
import fs from 'node:fs';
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

export interface RootCommandOpts {
  flag: string;
  id: string;
  seconds: number;
  /** Seconds between looks at the flag file. */
  poll?: number;
  pmset?: string;
  caffeinate?: string;
}

/**
 * The one-line /bin/sh command the root process runs. Sleep is disabled before
 * the command returns; everything after that is a detached subshell, so the
 * caller gets control back at once. The subshell only keeps going while the flag
 * file still names this run's id, so a stopped run cannot be revived by the next
 * one's flag, and it only removes a flag that is its own.
 */
export function rootCommand(o: RootCommandOpts): string {
  if (!/^[a-f0-9]+$/.test(o.id)) throw new Error('bad run id');
  const seconds = Math.floor(o.seconds);
  if (!(seconds > 0)) throw new Error('bad duration');
  const pmset = o.pmset ?? '/usr/bin/pmset';
  const caffeinate = o.caffeinate ?? '/usr/bin/caffeinate';
  const flag = shDouble(o.flag);
  const mine = `/usr/bin/grep -qs ${o.id} ${flag}`;
  const body = [
    `${caffeinate} -i -s -t ${seconds} & C=$!`,
    `done_() { trap - EXIT INT TERM HUP; kill $C 2>/dev/null; ${pmset} -b disablesleep 0; ${mine} && rm -f ${flag}; exit 0; }`,
    'trap done_ EXIT INT TERM HUP',
    `END=$(( $(date +%s) + ${seconds} ))`,
    `while ${mine} && [ $(date +%s) -lt $END ]; do sleep ${o.poll ?? 5}; done`,
    'done_',
  ].join('; ');
  // The braces matter: `a && ( b ) &` would background the whole list, pmset included.
  return `${pmset} -b disablesleep 1 && { ( ${body} ) </dev/null >/dev/null 2>&1 & }`;
}

const RESTORE_COMMAND = '/usr/bin/pmset -b disablesleep 0';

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
}

const realDeps: AwakeDeps = { exec: realExec, file: STAY_AWAKE_PATH, now: Date.now };

let starting = false;

/** Start a run. False when the password dialog was cancelled or the command failed; nothing is left behind then. */
export async function startStayAwake(minutes: number, deps: AwakeDeps = realDeps): Promise<boolean> {
  if (starting) return false;
  starting = true;
  try {
    const id = randomBytes(8).toString('hex');
    const seconds = Math.round(minutes * 60);
    // The flag has to exist before the root process first looks for it.
    fs.mkdirSync(path.dirname(deps.file), { recursive: true });
    fs.writeFileSync(deps.file, JSON.stringify({ id, until: deps.now() + seconds * 1000 }) + '\n', 'utf-8');
    const cmd = rootCommand({ flag: deps.file, id, seconds });
    const r = await deps.exec('/usr/bin/osascript', adminArgs(cmd, 'Loom wants to keep this Mac awake with the lid closed.'));
    if (!r.ok) fs.rmSync(deps.file, { force: true });
    return r.ok;
  } finally {
    starting = false;
  }
}

/** Stop the run early: the root process sees the flag gone within a few seconds and restores sleep. */
export function stopStayAwake(file: string = STAY_AWAKE_PATH): void {
  fs.rmSync(file, { force: true });
}

/** Put lid-close sleep back after a run that died without doing it (asks for the password). */
export async function restoreLidSleep(deps: AwakeDeps = realDeps): Promise<boolean> {
  return (await deps.exec('/usr/bin/osascript', adminArgs(RESTORE_COMMAND, 'Loom wants to restore lid-close sleep.'))).ok;
}

export interface AwakeStatus {
  run: AwakeRun | null;
  /** Lid-close sleep is disabled and no run is holding it: something died without cleaning up. */
  leftover: boolean;
}

/**
 * What the tray should show. Also clears a flag whose root process is gone (a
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
