import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DeviceStore, setDeviceStore } from '../src/mobile/devices.ts';
import { MOBILE_ROUTES, setAwakeFns } from '../src/mobile/api.ts';
import type { RouteCtx } from '../src/routes/index.ts';

let server: http.Server;
let port = 0;
let cookie = '';
let prev: ReturnType<typeof setAwakeFns>;
const state = { until: null as number | null, ready: true, leftover: false };
const calls: string[] = [];

beforeAll(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-awake-dev-'));
  const store = new DeviceStore({ file: path.join(dir, 'devices.json') });
  setDeviceStore(store);
  const r = store.requestPairing(store.startPairing().code, 'Phone');
  if (!r.ok) throw new Error(r.detail);
  store.approve(r.pending_id);
  cookie = store.pairStatus(r.pending_id, r.claim).cookie!;
  prev = setAwakeFns({
    status: async () => ({ run: state.until ? { id: 'aa', until: state.until } : null, ready: state.ready, leftover: state.leftover }),
    start: async (minutes) => {
      calls.push(`start ${minutes}`);
      if (!state.ready) return { ok: false, detail: 'Start it once from the Loom menu bar icon on your Mac first.' };
      state.until = Date.now() + minutes * 60_000;
      return { ok: true };
    },
    stop: () => {
      calls.push('stop');
      state.until = null;
    },
    restore: async () => {
      calls.push('restore');
      return state.ready;
    },
  });
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const route = MOBILE_ROUTES.find((x) => x.path === url.pathname && x.method === req.method);
    const ctx = {
      req,
      res,
      url,
      json: (code: number, body: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      },
      body: () =>
        new Promise((resolve) => {
          let s = '';
          req.on('data', (c) => (s += c));
          req.on('end', () => {
            try {
              resolve(JSON.parse(s));
            } catch {
              resolve(null);
            }
          });
        }),
    } as unknown as RouteCtx;
    Promise.resolve(route!.handler!(ctx)).catch((e) => ctx.json(500, { detail: String(e) }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
});
afterAll(async () => {
  setAwakeFns(prev);
  setDeviceStore(null);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function call(method: string, body?: unknown): Promise<{ status: number; body: Record<string, any> }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: '/m/api/awake', agent: false, headers: { cookie: `loom_device=${cookie}`, 'content-type': 'application/json' } }, (res) => {
      let s = '';
      res.on('data', (c) => (s += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(s) }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

describe('stay awake from the phone', () => {
  it('reports the run with the Mac\'s clock, and starts and stops it', async () => {
    const idle = await call('GET');
    expect(idle.body).toMatchObject({ ok: true, until: null, ready: true, leftover: false });
    expect(idle.body.choices.map((c: { minutes: number }) => c.minutes)).toEqual([30, 60, 120, 240]);
    expect(typeof idle.body.now).toBe('number');

    const on = await call('POST', { minutes: 60 });
    expect(on.status).toBe(200);
    expect(on.body.until - on.body.now).toBeGreaterThan(59 * 60_000);

    const off = await call('POST', { stop: true });
    expect(off.body.until).toBeNull();
    expect(calls).toEqual(['start 60', 'stop']);
  });

  it('refuses a time that is not offered, and says what to do before the one-time setup', async () => {
    calls.length = 0;
    expect((await call('POST', { minutes: 9999 })).status).toBe(400);
    expect((await call('POST', {})).status).toBe(400);
    expect(calls).toEqual([]);
    state.ready = false;
    const r = await call('POST', { minutes: 30 });
    expect(r.status).toBe(409);
    expect(r.body.detail).toMatch(/menu bar icon on your Mac/);
    expect((await call('POST', { restore: true })).status).toBe(409);
    state.ready = true;
    expect((await call('POST', { restore: true })).status).toBe(200);
  });
});
