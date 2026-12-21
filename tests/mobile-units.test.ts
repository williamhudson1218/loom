import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPublicKey, verify } from 'node:crypto';
import { CODE_ALPHABET, CODE_TTL_MS, DeviceStore, PENDING_TTL_MS, cleanName, deviceCookie, formatCode } from '../src/mobile/devices.ts';
import { encryptPayload, generateVapidKeys, loadVapidKeys, sendPush, validSubscription, vapidAuthorization } from '../src/mobile/webpush.ts';
import { applyServe, clearLeftoverServe, serveIsLoomOnly, tailscaleStatus, type TailscaleDeps } from '../src/mobile/tailscale.ts';
import { DraftWatch, PushDispatcher, chatEventPush, inPushQuiet, parseHidIdle, type PushDeps } from '../src/mobile/push-triggers.ts';
import { chatLinks, draftKind, draftUrl, statusOf, isStaleAge, paneTopics, isClaudeCommand, mobileTranscript, transcriptPage, outboxPayload, sessionsPayload, setSlackDirForTests, toolLine, type MobileChat } from '../src/mobile/api.ts';
import type { Device } from '../src/mobile/devices.ts';
import type { Draft } from '../src/outbox.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'loom-mobile-u-'));

describe('DeviceStore pairing', () => {
  const mk = () => {
    let now = 1_000_000;
    const s = new DeviceStore({ file: path.join(tmp(), 'devices.json'), now: () => now });
    return { s, tick: (ms: number) => (now += ms) };
  };

  it('makes 8-character codes from the unambiguous alphabet, one live at a time', () => {
    const { s } = mk();
    const a = s.startPairing();
    expect(a.code).toMatch(new RegExp(`^[${CODE_ALPHABET}]{8}$`));
    expect(formatCode(a.code)).toMatch(/^.{4}-.{4}$/);
    const b = s.startPairing();
    expect(s.liveCode()?.code).toBe(b.code);
    if (a.code !== b.code) expect(s.requestPairing(a.code, 'x').ok).toBe(false);
  });

  it('expires the code after five minutes and pending requests after ten', () => {
    const { s, tick } = mk();
    const c = s.startPairing();
    tick(CODE_TTL_MS);
    expect(s.requestPairing(c.code, 'late')).toMatchObject({ ok: false, status: 400 });
    const c2 = s.startPairing();
    const r = s.requestPairing(formatCode(c2.code).toLowerCase(), 'phone');
    expect(r.ok).toBe(true);
    expect(s.pendingRequests().length).toBe(1);
    tick(PENDING_TTL_MS);
    expect(s.pendingRequests()).toEqual([]);
    if (r.ok) expect(s.pairStatus(r.pending_id, r.claim).state).toBe('expired');
  });

  it('a correct code is used up, so a second phone cannot ride it', () => {
    const { s } = mk();
    const c = s.startPairing();
    expect(s.requestPairing(c.code, 'one').ok).toBe(true);
    expect(s.requestPairing(c.code, 'two').ok).toBe(false);
  });

  it('only approval mints a device, and a revoke before collection means no cookie', () => {
    const { s } = mk();
    const c = s.startPairing();
    const r = s.requestPairing(c.code, 'phone');
    if (!r.ok) throw new Error('pair');
    expect(s.devices()).toEqual([]);
    const dev = s.approve(r.pending_id)!;
    expect(s.devices().length).toBe(1);
    s.revoke(dev.id);
    expect(s.pairStatus(r.pending_id, r.claim).state).toBe('expired');
  });

  it('verifies cookies by hash and touches last_seen at most once a minute', () => {
    const { s, tick } = mk();
    const r = s.requestPairing(s.startPairing().code, 'p');
    if (!r.ok) throw new Error('pair');
    s.approve(r.pending_id);
    const { cookie } = s.pairStatus(r.pending_id, r.claim);
    const dev = s.verify(cookie)!;
    expect(dev.name).toBe('p');
    expect(s.verify(cookie!.slice(0, -1) + (cookie!.endsWith('A') ? 'B' : 'A'))).toBeNull();
    const seen = dev.last_seen_at;
    tick(30_000);
    s.touch(dev.id);
    expect(s.get(dev.id)!.last_seen_at).toBe(seen);
    tick(31_000);
    s.touch(dev.id);
    expect(s.get(dev.id)!.last_seen_at).toBeGreaterThan(seen);
  });

  it('reads a corrupt file as no devices (fails closed)', () => {
    const file = path.join(tmp(), 'devices.json');
    fs.writeFileSync(file, '{not json');
    expect(new DeviceStore({ file }).devices()).toEqual([]);
    expect(new DeviceStore({ file }).verify('0123456789abcdef.' + 'A'.repeat(43))).toBeNull();
  });

  it('cleans names and parses the cookie header', () => {
    expect(cleanName('  <b>My\u0000 phone</b> ')).toBe('bMy phone/b');
    expect(cleanName('')).toBe('Phone');
    expect(cleanName('x'.repeat(99)).length).toBe(40);
    expect(deviceCookie('a=1; loom_device=abc.def; b=2')).toBe('abc.def');
    expect(deviceCookie(undefined)).toBeNull();
  });
});

