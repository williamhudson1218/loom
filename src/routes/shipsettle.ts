import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { defaultGitAsync } from '../git.ts';
import { TOOL_DIR } from '../paths.ts';
import { settle, type SettleDeps } from '../shipsettle.ts';
import { isShipRepo } from '../shipdetail.ts';
import type { RouteCtx, RouteDef } from './index.ts';

// POST /api/ship/settle: the Launch modal's per-file actions on its Not staged
// list (ask owner, send to orchestrator, stage, discard). The logic and its
// guards live in src/shipsettle.ts; server.ts wires the live-world deps.

const execFileAsync = promisify(execFile);

/** Move a path to the macOS Trash: /usr/bin/trash when present, else Finder via osascript (the path rides as argv). */
export async function trashPath(abs: string): Promise<void> {
  if (fs.existsSync('/usr/bin/trash')) {
    await execFileAsync('/usr/bin/trash', [abs], { timeout: 20_000 });
    return;
  }
  await execFileAsync(
    'osascript',
    ['-e', 'on run argv', '-e', 'tell application "Finder" to delete (POSIX file (item 1 of argv) as alias)', '-e', 'end run', abs],
    { timeout: 20_000 },
  );
}

const unwired = async (): Promise<never> => {
  throw new Error('not wired');
};

let wired: SettleDeps = {
  isShipRepo,
  detail: unwired,
  git: defaultGitAsync,
  trash: trashPath,
  discardDir: path.join(TOOL_DIR, 'discarded'),
  live: () => ({}),
  chatName: (k) => k.slice(k.indexOf(':') + 1, k.indexOf(':') + 9),
  focused: () => null,
  send: () => ({ ok: false, detail: 'not wired' }),
  queue: () => {
    throw new Error('not wired');
  },
  resume: async () => ({ ok: false, detail: 'not wired' }),
  stage: unwired,
  orchSid: () => null,
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms).unref?.()),
};

export function setSettleDeps(next: Partial<SettleDeps>): SettleDeps {
  const prev = wired;
  wired = { ...wired, ...next };
  return prev;
}

export function makeSettleRoutes(over: Partial<SettleDeps> = {}): RouteDef[] {
  const handler = async ({ json, body }: RouteCtx): Promise<void> => {
    const b = await body();
    if (!b) return json(400, { ok: false, detail: 'bad body' });
    const r = await settle({ ...wired, ...over }, {
      repo: typeof b.repo === 'string' ? b.repo : '',
      action: typeof b.action === 'string' ? b.action : '',
      paths: b.paths,
      key: b.key,
    });
    const { pending: _pending, ...out } = r.body;
    json(r.status, out);
  };
  return [{ method: 'POST', path: '/api/ship/settle', kind: 'browser', handler }];
}

export const routes: RouteDef[] = makeSettleRoutes();
