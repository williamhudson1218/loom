import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { KEEPER_PORT } from './keeper.ts';
import { applyWakeServe, realTailscaleDeps, type RunResult, type TailscaleDeps } from './tailscale.ts';

// "Let my phone start Loom when it isn't running" (Settings › Devices › Phone access):
// installs or removes the keeper (src/mobile/keeper.ts) as a per-user LaunchAgent,
// plus its own `tailscale serve` mapping for /m/wake. Enabling runs:
//
//   write ~/Library/LaunchAgents/com.loom.loom-keeper.plist (RunAtLoad + KeepAlive)
//   launchctl bootstrap gui/<uid> <that plist>
//   tailscale serve --bg --https=443 --set-path=/m/wake http://127.0.0.1:4316/m/wake
//
// and disabling runs `launchctl bootout gui/<uid>/com.loom.loom-keeper`, removes
// the plist, and `tailscale serve --https=443 --set-path=/m/wake off`.
//
// The plist names the app bundle's own binary and its unpacked dist/keeper.js, so
// an update (which swaps the bundle in place) keeps it pointing at the current code.
// Every command runs through injected deps; the real ones refuse under vitest.

export const KEEPER_LABEL = 'com.loom.loom-keeper';
const LAUNCHCTL = '/bin/launchctl';

export interface KeeperLaunch {
  /** The app's executable (…/Loom.app/Contents/MacOS/Loom). */
  bin: string;
  /** dist/keeper.js, outside the asar (…/app.asar.unpacked/dist/keeper.js). */
  script: string;
  /** The Loom.app bundle `open -a` starts. */
  app: string;
  /** LOOM_HOME: where devices.json and server.json live. */
  home: string;
}

export interface WakeDeps {
  run(bin: string, args: string[]): Promise<RunResult>;
  uid(): number;
  agentsDir(): string;
  read(file: string): string | null;
  write(file: string, text: string): void;
  remove(file: string): void;
  tailscale: TailscaleDeps;
}

const underTest = (): boolean => !!process.env.VITEST;

export const realWakeDeps: WakeDeps = {
  run: (bin, args) =>
    underTest()
      ? Promise.resolve({ code: 1, stdout: '', stderr: 'refused under test' })
      : new Promise((resolve) => {
          execFile(bin, args, { timeout: 15_000 }, (err, stdout, stderr) => {
            const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : 1) : 0;
            resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') || (err ? err.message : '') });
          });
        }),
  uid: () => process.getuid?.() ?? 0,
  agentsDir: () => path.join(os.homedir(), 'Library', 'LaunchAgents'),
  read: (f) => {
    try {
      return fs.readFileSync(f, 'utf8');
    } catch {
      return null;
    }
  },
  write: (f, text) => {
    if (underTest()) throw new Error('refused under test');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text, { mode: 0o644 });
  },
  remove: (f) => {
    if (underTest()) throw new Error('refused under test');
    fs.rmSync(f, { force: true });
  },
  tailscale: realTailscaleDeps,
};

/** Where the running app's keeper lives, from its executable; null outside a .app (a dev run). */
export function keeperLaunchFor(execPath: string, appBundle: string | null, home: string): KeeperLaunch | null {
  if (!appBundle) return null;
  return { bin: execPath, script: path.join(appBundle, 'Contents', 'Resources', 'app.asar.unpacked', 'dist', 'keeper.js'), app: appBundle, home };
}

let launch: KeeperLaunch | null = null;
/** app/main.ts says where the packaged app's keeper is. Stays null in a dev run or a test. */
export function setKeeperLaunch(l: KeeperLaunch | null): void {
  launch = l;
}
export const keeperLaunch = (): KeeperLaunch | null => launch;

const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function keeperPlist(l: KeeperLaunch): string {
  const strs = (a: string[]) => a.map((x) => `    <string>${xml(x)}</string>`).join('\n');
  const log = path.join(l.home, 'keeper.log');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${KEEPER_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${strs([l.bin, l.script, '--home', l.home, '--app', l.app])}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>ELECTRON_RUN_AS_NODE</key>
    <string>1</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`;
}

export const plistPath = (deps: WakeDeps): string => path.join(deps.agentsDir(), `${KEEPER_LABEL}.plist`);
const domain = (deps: WakeDeps): string => `gui/${deps.uid()}`;
const service = (deps: WakeDeps): string => `${domain(deps)}/${KEEPER_LABEL}`;
const lastLine = (r: RunResult): string => (r.stderr || r.stdout).trim().split('\n').filter(Boolean).pop()?.slice(0, 200) ?? '';

export interface WakeResult {
  ok: boolean;
  detail?: string;
  approveUrl?: string;
}

async function loaded(deps: WakeDeps): Promise<boolean> {
  return (await deps.run(LAUNCHCTL, ['print', service(deps)])).code === 0;
}

/** Install (or refresh) the LaunchAgent and the serve mapping. Idempotent: an unchanged, loaded agent is left running. */
export async function installWake(l: KeeperLaunch, deps: WakeDeps = realWakeDeps): Promise<WakeResult> {
  const file = plistPath(deps);
  const want = keeperPlist(l);
  let isLoaded = await loaded(deps);
  if (deps.read(file) !== want) {
    try {
      deps.write(file, want);
    } catch (e) {
      return { ok: false, detail: `could not write the LaunchAgent: ${(e as Error).message}` };
    }
    // A changed plist (the app moved, say) only takes effect on a fresh bootstrap.
    if (isLoaded) {
      await deps.run(LAUNCHCTL, ['bootout', service(deps)]);
      isLoaded = false;
    }
  }
  if (!isLoaded) {
    const r = await deps.run(LAUNCHCTL, ['bootstrap', domain(deps), file]);
    if (r.code !== 0) return { ok: false, detail: `launchctl bootstrap failed: ${lastLine(r) || 'exit ' + r.code}` };
  }
  const s = await applyWakeServe(true, KEEPER_PORT, deps.tailscale);
  return s.ok ? { ok: true } : { ok: false, detail: s.detail, ...(s.approveUrl ? { approveUrl: s.approveUrl } : {}) };
}

/** Is anything of ours installed (so a startup with the setting off knows to clean up)? */
export function wakeInstalled(deps: WakeDeps = realWakeDeps): boolean {
  return deps.read(plistPath(deps)) !== null;
}

/** Boot the keeper out, remove its plist and the serve mapping. Every step runs even if one fails. */
export async function removeWake(deps: WakeDeps = realWakeDeps): Promise<WakeResult> {
  const errs: string[] = [];
  if (await loaded(deps)) {
    const r = await deps.run(LAUNCHCTL, ['bootout', service(deps)]);
    if (r.code !== 0) errs.push(`launchctl bootout failed: ${lastLine(r) || 'exit ' + r.code}`);
  }
  try {
    if (wakeInstalled(deps)) deps.remove(plistPath(deps));
  } catch (e) {
    errs.push(`could not remove the LaunchAgent: ${(e as Error).message}`);
  }
  const s = await applyWakeServe(false, KEEPER_PORT, deps.tailscale);
  if (!s.ok) errs.push(s.detail ?? 'tailscale serve off failed');
  return errs.length ? { ok: false, detail: errs.join('; ') } : { ok: true };
}