describe('Web Push encryption (RFC 8291)', () => {
  it('matches the Appendix A test vector byte for byte', () => {
    const out = encryptPayload(
      'When I grow up, I want to be a watermelon',
      { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' },
      { salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'), asPrivate: Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url') },
    );
    expect(out.toString('base64url')).toBe(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    );
  });

  it('signs a VAPID JWT the public key verifies, with a generic subject and the endpoint origin as aud', () => {
    const k = generateVapidKeys();
    const auth = vapidAuthorization('https://web.push.apple.com/abc', k, 1_700_000_000_000);
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(auth)!;
    expect(m[4]).toBe(k.publicKey);
    const claims = JSON.parse(Buffer.from(m[2], 'base64url').toString());
    expect(claims).toEqual({ aud: 'https://web.push.apple.com', exp: 1_700_000_000 + 12 * 3600, sub: 'https://github.com/williamhudson1218/loom' });
    const pub = Buffer.from(k.publicKey, 'base64url');
    const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') }, format: 'jwk' });
    expect(verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(m[3], 'base64url'))).toBe(true);
  });

  it('keeps the VAPID keypair 0600 and stable', () => {
    const file = path.join(tmp(), 'vapid.json');
    const a = loadVapidKeys(file);
    expect(loadVapidKeys(file)).toEqual(a);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('accepts only https subscriptions on the known push services', () => {
    const keys = { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' };
    for (const ok of ['https://web.push.apple.com/x', 'https://fcm.googleapis.com/fcm/send/x', 'https://updates.push.services.mozilla.com/x', 'https://wns2-par02p.notify.windows.com/x']) {
      expect(validSubscription({ endpoint: ok, keys }), ok).not.toBeNull();
    }
    for (const bad of ['http://web.push.apple.com/x', 'https://evil.example/x', 'https://push.apple.com.evil.example/x', 'https://evilpush.apple.com/x', 'https://localhost/x', 'https://u:p@web.push.apple.com/x', 'https://web.push.apple.com:8443/x']) {
      expect(validSubscription({ endpoint: bad, keys }), bad).toBeNull();
    }
    expect(validSubscription({ endpoint: 'https://web.push.apple.com/x', keys: { p256dh: 'AAAA', auth: keys.auth } })).toBeNull();
  });

  it('sends with the aes128gcm headers', async () => {
    const calls: { url: string; headers: Record<string, string>; body: Buffer }[] = [];
    const sub = validSubscription({ endpoint: 'https://web.push.apple.com/x', keys: { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' } })!;
    const status = await sendPush(sub, { title: 't', body: 'b', url: '/m/', tag: 'x' }, generateVapidKeys(), async (url, init) => {
      calls.push({ url, headers: init.headers, body: init.body });
      return { status: 201 };
    });
    expect(status).toBe(201);
    expect(calls[0].headers['content-encoding']).toBe('aes128gcm');
    expect(calls[0].headers.authorization).toMatch(/^vapid t=/);
    expect(calls[0].body.readUInt32BE(16)).toBe(4096);
  });
});

describe('tailscale serve control', () => {
  const fake = (over: { exists?: boolean; status?: string; serveCode?: number } = {}) => {
    const runs: string[][] = [];
    const deps: TailscaleDeps = {
      exists: (f) => (over.exists ?? true) && f === '/opt/homebrew/bin/tailscale',
      run: async (_bin, args) => {
        runs.push(args);
        if (args[0] === 'status') return { code: 0, stdout: over.status ?? JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'mac.example-tailnet.ts.net.' } }), stderr: '' };
        return { code: over.serveCode ?? 0, stdout: '', stderr: over.serveCode ? 'serve: permission denied' : '' };
      },
    };
    return { deps, runs };
  };

  it('degrades to no-tailscale, logged-out, error without throwing', async () => {
    expect(await tailscaleStatus(fake({ exists: false }).deps)).toMatchObject({ ok: false, state: 'no-tailscale' });
    expect(await tailscaleStatus(fake({ status: JSON.stringify({ BackendState: 'NeedsLogin' }) }).deps)).toMatchObject({ ok: false, state: 'logged-out' });
    expect(await tailscaleStatus(fake({ status: 'garbage' }).deps)).toMatchObject({ ok: false, state: 'error' });
    expect(await tailscaleStatus(fake({ status: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'evil.example.' } }) }).deps)).toMatchObject({ ok: false, state: 'error' });
    expect((await applyServe(true, 4317, fake({ exists: false }).deps)).access).toMatchObject({ on: true, state: 'no-tailscale' });
  });

  it('serves the loopback port over 443, never funnel, and turns it off', async () => {
    const f = fake();
    expect(await applyServe(true, 4318, f.deps)).toEqual({ access: { on: true, state: 'on', url: 'https://mac.example-tailnet.ts.net/m/' }, host: 'mac.example-tailnet.ts.net' });
    expect(f.runs[1]).toEqual(['serve', '--bg', '--https=443', 'http://127.0.0.1:4318']);
    await applyServe(false, 4318, f.deps);
    expect(f.runs[3]).toEqual(['serve', '--https=443', 'off']);
    expect(f.runs.flat().some((a) => /funnel/i.test(a))).toBe(false);
    expect((await applyServe(true, 4318, fake({ serveCode: 1 }).deps)).access).toMatchObject({ state: 'error', detail: 'serve: permission denied' });
  });
});

