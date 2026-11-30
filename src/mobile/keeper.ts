import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { DeviceStore, deviceCookie } from './devices.ts';
import { readServerJson } from '../serverjson.ts';

// The keeper: a tiny always-on process that lets a paired phone start Loom when
// Loom isn't running. launchd runs it (src/mobile/wake.ts writes the LaunchAgent)
// as dist/keeper.js under Loom's own binary with ELECTRON_RUN_AS_NODE=1, so it
// lives on when Loom quits, crashes or is updated.
//
// It listens on 127.0.0.1:KEEPER_PORT only; `tailscale serve` maps
// https://<mac>.<tailnet>.ts.net/m/wake/ to it, beside the / → Loom mapping, so
// it still answers when Loom (and Loom's mapping) is down. It serves exactly two
// routes and nothing else:
//
//   GET  /m/wake/status   {loom: 'running'|'down'}   no auth (one bit, nothing to steal)
//   POST /m/wake/start    the phone's loom_device cookie, verified against
//                         devices.json by DeviceStore.verify (the same hash and
//                         constant-time compare Loom's own gate uses); rate-limited.
//                         Loom down: `open -a <Loom.app>` (again every 8 s), then wait
//                         up to 45 s for /api/health to answer.
//
// Node built-ins only. Every dependency is injected so tests never run `open`.

/** One below Loom's default range (4317-4326). */
export const KEEPER_PORT = 4316;
export const WAKE_MOUNT = '/m/wake';
export const STATUS_PATH = WAKE_MOUNT + '/status';
export const START_PATH = WAKE_MOUNT + '/start';
// Under Safari's 60 s request timeout, with the reply's trip back over Tailscale to spare.
export const START_WAIT_MS = 45_000;
/** While Loom isn't up, `open -a` again this often: an open that lands while a quitting Loom
 * is still on its way out only activates the dying process, and nothing new starts. */
export const START_REOPEN_MS = 8_000;
export const START_POLL_MS = 1_000;

/** Every POST to /start, valid or not: at most this many a minute. */
export const START_RATE = { max: 10, windowMs: 60_000 };
/** Bad or missing cookies: this many in the window locks /start for the rest of it. */
export const AUTH_FAIL_RATE = { max: 5, windowMs: 15 * 60_000 };

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface KeeperDeps {
  port: number;
  /** The Loom.app bundle `open -a` starts; null when unknown (start then fails with a reason). */
  app: string | null;
  /** True when the loom_device cookie value names a paired device. */
  verify(cookie: string | null): boolean;
  /** The Mac's tailnet name while Phone access is on, else null. */
  tailnetHost(): string | null;
  /** Does Loom answer /api/health right now? */
  loomUp(): Promise<boolean>;
  open(app: string): Promise<RunResult>;
  now(): number;
  sleep(ms: number): Promise<void>;
  log(msg: string): void;
}

/** A sliding window of event times. */
export class Window {
  private at: number[] = [];
  constructor(
    private readonly max: number,
    private readonly ms: number,
  ) {}
  private prune(now: number): void {
    while (this.at.length && now - this.at[0] >= this.ms) this.at.shift();
  }
  full(now: number): boolean {
    this.prune(now);
    return this.at.length >= this.max;
  }
  add(now: number): void {
    this.prune(now);
    this.at.push(now);
  }
}

export interface StartOutcome {
  status: number;
  body: { ok: boolean; loom: 'running' | 'down'; started?: boolean; detail?: string };
}

export interface Keeper {
  handle(req: http.IncomingMessage, res: http.ServerResponse): void;
  /** The start flow alone, after auth (tests). */
  start(): Promise<StartOutcome>;
}

