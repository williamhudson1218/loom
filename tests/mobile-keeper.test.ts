import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { DeviceStore, setDeviceStore } from '../src/mobile/devices.ts';
import { AUTH_FAIL_RATE, START_REOPEN_MS, START_WAIT_MS, createKeeper, type KeeperDeps } from '../src/mobile/keeper.ts';
import { KEEPER_LABEL, installWake, keeperLaunchFor, keeperPlist, removeWake, type KeeperLaunch, type WakeDeps } from '../src/mobile/wake.ts';
import { applyWakeServe, clearLeftoverServe, serveIsLoomOnly, type TailscaleDeps } from '../src/mobile/tailscale.ts';
import { phoneAccessView, phoneWakeView, reapplyPhoneAccess, resetPhoneAccessCache, setMobileDeps, setPhoneAccess, setPhoneWake, type MobileDeps } from '../src/mobile/api.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'loom-keeper-'));
const TAILNET = 'mac.example-tailnet.ts.net';

/** A paired device's cookie value, minted the way a real phone gets one. */
function pairedCookie(s: DeviceStore): string {
  const c = s.startPairing();
  const r = s.requestPairing(c.code, 'Test phone');
  if (!r.ok) throw new Error('pairing failed');
  s.approve(r.pending_id);
  const st = s.pairStatus(r.pending_id, r.claim);
  if (!st.cookie) throw new Error('no cookie');
  return st.cookie;
}