describe('leftover serve at startup (Phone access off)', () => {
  const ports = [4317, 4318];
  const web = (handlers: Record<string, { Proxy?: string; Path?: string }>, hostPort = 'mac.example-tailnet.ts.net:443') => JSON.stringify({ TCP: { '443': { HTTPS: true } }, Web: { [hostPort]: { Handlers: handlers } } });
  const fake = (status: string, exists = true) => {
    const runs: string[][] = [];
    const deps: TailscaleDeps = {
      exists: (f) => exists && f === '/opt/homebrew/bin/tailscale',
      run: async (_b, args) => {
        runs.push(args);
        return { code: 0, stdout: args[1] === 'status' ? status : '', stderr: '' };
      },
    };
    return { deps, runs };
  };

  it('turns off 443 when it proxies only to a Loom port', async () => {
    const f = fake(web({ '/': { Proxy: 'http://127.0.0.1:4318' } }));
    expect(await clearLeftoverServe(ports, f.deps)).toBe(true);
    expect(f.runs).toEqual([['serve', 'status', '--json'], ['serve', '--https=443', 'off']]);
  });

  it('leaves every other serve config alone', async () => {
    const others = [
      web({ '/': { Proxy: 'http://127.0.0.1:3000' } }),
      web({ '/': { Proxy: 'http://127.0.0.1:4317' }, '/grafana': { Proxy: 'http://127.0.0.1:3000' } }),
      web({ '/': { Path: '/srv/www' } }),
      web({ '/': { Proxy: 'http://127.0.0.1:4317' } }, 'mac.example-tailnet.ts.net:8443'),
      web({ '/': { Proxy: 'http://localhost.evil:4317' } }),
      JSON.stringify({ TCP: { '443': { TCPForward: '127.0.0.1:4317' } } }),
      '{}',
      'not json',
    ];
    for (const st of others) {
      const f = fake(st);
      expect(await clearLeftoverServe(ports, f.deps), st).toBe(false);
      expect(f.runs, st).toEqual([['serve', 'status', '--json']]);
    }
    expect(serveIsLoomOnly(web({ '/': { Proxy: 'http://127.0.0.1:4317/' } }), ports)).toBe(true);
  });

  it('does nothing without tailscale', async () => {
    const f = fake('', false);
    expect(await clearLeftoverServe(ports, f.deps)).toBe(false);
    expect(f.runs).toEqual([]);
  });
});

