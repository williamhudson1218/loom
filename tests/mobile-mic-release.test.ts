import { describe, expect, it } from 'vitest';
import vm from 'node:vm';
import { VOICE_JS } from '../src/mobile/voiceapp.ts';

// On a phone an open mic belongs to one app: a track Loom leaves live stops dictation everywhere
// else. These run the page script with fake media and count the tracks still live.

type Fn = (e: Record<string, unknown>) => void;
type Track = { readyState: string; stop: () => void };
type Node = { onaudioprocess: Fn | null; connect: () => void; disconnect: () => void };
type El = ReturnType<typeof target> & { attrs: Record<string, string>; className: string };
type Dict = { done: Promise<string>; stop: () => void; cancel: () => void };
type Talk = { open: (o: object) => void; close: () => void; minimize: () => void; dictate: (o?: object) => Dict };

function target() {
  const on: Record<string, Fn[]> = {};
  return {
    addEventListener: (k: string, f: Fn) => void (on[k] ||= []).push(f),
    removeEventListener: (k: string, f: Fn) => void (on[k] = (on[k] || []).filter((x) => x !== f)),
    fire: (k: string, e: Record<string, unknown> = {}) => (on[k] || []).slice().forEach((f) => f({ type: k, preventDefault() {}, stopPropagation() {}, ...e })),
    count: () => Object.values(on).reduce((n, l) => n + l.length, 0),
  };
}

function page(prefs: Record<string, string>) {
  const els: El[] = [];
  function mk(): El {
    const attrs: Record<string, string> = {};
    const n = {
      ...target(), attrs, className: '', textContent: '', style: {} as Record<string, string>, scrollTop: 0, scrollHeight: 0,
      classList: { add() {}, remove() {} },
      setAttribute: (k: string, v: string) => void (attrs[k] = v),
      getAttribute: (k: string) => attrs[k] ?? null,
      appendChild: (c: unknown) => c, remove() {}, setPointerCapture() {},
    };
    els.push(n);
    return n;
  }
  const tracks: Track[] = [], nodes: Node[] = [], waiting: Array<() => void> = [], posts: string[] = [];
  let held = false;
  const stream = () => {
    const k: Track = { readyState: 'live', stop() { k.readyState = 'ended'; } };
    tracks.push(k);
    return { getTracks: () => [k] };
  };
  const wire = () => ({ connect() {}, disconnect() {}, gain: { value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} }, frequency: { value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} }, start() {}, stop() {} });
  class AC {
    sampleRate = 48000; currentTime = 0; destination = {};
    resume() {} close() {}
    createGain = wire; createOscillator = wire; createMediaStreamSource = wire;
    createScriptProcessor() { const n: Node = { onaudioprocess: null, connect() {}, disconnect() {} }; nodes.push(n); return n; }
  }
  const doc = { ...target(), hidden: false, body: mk(), createElement: mk, getElementById: () => null };
  const win = { ...target(), AudioContext: AC } as ReturnType<typeof target> & { AudioContext: unknown; LoomTalk: Talk };
  const ctx = {
    window: win, document: doc, Blob, setTimeout, clearTimeout, setInterval, clearInterval,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    Audio: class { setAttribute() {} play() { return Promise.resolve(); } pause() {} },
    localStorage: { getItem: (k: string) => prefs[k] ?? null, setItem: (k: string, v: string) => void (prefs[k] = v) },
    navigator: { mediaDevices: { getUserMedia: () => new Promise((r) => { const go = () => r(stream()); if (held) waiting.push(go); else go(); }) } },
    fetch: async (url: string) => {
      posts.push(url);
      const body = url.includes('/status') ? { ready: true, voices: [] } : url.includes('/transcribe') ? { text: 'hello there' } : { since_user: 0, working: false };
      return { ok: true, status: 200, json: async () => body };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(VOICE_JS, ctx);
  return {
    talk: win.LoomTalk, posts, nodes, win, doc,
    live: () => tracks.filter((t) => t.readyState === 'live').length,
    opened: () => tracks.length,
    hide: () => { doc.hidden = true; doc.fire('visibilitychange'); },
    show: () => { doc.hidden = false; doc.fire('visibilitychange'); },
    hold: () => { held = true; },
    grant: () => { held = false; waiting.splice(0).forEach((f) => f()); },
    orb: () => els.find((e) => e.className === 'talkorb')!,
    state: () => els.find((e) => e.className === 'talk')!.attrs['data-state'],
  };
}
const tick = () => new Promise((r) => setTimeout(r, 10));
const HANDSFREE = { 'loom.talk.ptt': '0' };

describe('dictation lets the mic go', () => {
  it.each(['visibilitychange', 'pagehide'])('when the app is left (%s), and keeps the words', async (ev) => {
    const p = page({});
    const before = p.doc.count() + p.win.count();
    const d = p.talk.dictate();
    await tick();
    expect(p.live()).toBe(1);
    for (let i = 0; i < 10; i++) p.nodes[0].onaudioprocess!({ inputBuffer: { getChannelData: () => new Float32Array(4096) } });
    if (ev === 'pagehide') p.win.fire('pagehide'); else p.hide();
    expect(p.live()).toBe(0);
    expect(await d.done).toBe('hello there');
    expect(p.doc.count() + p.win.count()).toBe(before);
  });

  it('when the app is left before iOS hands the mic over', async () => {
    const p = page({});
    p.hold();
    const d = p.talk.dictate();
    p.hide(); p.grant();
    expect(await d.done).toBe('');
    await tick();
    expect(p.live()).toBe(0);
  });
});

describe('Talk lets the mic go', () => {
  it.each([['off', HANDSFREE], ['on', { ...HANDSFREE, 'loom.talk.hold': '1' }]])('when the app is left hands-free with Mic stays on %s, and listens again on return', async (_n, prefs) => {
    const p = page({ ...prefs });
    p.talk.open({ key: 'k' });
    await tick();
    expect(p.state()).toBe('listening');
    expect(p.live()).toBe(1);
    p.hide();
    await tick();
    expect(p.live()).toBe(0);
    p.show();
    await tick();
    expect(p.state()).toBe('listening');
    expect(p.live()).toBe(1);
    p.talk.close();
    expect(p.live()).toBe(0);
  });

  it('when the mic arrives after the app was left, even with Mic stays on', async () => {
    const p = page({ ...HANDSFREE, 'loom.talk.hold': '1' });
    p.hold();
    p.talk.open({ key: 'k' });
    await tick();
    p.hide(); p.grant();
    await tick();
    expect(p.opened()).toBe(1);
    expect(p.live()).toBe(0);
    p.talk.close();
  });

  it('after a quick press, release, press opened two', async () => {
    const p = page({});
    p.talk.open({ key: 'k' });
    await tick();
    expect(p.state()).toBe('ptt');
    p.hold();
    p.orb().fire('pointerdown'); p.orb().fire('pointerup'); p.orb().fire('pointerdown');
    p.grant();
    await tick();
    expect(p.opened()).toBe(2);
    expect(p.live()).toBe(1);
    p.orb().fire('pointerup');
    expect(p.live()).toBe(0);
    p.talk.close();
  });
});