describe('the keeper (Start Loom from the phone)', () => {
  let server: http.Server;
  let base = '';
  let port = 0;
  let store: DeviceStore;
  let cookie = '';
  let up = false;
  let opens: string[] = [];
  let openCode = 0;
  let upAfterOpenPolls = 2;
  let clock = 1_000_000;
  let over: Partial<KeeperDeps> = {};

  beforeEach(async () => {
    store = new DeviceStore({ file: path.join(tmp(), 'devices.json') });
    store.setPhoneAccess({ on: true, host: TAILNET });
    cookie = pairedCookie(store);
    up = false;
    opens = [];
    openCode = 0;
    upAfterOpenPolls = 2;
    clock = 1_000_000;
    over = {};
    let polls = 0;
    let keeper: ReturnType<typeof createKeeper> | null = null;
    server = http.createServer((req, res) => keeper!.handle(req, res));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as AddressInfo).port;
    base = `http://127.0.0.1:${port}`;
    const deps: KeeperDeps = {
      port,
      app: '/Applications/Loom.app',
      verify: (c) => store.verify(c) !== null,
      tailnetHost: () => {
        const w = store.phoneAccess();
        return w.on && w.host ? w.host : null;
      },
      loomUp: async () => {
        if (!up && opens.length && ++polls > upAfterOpenPolls) up = true;
        return up;
      },
      open: async (app) => {
        opens.push(app);
        polls = 0;
        return { code: openCode, stdout: '', stderr: openCode ? 'LSOpenURLsWithRole() failed' : '' };
      },
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      log: () => {},
    };
    keeper = createKeeper(new Proxy(deps, { get: (t, k) => (k in over ? over[k as keyof KeeperDeps] : t[k as keyof KeeperDeps]) }));
  });
  afterEach(() => new Promise<void>((r) => server.close(() => r())));

  const start = (o: { cookie?: string; origin?: string; host?: string } = {}) =>
    new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
      const headers: Record<string, string> = { origin: o.origin ?? base };
      if (o.cookie !== undefined) headers.cookie = o.cookie;
      if (o.host) headers.host = o.host;
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/m/wake/start', headers }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(b || '{}') }));
      });
      req.on('error', reject);
      req.end();
    });
  const get = (p: string, host?: string) =>
    new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: p, headers: host ? { host } : {} }, (res) => {
          let b = '';
          res.on('data', (c) => (b += c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(b || '{}') }));
        })
        .on('error', reject);
    });

  it('reports whether Loom is running', async () => {
    expect(await get('/m/wake/status')).toEqual({ status: 200, json: { loom: 'down' } });
    up = true;
    expect(await get('/m/wake/status')).toEqual({ status: 200, json: { loom: 'running' } });
    expect((await get('/m/wake/status', TAILNET)).status).toBe(200);
  });

  it('answers only its two routes', async () => {
    for (const p of ['/', '/m/wake', '/m/wake/', '/m/wake/start', '/m/wake/status?x=1', '/m/wake/status/', '/m/api/me', '/api/health', '/m/wake/../api/me']) {
      expect((await get(p)).status, p).toBe(404);
    }
    const post = await new Promise<number>((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/m/wake/status', headers: { origin: base, cookie: `loom_device=${cookie}` } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.end();
    });
    expect(post).toBe(404);
    expect(opens).toEqual([]);
  });

  it('refuses a foreign Host', async () => {
    expect((await get('/m/wake/status', 'evil.example')).status).toBe(403);
    expect((await start({ cookie: `loom_device=${cookie}`, host: 'evil.example' })).status).toBe(403);
    store.setPhoneAccess({ on: false, host: TAILNET });
    expect((await get('/m/wake/status', TAILNET)).status).toBe(403);
  });

  it('needs a paired device cookie to start Loom', async () => {
    expect((await start()).status).toBe(401);
    expect((await start({ cookie: 'loom_device=0123456789abcdef.' + 'A'.repeat(43) })).status).toBe(401);
    expect((await start({ cookie: `loom_device=${cookie}x` })).status).toBe(401);
    const id = cookie.split('.')[0];
    store.revoke(id);
    expect((await start({ cookie: `loom_device=${cookie}` })).status).toBe(401);
    expect(opens).toEqual([]);
  });

  it('needs the request’s own Origin', async () => {
    expect((await start({ cookie: `loom_device=${cookie}`, origin: 'https://evil.example' })).status).toBe(403);
    expect((await start({ cookie: `loom_device=${cookie}`, origin: '' })).status).toBe(403);
    // Through tailscale serve: Host is the tailnet name and the Origin its https origin.
    expect((await start({ cookie: `loom_device=${cookie}`, host: TAILNET, origin: base })).status).toBe(403);
    expect(opens).toEqual([]);
    const r = await start({ cookie: `loom_device=${cookie}`, host: TAILNET, origin: `https://${TAILNET}` });
    expect(r).toEqual({ status: 200, json: { ok: true, loom: 'running', started: true } });
  });

  it('opens Loom and waits for /api/health', async () => {
    const r = await start({ cookie: `other=1; loom_device=${cookie}` });
    expect(r).toEqual({ status: 200, json: { ok: true, loom: 'running', started: true } });
    expect(opens).toEqual(['/Applications/Loom.app']);
    // Already running: nothing opened.
    expect(await start({ cookie: `loom_device=${cookie}` })).toEqual({ status: 200, json: { ok: true, loom: 'running', started: false } });
    expect(opens.length).toBe(1);
  });

  it('reports an open that fails, and a Loom that never answers', async () => {
    openCode = 1;
    const a = await start({ cookie: `loom_device=${cookie}` });
    expect(a.status).toBe(502);
    expect(a.json).toMatchObject({ ok: false, loom: 'down' });
    expect(String(a.json.detail)).toContain('open failed');
    openCode = 0;
    upAfterOpenPolls = Infinity;
    const t0 = clock;
    const b = await start({ cookie: `loom_device=${cookie}` });
    expect(b.status).toBe(504);
    expect(clock - t0).toBeGreaterThanOrEqual(START_WAIT_MS);
    // A Loom that isn't up is opened again every START_REOPEN_MS (an open during a quit is lost).
    expect(opens.length - 2).toBe(Math.floor(START_WAIT_MS / START_REOPEN_MS));
  });

  it('runs one start at a time', async () => {
    const [a, b] = await Promise.all([start({ cookie: `loom_device=${cookie}` }), start({ cookie: `loom_device=${cookie}` })]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(opens.length).toBe(1);
  });

  it('locks /start after repeated bad cookies', async () => {
    for (let i = 0; i < AUTH_FAIL_RATE.max; i++) expect((await start({ cookie: 'loom_device=nope' })).status).toBe(401);
    expect((await start({ cookie: `loom_device=${cookie}` })).status).toBe(429);
    expect(opens).toEqual([]);
    clock += AUTH_FAIL_RATE.windowMs;
    expect((await start({ cookie: `loom_device=${cookie}` })).status).toBe(200);
  });

  it('caps every start attempt, valid or not', async () => {
    up = true;
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await start({ cookie: `loom_device=${cookie}` })).status;
    expect(last).toBe(429);
  });

  it('says why when it does not know the app', async () => {
    over = { app: null };
    const r = await start({ cookie: `loom_device=${cookie}` });
    expect(r.status).toBe(503);
    expect(opens).toEqual([]);
  });
});