describe('push dispatch', () => {
  const sub = { endpoint: 'https://web.push.apple.com/a', keys: { p256dh: 'x', auth: 'y' } };
  const dev = (id: string, prefs: Partial<Device['prefs']> = {}, push = true): Device => ({ id, name: id, hash: '', created_at: 0, last_seen_at: 0, prefs: { turn: true, blocked: true, drafts: true, watcher: false, away: false, quiet: false, ...prefs }, ...(push ? { push: { ...sub, endpoint: sub.endpoint + id } } : {}) });
  const mk = (devices: Device[], o: { idle?: number | null; status?: number; now?: number } = {}) => {
    const sends: string[] = [];
    const dropped: string[] = [];
    let now = o.now ?? new Date(2026, 0, 5, 12, 0).getTime();
    const deps: PushDeps = {
      devices: () => devices,
      vapid: () => generateVapidKeys(),
      send: async (s) => {
        sends.push(s.endpoint);
        return o.status ?? 201;
      },
      dropEndpoint: (e) => dropped.push(e),
      hidIdleMs: async () => (o.idle === undefined ? 999_999 : o.idle),
      now: () => now,
    };
    return { d: new PushDispatcher(deps), sends, dropped, tick: (ms: number) => (now += ms) };
  };
  const ev = (kind: 'turn' | 'blocked' | 'draft' | 'watcher') => ({ kind, title: 't', body: 'b', url: '/m/', tag: 'x' });

  it('follows per-device prefs and skips devices without a subscription', async () => {
    const { d } = mk([dev('a'), dev('b', { turn: false }), dev('c', {}, false)]);
    const r = await d.dispatch(ev('turn'));
    expect(r.sent).toEqual(['a']);
    expect(r.skipped).toEqual({ b: 'pref-off', c: 'no-subscription' });
    expect((await mk([dev('w')]).d.dispatch(ev('watcher'))).skipped.w).toBe('pref-off');
  });

  it('away: skips while the Mac is in use; quiet: 22-07 except blocked', async () => {
    expect((await mk([dev('a', { away: true })], { idle: 5_000 }).d.dispatch(ev('turn'))).skipped.a).toBe('at-mac');
    expect((await mk([dev('a', { away: true })], { idle: 600_000 }).d.dispatch(ev('turn'))).sent).toEqual(['a']);
    const night = new Date(2026, 0, 5, 23, 30).getTime();
    expect(inPushQuiet(night)).toBe(true);
    expect((await mk([dev('a', { quiet: true })], { now: night }).d.dispatch(ev('turn'))).skipped.a).toBe('quiet');
    expect((await mk([dev('a', { quiet: true })], { now: night }).d.dispatch(ev('blocked'))).sent).toEqual(['a']);
  });

  it('coalesces within 5 s unless a block follows a non-block, and drops gone subscriptions', async () => {
    const m = mk([dev('a')]);
    await m.d.dispatch(ev('turn'));
    expect((await m.d.dispatch(ev('draft'))).skipped.a).toBe('coalesced');
    expect((await m.d.dispatch(ev('blocked'))).sent).toEqual(['a']);
    m.tick(6000);
    expect((await m.d.dispatch(ev('turn'))).sent).toEqual(['a']);
    const g = mk([dev('a')], { status: 410 });
    expect((await g.d.dispatch(ev('turn'))).skipped.a).toBe('gone');
    expect(g.dropped).toEqual([sub.endpoint + 'a']);
  });

  it('parses HIDIdleTime', () => {
    expect(parseHidIdle('  |   "HIDIdleTime" = 123456789000\n')).toBe(123456);
    expect(parseHidIdle('nothing')).toBeNull();
  });
});

describe('push triggers', () => {
  const tdeps = { chat: (sid: string) => (sid === 's1' ? { key: 'claude:s1', topic: 'Fix the widget', name: 'blue-vanilla', line: 'Ready to ship?' } : null), minTurnS: () => 20, now: () => 100_000 };

  it('suppresses background chats, reminders, short turns and chats that are not live', () => {
    expect(chatEventPush({ kind: 'done', session_id: 's1', pane: '%1' }, true, tdeps)).toBeNull();
    expect(chatEventPush({ kind: 'blocked', session_id: 's1', pane: '%1', reminder: true }, false, tdeps)).toBeNull();
    expect(chatEventPush({ kind: 'done', session_id: 's1', pane: '%1', turn_started_at: 95_000 }, false, tdeps)).toBeNull();
    expect(chatEventPush({ kind: 'done', session_id: 'gone', pane: '%1' }, false, tdeps)).toBeNull();
  });

  it('builds the payload: title, name · line, deep link', () => {
    expect(chatEventPush({ kind: 'done', session_id: 's1', pane: '%1', turn_started_at: 1 }, false, tdeps)).toEqual({ kind: 'turn', title: 'Your turn: Fix the widget', body: 'blue-vanilla · Ready to ship?', url: '/m/#s=claude%3As1', tag: 's-claude:s1' });
    expect(chatEventPush({ kind: 'blocked', session_id: 's1', pane: '%1' }, false, tdeps)?.title).toBe('Blocked: Fix the widget');
  });

  it('pushes only drafts that appear after the first look', () => {
    const w = new DraftWatch();
    const d = (id: string) => ({ id, label: '#general', channel: 'C1', messages: ['hello there'] });
    expect(w.next([d('a')])).toEqual([]);
    const out = w.next([d('a'), d('b')], () => 'cozy-donut');
    expect(out).toEqual([{ kind: 'draft', title: 'New draft: #general', body: 'cozy-donut · hello there', url: '/m/#outbox', tag: 'd-b' }]);
    expect(w.next([d('a'), d('b')])).toEqual([]);
  });
});