export function createKeeper(deps: KeeperDeps): Keeper {
  const posts = new Window(START_RATE.max, START_RATE.windowMs);
  const fails = new Window(AUTH_FAIL_RATE.max, AUTH_FAIL_RATE.windowMs);
  let inflight: Promise<StartOutcome> | null = null;

  const local = [`127.0.0.1:${deps.port}`, `localhost:${deps.port}`];
  /** The Host is this keeper's loopback address, or the tailnet name tailscale serve forwards. */
  function hostOk(req: http.IncomingMessage): { ok: boolean; origin: string[] } {
    const host = (req.headers.host ?? '').toLowerCase();
    if (local.includes(host)) return { ok: true, origin: local.map((h) => 'http://' + h) };
    const t = deps.tailnetHost();
    if (t && (host === t || host === `${t}:443`)) return { ok: true, origin: [`https://${t}`] };
    return { ok: false, origin: [] };
  }

  async function runStart(): Promise<StartOutcome> {
    if (await deps.loomUp()) return { status: 200, body: { ok: true, loom: 'running', started: false } };
    if (!deps.app) return { status: 503, body: { ok: false, loom: 'down', detail: 'the keeper does not know where Loom.app is' } };
    deps.log(`starting ${path.basename(deps.app)}`);
    const r = await deps.open(deps.app);
    if (r.code !== 0) {
      const detail = 'open failed: ' + ((r.stderr || r.stdout).trim().split('\n').pop() ?? '').slice(0, 200);
      deps.log(detail);
      return { status: 502, body: { ok: false, loom: 'down', detail } };
    }
    const deadline = deps.now() + START_WAIT_MS;
    let reopenAt = deps.now() + START_REOPEN_MS;
    while (deps.now() < deadline) {
      if (await deps.loomUp()) {
        deps.log('Loom answered /api/health');
        return { status: 200, body: { ok: true, loom: 'running', started: true } };
      }
      if (deps.now() >= reopenAt) {
        reopenAt = deps.now() + START_REOPEN_MS;
        deps.log('Loom not up yet: opening it again');
        await deps.open(deps.app);
      }
      await deps.sleep(START_POLL_MS);
    }
    deps.log(`Loom did not answer within ${START_WAIT_MS / 1000}s`);
    return { status: 504, body: { ok: false, loom: 'down', detail: `Loom was opened but did not answer within ${START_WAIT_MS / 1000} seconds` } };
  }

  /** One start at a time: a second tap waits on the first. */
  function start(): Promise<StartOutcome> {
    inflight ??= runStart()
      .catch((e): StartOutcome => ({ status: 500, body: { ok: false, loom: 'down', detail: (e as Error).message } }))
      .finally(() => {
        inflight = null;
      });
    return inflight;
  }

  function send(res: http.ServerResponse, status: number, body: unknown): void {
    const s = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(s),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(s);
  }

  function handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const method = (req.method ?? 'GET').toUpperCase();
    // The path alone; a query string makes it a different route (404), not the same one.
    const p = req.url ?? '';
    const route = method === 'GET' && p === STATUS_PATH ? 'status' : method === 'POST' && p === START_PATH ? 'start' : null;
    if (!route) return send(res, 404, { ok: false, detail: 'not found' });
    const h = hostOk(req);
    if (!h.ok) return send(res, 403, { ok: false, detail: 'bad host' });
    if (route === 'status') {
      void deps.loomUp().then(
        (up) => send(res, 200, { loom: up ? 'running' : 'down' }),
        () => send(res, 200, { loom: 'down' }),
      );
      return;
    }
    const now = deps.now();
    if (fails.full(now) || posts.full(now)) return send(res, 429, { ok: false, detail: 'too many tries: wait a few minutes' });
    posts.add(now);
    if (!h.origin.includes(String(req.headers.origin ?? ''))) return send(res, 403, { ok: false, detail: 'bad origin' });
    if (!deps.verify(deviceCookie(req.headers.cookie))) {
      fails.add(now);
      deps.log('refused a start with no valid device cookie');
      return send(res, 401, { ok: false, detail: 'not paired' });
    }
    void start().then((o) => send(res, o.status, o.body));
  }

  return { handle, start };
}

/* ------------------------------------------------------------------ real wiring */

/** Loom's /api/health on the port in $LOOM_HOME/server.json, answered by that pid. */
export async function loomHealthy(home: string, timeoutMs = 2_000): Promise<boolean> {
  const info = readServerJson(home);
  if (!info) return false;
  try {
    const r = await fetch(`http://127.0.0.1:${info.port}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return false;
    const j = (await r.json()) as { ok?: boolean; pid?: number };
    return j.ok === true && j.pid === info.pid;
  } catch {
    return false;
  }
}

export function realKeeperDeps(o: { home: string; app: string | null; port?: number; log?: (m: string) => void }): KeeperDeps {
  const store = new DeviceStore({ file: path.join(o.home, 'devices.json') });
  return {
    port: o.port ?? KEEPER_PORT,
    app: o.app,
    verify: (c) => store.verify(c) !== null,
    tailnetHost: () => {
      const w = store.phoneAccess();
      return w.on && w.host ? w.host : null;
    },
    loomUp: () => loomHealthy(o.home),
    open: (app) =>
      new Promise((resolve) => {
        execFile('/usr/bin/open', ['-a', app], { timeout: 15_000 }, (err, stdout, stderr) => {
          resolve({ code: err ? 1 : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') || (err ? err.message : '') });
        });
      }),
    now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: o.log ?? ((m) => console.error(`[loom-keeper] ${new Date().toISOString()} ${m}`)),
  };
}

/** Listen on 127.0.0.1 only. Resolves once listening. */
export function startKeeper(deps: KeeperDeps): Promise<http.Server> {
  const k = createKeeper(deps);
  const server = http.createServer((req, res) => k.handle(req, res));
  server.headersTimeout = 10_000;
  server.requestTimeout = START_WAIT_MS + 20_000;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(deps.port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}