/* ------------------------------------------------------------------ LaunchAgent + serve */

function fakeTailscale(o: { offStderr?: string; offCode?: number; status?: string } = {}) {
  const runs: string[][] = [];
  const deps: TailscaleDeps = {
    exists: (f) => f === '/opt/homebrew/bin/tailscale',
    run: async (_b, args) => {
      runs.push(args);
      if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: TAILNET + '.' } }), stderr: '' };
      if (args[1] === 'status') return { code: 0, stdout: o.status ?? '{}', stderr: '' };
      if (args.includes('off') && args.some((a) => a.startsWith('--set-path'))) return { code: o.offCode ?? 0, stdout: '', stderr: o.offStderr ?? '' };
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  return { deps, runs };
}

function fakeWake(o: { loaded?: boolean; bootstrapCode?: number; ts?: ReturnType<typeof fakeTailscale> } = {}) {
  const files = new Map<string, string>();
  const runs: string[][] = [];
  let loaded = o.loaded ?? false;
  const ts = o.ts ?? fakeTailscale();
  const deps: WakeDeps = {
    run: async (bin, args) => {
      runs.push([bin, ...args]);
      if (args[0] === 'print') return { code: loaded ? 0 : 113, stdout: '', stderr: loaded ? '' : 'Could not find service' };
      if (args[0] === 'bootstrap') {
        if (o.bootstrapCode) return { code: o.bootstrapCode, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' };
        loaded = true;
      }
      if (args[0] === 'bootout') loaded = false;
      return { code: 0, stdout: '', stderr: '' };
    },
    uid: () => 501,
    agentsDir: () => '/fake/Library/LaunchAgents',
    read: (f) => files.get(f) ?? null,
    write: (f, t) => void files.set(f, t),
    remove: (f) => void files.delete(f),
    tailscale: ts.deps,
  };
  return { deps, files, runs, ts, isLoaded: () => loaded };
}

const LAUNCH: KeeperLaunch = keeperLaunchFor('/Applications/Loom.app/Contents/MacOS/Loom', '/Applications/Loom.app', '/fake/home/.loom')!;
const PLIST = `/fake/Library/LaunchAgents/${KEEPER_LABEL}.plist`;

describe('the keeper LaunchAgent', () => {
  it('points at the bundle’s own binary and unpacked keeper.js', () => {
    expect(LAUNCH).toEqual({
      bin: '/Applications/Loom.app/Contents/MacOS/Loom',
      script: '/Applications/Loom.app/Contents/Resources/app.asar.unpacked/dist/keeper.js',
      app: '/Applications/Loom.app',
      home: '/fake/home/.loom',
    });
    expect(keeperLaunchFor('/x/electron', null, '/h')).toBeNull();
    const p = keeperPlist(LAUNCH);
    for (const s of ['<string>com.loom.loom-keeper</string>', '<key>RunAtLoad</key>\n  <true/>', '<key>KeepAlive</key>\n  <true/>', '<key>ELECTRON_RUN_AS_NODE</key>\n    <string>1</string>', '<string>/Applications/Loom.app/Contents/Resources/app.asar.unpacked/dist/keeper.js</string>', '<string>--app</string>']) {
      expect(p).toContain(s);
    }
    expect(keeperPlist({ ...LAUNCH, home: '/a&b/<c>' })).toContain('<string>/a&amp;b/&lt;c&gt;</string>');
  });

  it('installs: plist, bootstrap, then the /m/wake serve path', async () => {
    const f = fakeWake();
    expect(await installWake(LAUNCH, f.deps)).toEqual({ ok: true });
    expect(f.files.get(PLIST)).toBe(keeperPlist(LAUNCH));
    expect(f.runs).toEqual([
      ['/bin/launchctl', 'print', `gui/501/${KEEPER_LABEL}`],
      ['/bin/launchctl', 'bootstrap', 'gui/501', PLIST],
    ]);
    expect(f.ts.runs).toEqual([['serve', '--bg', '--https=443', '--set-path=/m/wake', 'http://127.0.0.1:4316/m/wake']]);
    expect(f.ts.runs.flat().some((a) => /funnel/i.test(a))).toBe(false);
  });

  it('leaves an unchanged running agent alone, and re-bootstraps a changed one', async () => {
    const f = fakeWake({ loaded: true });
    f.files.set(PLIST, keeperPlist(LAUNCH));
    await installWake(LAUNCH, f.deps);
    expect(f.runs.map((r) => r[1])).toEqual(['print']);
    f.runs.length = 0;
    await installWake({ ...LAUNCH, app: '/opt/elsewhere/Loom.app' }, f.deps);
    expect(f.runs.map((r) => r[1])).toEqual(['print', 'bootout', 'bootstrap']);
    expect(f.files.get(PLIST)).toContain('/opt/elsewhere/Loom.app');
  });

  it('reports a bootstrap failure without touching serve', async () => {
    const f = fakeWake({ bootstrapCode: 5 });
    const r = await installWake(LAUNCH, f.deps);
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('Input/output error');
    expect(f.ts.runs).toEqual([]);
  });

  it('removes: bootout, the plist, and the serve path (absent is fine)', async () => {
    const f = fakeWake({ loaded: true, ts: fakeTailscale({ offCode: 1, offStderr: 'error: handler does not exist' }) });
    f.files.set(PLIST, 'x');
    expect(await removeWake(f.deps)).toEqual({ ok: true });
    expect(f.runs).toEqual([
      ['/bin/launchctl', 'print', `gui/501/${KEEPER_LABEL}`],
      ['/bin/launchctl', 'bootout', `gui/501/${KEEPER_LABEL}`],
    ]);
    expect(f.files.has(PLIST)).toBe(false);
    expect(f.ts.runs).toEqual([['serve', '--https=443', '--set-path=/m/wake', 'off']]);
  });

  it('applyWakeServe surfaces a real serve failure', async () => {
    const ts = fakeTailscale({ offCode: 1, offStderr: 'permission denied' });
    expect(await applyWakeServe(false, 4316, ts.deps)).toMatchObject({ ok: false, detail: 'permission denied' });
    expect(await applyWakeServe(true, 4316, { exists: () => false, run: async () => ({ code: 0, stdout: '', stderr: '' }) })).toMatchObject({ ok: false });
    expect(await applyWakeServe(false, 4316, { exists: () => false, run: async () => ({ code: 0, stdout: '', stderr: '' }) })).toEqual({ ok: true });
  });
});

describe('leftover serve with the keeper path', () => {
  const web = (handlers: Record<string, { Proxy?: string }>) => JSON.stringify({ Web: { [`${TAILNET}:443`]: { Handlers: handlers } } });
  it('counts the keeper mapping as Loom’s, only at /m/wake to the keeper port', () => {
    const both = web({ '/': { Proxy: 'http://127.0.0.1:4317' }, '/m/wake': { Proxy: 'http://127.0.0.1:4316/m/wake' } });
    expect(serveIsLoomOnly(both, [4317], 4316)).toBe(true);
    expect(serveIsLoomOnly(both, [4317])).toBe(false);
    expect(serveIsLoomOnly(web({ '/': { Proxy: 'http://127.0.0.1:4317' }, '/m/wake': { Proxy: 'http://127.0.0.1:3000/m/wake' } }), [4317], 4316)).toBe(false);
    expect(serveIsLoomOnly(web({ '/': { Proxy: 'http://127.0.0.1:4317' }, '/other': { Proxy: 'http://127.0.0.1:4316/m/wake' } }), [4317], 4316)).toBe(false);
  });
  it('turns both off', async () => {
    const ts = fakeTailscale({ status: web({ '/': { Proxy: 'http://127.0.0.1:4317' }, '/m/wake': { Proxy: 'http://127.0.0.1:4316/m/wake' } }) });
    expect(await clearLeftoverServe([4317], ts.deps, 4316)).toBe(true);
    expect(ts.runs).toEqual([['serve', 'status', '--json'], ['serve', '--https=443', 'off'], ['serve', '--https=443', '--set-path=/m/wake', 'off']]);
  });
});

/* ------------------------------------------------------------------ the setting */

describe('phone_wake setting', () => {
  let store: DeviceStore;
  let prev: MobileDeps;
  let f: ReturnType<typeof fakeWake>;
  let launch: KeeperLaunch | null;
  beforeEach(() => {
    store = new DeviceStore({ file: path.join(tmp(), 'devices.json') });
    setDeviceStore(store);
    resetPhoneAccessCache();
    f = fakeWake();
    launch = LAUNCH;
    prev = setMobileDeps({ tailscale: f.ts.deps, wake: f.deps, keeper: () => launch, port: () => 4317 });
  });
  afterEach(() => {
    setMobileDeps(prev);
    setDeviceStore(null);
    resetPhoneAccessCache();
  });

  it('is off when absent (an install from before it)', async () => {
    fs.writeFileSync(store.file, JSON.stringify({ devices: [], phone_access: { on: true, host: TAILNET } }));
    expect(store.phoneWake()).toBe(false);
    await reapplyPhoneAccess();
    expect(f.files.size).toBe(0);
    expect(f.runs).toEqual([]);
    expect(phoneWakeView()).toEqual({ on: false, available: true });
  });

  it('turning Phone access on ticks it and installs the keeper', async () => {
    await setPhoneAccess(true);
    expect(store.phoneWake()).toBe(true);
    expect(f.files.get(PLIST)).toBe(keeperPlist(LAUNCH));
    expect(f.isLoaded()).toBe(true);
    expect(f.ts.runs).toContainEqual(['serve', '--bg', '--https=443', '--set-path=/m/wake', 'http://127.0.0.1:4316/m/wake']);
  });

  it('keeps an existing install’s choice when Phone access is re-applied', async () => {
    store.setPhoneAccess({ on: true, host: TAILNET });
    store.setPhoneWake(false);
    await setPhoneAccess(true);
    expect(store.phoneWake()).toBe(false);
    expect(f.files.size).toBe(0);
  });

  it('the checkbox installs and removes; it needs Phone access', async () => {
    expect(await setPhoneWake(true)).toMatchObject({ ok: false });
    expect(store.phoneWake()).toBe(false);
    store.setPhoneAccess({ on: true, host: TAILNET });
    expect(await setPhoneWake(true)).toEqual({ ok: true });
    expect(f.isLoaded()).toBe(true);
    expect(await setPhoneWake(false)).toEqual({ ok: true });
    expect(f.isLoaded()).toBe(false);
    expect(f.files.size).toBe(0);
    expect(f.ts.runs.at(-1)).toEqual(['serve', '--https=443', '--set-path=/m/wake', 'off']);
  });

  it('turning Phone access off removes the keeper and its path', async () => {
    await setPhoneAccess(true);
    await setPhoneAccess(false);
    expect(f.isLoaded()).toBe(false);
    expect(f.files.size).toBe(0);
    expect(f.ts.runs.at(-1)).toEqual(['serve', '--https=443', '--set-path=/m/wake', 'off']);
  });

  it('a startup with Phone access off cleans up a left-behind keeper', async () => {
    f.files.set(PLIST, 'old');
    await reapplyPhoneAccess();
    expect(f.files.size).toBe(0);
  });

  it('a dev run cannot install it, and says so', async () => {
    launch = null;
    store.setPhoneAccess({ on: true, host: TAILNET });
    const r = await setPhoneWake(true);
    expect(r.ok).toBe(false);
    expect(f.files.size).toBe(0);
    expect(phoneWakeView()).toMatchObject({ on: true, available: false, detail: expect.stringContaining('installed Loom app') });
  });
});

describe('phone access view', () => {
  afterEach(() => {
    setDeviceStore(null);
    resetPhoneAccessCache();
  });
  it('a failed status read clears once Tailscale answers again', async () => {
    const store = new DeviceStore({ file: path.join(tmp(), 'devices.json') });
    setDeviceStore(store);
    store.setPhoneAccess({ on: true, host: TAILNET });
    resetPhoneAccessCache();
    let up = false;
    const good = fakeTailscale().deps;
    const prev = setMobileDeps({
      tailscale: { exists: good.exists, run: async (b, a) => (up ? good.run(b, a) : { code: 0, stdout: 'The Tailscale GUI failed to start', stderr: '' }) },
    });
    try {
      const bad = await phoneAccessView();
      expect(bad).toMatchObject({ on: true, state: 'error', detail: 'The Tailscale GUI failed to start' });
      up = true;
      // Past the 30 s re-check window, with the cached error still in place.
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now + 31_000);
      expect(await phoneAccessView()).toMatchObject({ on: true, state: 'on' });
    } finally {
      vi.restoreAllMocks();
      setMobileDeps(prev);
    }
  });
});