describe('sessions and transcripts for the phone', () => {
  const live = (o: object = {}) => ({ agent: 'claude' as const, session_id: 'x', pane_id: '%1', tmux_session: 'loom-a', window_index: '1', pane_index: '2', running: true, ...o });
  const NOW = new Date(2026, 5, 10, 14, 0, 0).getTime();
  const c = (sid: string, state: string, at: number, l: object = {}): MobileChat => ({ agent: 'claude', session_id: sid, title: sid, project: 'p', state, jsonl_path: '', last_active_at: at, last_turn_at: 0, live: live(l) });

  it('classifies like the desktop sidebar: parked, saved, working, your turn, else recent', () => {
    const at = (state: string, o: Partial<MobileChat> = {}, l: object = {}) => statusOf({ ...c('x', state, 1, l), ...o });
    expect(at('waiting_on_user', {}, { working: true })).toBe('working');
    expect(at('waiting_on_user')).toBe('turn');
    expect(at('done')).toBe('recent');
    expect(at('pending')).toBe('recent');
    expect(at('done', {}, { stage: 'blocked' })).toBe('recent');
    expect(at('done', { parked: 'waiting' }, { working: true })).toBe('waiting');
    expect(at('done', { parked: 'replied' })).toBe('turn');
    expect(at('waiting_on_user', { saved: true })).toBe('saved');
  });

  it('lays out every user group in order (empty ones too), then ungrouped chats; no status sections; newest first everywhere', () => {
    const G1 = { id: 7, name: 'Billing' }, G2 = { id: 3, name: 'Infra' }, GONE = { id: 99, name: 'Deleted' };
    const chats = [
      c('t-old', 'waiting_on_user', 10), c('t-new', 'waiting_on_user', 30), c('w-old', 'done', 1, { working: true }), c('w-new', 'done', 50, { working: true }),
      c('r', 'done', 5), { ...c('p', 'done', 6), parked: 'waiting' as const },
      { ...c('g1-a', 'waiting_on_user', 20), group: G1 }, { ...c('g1-b', 'done', 40, { working: true }), group: G1 },
      { ...c('g2', 'done', 2), group: G2 }, { ...c('orphan', 'done', 3), group: GONE },
      c('tie-b', 'done', 4), c('tie-a', 'done', 4),
    ];
    const p = sessionsPayload(chats, () => 'tail', [{ session_id: 't-new' }, { session_id: 't-new' }, { session_id: 'g2' }], new Map(), [G2, G1, { id: 5, name: 'Empty' }], NOW);
    expect(p.sections.map((s) => [s.key, s.name, s.kind, s.sessions.map((r) => r.key.slice(7))])).toEqual([
      ['g:3', 'Infra', 'group', ['g2']],
      ['g:7', 'Billing', 'group', ['g1-b', 'g1-a']],
      ['g:5', 'Empty', 'group', []],
      ['stale', 'Stale', 'list', ['w-new', 't-new', 't-old', 'p', 'r', 'tie-a', 'tie-b', 'orphan', 'w-old']],
    ]);
    expect(p.sections.filter((s) => s.kind === 'group').map((s) => s.group_id)).toEqual([3, 7, 5]);
    expect(p.sections.filter((s) => s.kind === 'list').every((s) => s.group_id === undefined)).toBe(true);
    expect(p.groups).toEqual([G2, G1, { id: 5, name: 'Empty' }]);
    expect(p.counts).toEqual({ working: 3, turn: 3, waiting: 1, saved: 0, recent: 5 });
    expect(p.outbox_pending).toBe(3);
    const rows = p.sections.flatMap((s) => s.sessions);
    expect(rows.find((r) => r.key === 'claude:t-new')!.drafts).toBe(2);
    expect(rows.find((r) => r.key === 'claude:g2')!.drafts).toBe(1);
    expect(rows.find((r) => r.key === 'claude:w-new')!.tail).toBe('');
    expect(rows.find((r) => r.key === 'claude:g1-a')).toMatchObject({ group: 'turn', tail: 'tail' });
    expect(rows[0].pane).toBe('loom-a:1.2');
  });

  it('puts every ungrouped chat active since the start of yesterday in Recent, whatever its status, and older ones in Stale, like the desktop list', () => {
    const h = 3_600_000;
    const G = { id: 4, name: 'Ops' };
    const chats = [
      c('live-now', 'done', NOW - 60_000, { working: true }), c('turn-today', 'waiting_on_user', NOW - 3 * h), c('idle-yday', 'done', NOW - 20 * h),
      { ...c('parked', 'done', NOW - 2 * h), parked: 'waiting' as const }, { ...c('grouped', 'done', NOW - 30 * 24 * h), group: G },
      c('old-idle', 'done', NOW - 5 * 24 * h), c('old-turn', 'waiting_on_user', NOW - 4 * 24 * h), c('old-working', 'done', NOW - 6 * 24 * h, { working: true }),
      { ...c('turned', 'done', NOW - 9 * 24 * h), last_turn_at: NOW - 5 * 60_000 },
    ];
    const p = sessionsPayload(chats, () => '', [], new Map(), [G], NOW);
    expect(p.sections.map((s) => [s.key, s.sessions.map((r) => r.key.slice(7))])).toEqual([
      ['g:4', ['grouped']],
      ['recent', ['live-now', 'turned', 'parked', 'turn-today', 'idle-yday']],
      ['stale', ['old-turn', 'old-idle', 'old-working']],
    ]);
    expect(p.sections[2].sessions.map((r) => [r.group, r.stale])).toEqual([['turn', true], ['recent', true], ['working', true]]);
    expect(p.sections[1].sessions.map((r) => r.group)).toEqual(['working', 'recent', 'waiting', 'turn', 'recent']);
    expect(p.counts).toEqual({ working: 2, turn: 2, waiting: 1, saved: 0, recent: 4 });
    // Yesterday is a wall-clock day: 11pm the day before yesterday is already stale, 1am yesterday is not.
    const d = new Date(NOW); d.setHours(0, 0, 0, 0); const today = d.getTime();
    expect(isStaleAge(today - 22 * h, NOW)).toBe(false);
    expect(isStaleAge(today - 25 * h, NOW)).toBe(true);
    expect(isStaleAge(0, NOW)).toBe(false);
  });

  it('reads pane topics from one list-panes call, and survives tmux failing', () => {
    const calls: string[][] = [];
    const t = paneTopics((a) => {
      calls.push(a);
      return '%1\tShip it\n%2\t\nbogus\tx\n%3\tTopic with\ttab\n';
    });
    expect([...t]).toEqual([['%1', 'Ship it'], ['%3', 'Topic with\ttab']]);
    expect(calls.length).toBe(1);
    expect(paneTopics(() => { throw new Error('no server'); }).size).toBe(0);
    const p = sessionsPayload([c('a', 'waiting_on_user', 1, { pane_id: '%1' }), c('b', 'waiting_on_user', 2, { pane_id: '%2' })], () => '', [], new Map([['%1', 'Ship it']]));
    expect(p.sections.flatMap((s) => s.sessions).map((s) => s.topic)).toEqual(['b', 'Ship it']);
  });

  it('recognises Claude panes only by their command', () => {
    for (const ok of ['2.1.233', 'claude', 'claude.exe', '10.0.1\n']) expect(isClaudeCommand(ok), ok).toBe(true);
    for (const no of ['zsh', 'node', 'nvim', 'codex', '2.1', '', 'claude-x', 'claude.ex']) expect(isClaudeCommand(no), no).toBe(false);
  });

  it('reads the transcript with tool calls as one-liners', () => {
    const file = path.join(tmp(), 't.jsonl');
    const lines = [
      { type: 'user', message: { role: 'user', content: 'fix it' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', name: 'Bash', input: { command: 'yarn test', description: 'Run the tests' } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } },
      { type: 'user', isMeta: true, message: { role: 'user', content: 'meta' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/repo/a.ts' } }, { type: 'text', text: 'Done.' }] } },
    ];
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    expect(mobileTranscript('claude', file)).toEqual([
      { role: 'user', text: 'fix it' },
      { role: 'assistant', text: 'Looking.' },
      { role: 'tool', text: 'Bash: Run the tests' },
      { role: 'tool', text: 'Read: /repo/a.ts' },
      { role: 'assistant', text: 'Done.' },
    ]);
    expect(toolLine('Grep', {})).toBe('Grep');
  });

  it('keeps thinking blocks that carry text and drops signature-only ones', () => {
    const file = path.join(tmp(), 'think.jsonl');
    const lines = [
      { type: 'user', message: { role: 'user', content: 'why is it red?' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'abc' }] } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '  The lint step fails first.  ', signature: 'def' }, { type: 'text', text: 'Lint.' }] } },
    ];
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    expect(mobileTranscript('claude', file)).toEqual([
      { role: 'user', text: 'why is it red?' },
      { role: 'thinking', text: 'The lint step fails first.' },
      { role: 'assistant', text: 'Lint.' },
    ]);
  });

  it('shows a message typed while the agent was working (Claude Code records it as a queued_command attachment)', () => {
    const file = path.join(tmp(), 'queued.jsonl');
    const queued = (prompt: unknown, commandMode = 'prompt', kind = 'human') => ({ type: 'attachment', attachment: { type: 'queued_command', prompt, commandMode, origin: { kind } } });
    const lines = [
      { type: 'user', message: { role: 'user', content: 'start' } },
      { type: 'queue-operation', operation: 'enqueue', content: '[mobile] also this' },
      queued('[mobile] also this'),
      queued([{ type: 'text', text: '[Image #1] and the logo' }, { type: 'image', source: {} }]),
      queued('<task-notification>\n<task-id>x</task-id>\n</task-notification>', 'task-notification', 'task-notification'),
      { type: 'attachment', attachment: { type: 'todo_reminder', prompt: 'not a message' } },
    ];
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    expect(mobileTranscript('claude', file).map((m) => [m.role, m.text])).toEqual([
      ['user', 'start'],
      ['user', '[mobile] also this'],
      ['user', '[Image #1] and the logo'],
    ]);
  });

  it('pages back through a long transcript, reads only what was appended, and shows a compaction as a divider', () => {
    const file = path.join(tmp(), 'long.jsonl');
    const turn = (i: number) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `m${i}` }] } });
    const lines = Array.from({ length: 250 }, (_, i) => turn(i));
    lines.splice(120, 0,
      JSON.stringify({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted' }),
      JSON.stringify({ type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: 'This session is being continued from a previous conversation.' } }));
    fs.writeFileSync(file, lines.join('\n') + '\n');
    const tail = transcriptPage('claude', file);
    expect([tail.start, tail.total, tail.messages.length]).toEqual([151, 251, 100]);
    expect(tail.messages[0].text).toBe('m150');
    const back = transcriptPage('claude', file, { from: tail.start - 100 });
    expect([back.start, back.messages.length]).toEqual([51, 200]);
    expect(back.messages.filter((m) => m.role === 'event')).toEqual([{ role: 'event', text: 'Context compacted' }]);
    expect(back.messages.some((m) => /continued from a previous/.test(m.text))).toBe(false);
    expect(back.messages[120 - 51]).toEqual({ role: 'event', text: 'Context compacted' });
    // A poll after more lines: the paged-back window keeps its start and gains the new tail;
    // a half-written last line waits for the next read.
    fs.appendFileSync(file, turn(250) + '\n' + turn(251).slice(0, 20));
    const more = transcriptPage('claude', file, { from: 51 });
    expect([more.start, more.total, more.messages.at(-1)!.text]).toEqual([51, 252, 'm250']);
    fs.appendFileSync(file, turn(251).slice(20) + '\n');
    expect(transcriptPage('claude', file).messages.at(-1)!.text).toBe('m251');
    // from past the default window never returns fewer than the last page; a bad from is ignored.
    expect(transcriptPage('claude', file, { from: 250 }).start).toBe(153);
    expect(transcriptPage('claude', file, { from: -3 }).start).toBe(153);
    // A file replaced by a shorter one is parsed again.
    fs.writeFileSync(file, turn(0) + '\n');
    expect(transcriptPage('claude', file)).toEqual({ messages: [{ role: 'assistant', text: 'm0' }], start: 0, total: 1 });
  });

  it('names draft kinds', () => {
    const base = { id: 'd', session_id: 's', channel: 'C1', messages: ['x'], status: 'pending', created_at: '' } as Draft;
    expect(draftKind({ ...base, thread_ts: '1.2' })).toBe('thread');
    expect(draftKind({ ...base, channel: 'D123' })).toBe('dm');
    expect(draftKind(base)).toBe('channel');
    expect(draftKind({ ...base, channel: '', messages: [], kind: 'email', email: { to: ['a@example.com'], subject: 's', body: 'b' } })).toBe('email');
    expect(draftKind({ ...base, channel: '', messages: [], review: { repo: 'o/r', pr: 1, commit_id: 'c', event: 'COMMENT', body: 'b', comments: [] } })).toBe('review');
  });
});

describe('outboxPayload order', () => {
  it('lists drafts newest first', async () => {
    const d = (id: string, created_at: string) => ({ id, session_id: 's', channel: 'C1', messages: ['x'], status: 'pending', created_at }) as Draft;
    const out = await outboxPayload([d('a', '2026-11-26T09:00:00'), d('c', '2026-11-26T11:00:00'), d('b', '2026-11-26T10:00:00')], []);
    expect(out.drafts.map((x) => x.id)).toEqual(['c', 'b', 'a']);
  });
});

describe('outbox as the phone draws it', () => {
  const base = { id: 'd', session_id: 's', channel: 'C1ABC', messages: ['x'], status: 'pending', created_at: '2026-11-26T09:00:00' } as Draft;
  it('names the app, sends an email\'s headers and thread link, and only the Slack names the drafts mention', async () => {
    setSlackDirForTests(() => ({ users: { U1: 'sam', U2: 'unmentioned' }, channels: { C9: 'filings', C8: 'other' } }));
    try {
      const out = await outboxPayload(
        [
          { ...base, id: 'a', messages: ['hey <@U1> see <#C9|filings> :tada: :not_an_emoji:'] },
          { ...base, id: 'b', channel: '', messages: [], kind: 'email', email: { to: ['a@example.com'], cc: ['c@example.com'], subject: 'Hello', body: 'Body <@U2>', threadId: '18c2ab' } } as unknown as Draft,
          { ...base, id: 'c', channel: '', messages: [], review: { repo: 'acme/app', pr: 12, commit_id: 'c', event: 'COMMENT', body: 'LGTM', comments: [] } } as unknown as Draft,
        ],
        [],
      );
      const by = Object.fromEntries(out.drafts.map((d) => [d.id, d]));
      expect([by.a.app, by.b.app, by.c.app]).toEqual(['slack', 'gmail', 'github']);
      expect(by.b.email).toEqual({ from: '', to: ['a@example.com'], cc: ['c@example.com'], subject: 'Hello' });
      expect(by.b.url).toBe('https://mail.google.com/mail/#all/18c2ab');
      expect(out.slack.users).toEqual({ U1: 'sam' });
      expect(out.slack.channels).toEqual({ C9: 'filings' });
      expect(Object.keys(out.slack.emoji)).toEqual(['tada']);
    } finally {
      setSlackDirForTests(null);
    }
  });
});

describe('chatLinks', () => {
  it('lists home, PR, owned threads, what drafts answer and test pages, each URL once', () => {
    const t = 'https://acme.slack.com/archives/C1/p1700000000000100';
    const links = chatLinks({
      pr: 'https://github.com/acme/app/pull/12',
      threads: [t],
      drafts: [
        { app: 'slack', where: '#filings', url: t },
        { app: 'gmail', where: 'heather@example.com', url: 'https://mail.google.com/mail/#all/abc' },
        { app: 'github', where: 'acme/app#12', url: 'https://github.com/acme/app/pull/12' },
        { app: 'slack', where: '#x' },
      ],
      tests: [
        { url: 'http://localhost:3000/forms', label: 'Forms page', kind: 'link' },
        { url: 'https://example.com/ticket/1', label: '', kind: 'home' },
        { url: 'javascript:alert(1)', label: 'bad', kind: 'link' },
      ],
    });
    expect(links).toEqual([
      { app: 'link', label: 'example.com/ticket/1', url: 'https://example.com/ticket/1', home: true },
      { app: 'github', label: 'acme/app#12', url: 'https://github.com/acme/app/pull/12' },
      { app: 'slack', label: 'Thread in #filings', url: t },
      { app: 'gmail', label: 'heather@example.com', url: 'https://mail.google.com/mail/#all/abc' },
      { app: 'link', label: 'Forms page', url: 'http://localhost:3000/forms' },
    ]);
    expect(chatLinks({})).toEqual([]);
  });
});

describe('draftUrl', () => {
  const base = { id: 'd', session_id: 's', channel: 'C1ABC', messages: ['x'], status: 'pending', created_at: '' } as Draft;
  it('links the thread, else the channel, else the PR', () => {
    expect(draftUrl({ ...base, thread_url: 'https://example.slack.com/archives/C1ABC/p1700000000000100' })).toBe('https://example.slack.com/archives/C1ABC/p1700000000000100');
    expect(draftUrl(base)).toBe('https://slack.com/app_redirect?channel=C1ABC');
    expect(draftUrl({ ...base, channel: '', messages: [], review: { repo: 'acme/app', pr: 12 } } as unknown as Draft)).toBe('https://github.com/acme/app/pull/12');
  });
  it('gives nothing for email or an odd url', () => {
    expect(draftUrl({ ...base, kind: 'email', channel: '' })).toBeUndefined();
    expect(draftUrl({ ...base, kind: 'email', channel: '', email: { to: [], subject: '', body: '', threadId: 'x y' } } as unknown as Draft)).toBeUndefined();
    expect(draftUrl({ ...base, channel: '', thread_url: 'javascript:alert(1)' })).toBeUndefined();
  });
});

describe('the phone Action items view', () => {
  const mk = (o: Partial<import('../src/orchestrator.ts').OrchItem>) => ({ id: 1, kind: 'needs_you', ref_type: '', ref_id: '', title: 't', why: '', who: '', opened_at: 1, updated_at: 1, resolved_at: 0, resolved_why: '', ...o }) as import('../src/orchestrator.ts').OrchItem;
  it('groups open items by kind, puts resolved ones in done, and resolves jump targets', async () => {
    const { itemsPayload } = await import('../src/mobile/api.ts');
    const chat = { agent: 'claude', session_id: 'abc' } as never;
    const p = itemsPayload([
      mk({ id: 1, kind: 'needs_you', ref_type: 'chat', ref_id: 'claude:abc' }),
      mk({ id: 2, kind: 'blocked', who: 'Heather', ref_type: 'pr', ref_id: 'https://github.com/o/r/pull/1' }),
      mk({ id: 3, kind: 'moving', ref_type: 'chat', ref_id: 'gone' }),
      mk({ id: 4, kind: 'needs_you', resolved_at: 5, updated_at: 5 }),
      mk({ id: 5, kind: 'done', resolved_at: 9, updated_at: 9 }),
      mk({ id: 6, kind: 'blocked', ref_type: 'slack', ref_id: 'javascript:x' }),
    ], [chat]);
    expect(p.needs_you.map((r) => [r.id, r.jump])).toEqual([[1, { type: 'chat', key: 'claude:abc' }]]);
    expect(p.blocked.map((r) => [r.id, r.jump?.type ?? null])).toEqual([[2, 'link'], [6, null]]);
    expect(p.moving.map((r) => [r.id, r.jump])).toEqual([[3, null]]);
    expect(p.done.map((r) => r.id)).toEqual([5, 4]);
  });
});
