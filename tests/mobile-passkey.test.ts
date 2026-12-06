import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { newChallenge, passkeyOf, registerPasskey, rpIdOf, verifyAssertion } from '../src/mobile/passkey.ts';

const RP = 'mac.example.ts.net';
const b64u = (b: Buffer) => b.toString('base64url');
const clientData = (type: string, challenge: string, origin = `https://${RP}`) => Buffer.from(JSON.stringify({ type, challenge, origin }));

function phone() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const id = b64u(crypto.randomBytes(16));
  const spki = b64u(publicKey.export({ format: 'der', type: 'spki' }) as Buffer);
  const assert = (challenge: string, o: { flags?: number; rp?: string; origin?: string; key?: crypto.KeyObject } = {}) => {
    const auth = Buffer.concat([crypto.createHash('sha256').update(o.rp ?? RP).digest(), Buffer.from([o.flags ?? 0x05]), Buffer.alloc(4)]);
    const cd = clientData('webauthn.get', challenge, o.origin);
    const signature = crypto.sign('sha256', Buffer.concat([auth, crypto.createHash('sha256').update(cd).digest()]), o.key ?? privateKey);
    return { id, authenticatorData: b64u(auth), clientDataJSON: b64u(cd), signature: b64u(signature) };
  };
  return { id, spki, assert };
}

describe('Face ID before a launch from the phone', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'loom-pk-')), 'keys.json');
  const p = phone();

  it('reads the site name from the Host header', () => {
    expect(rpIdOf('Mac.Example.ts.net:443')).toBe(RP);
  });

  it('keeps a key only against this device’s fresh challenge and origin', () => {
    const reg = (c: string, origin?: string) => registerPasskey('dev1', RP, { id: p.id, spki: p.spki, clientDataJSON: b64u(clientData('webauthn.create', c, origin)) }, { file });
    expect(reg('made-up').ok).toBe(false);
    expect(reg(newChallenge('dev1', 'register'), 'https://evil.example').ok).toBe(false);
    expect(passkeyOf('dev1', file)).toBeNull();
    const c = newChallenge('dev1', 'register');
    expect(reg(c)).toEqual({ ok: true });
    expect(reg(c).ok).toBe(false); // a challenge is used once
    expect(passkeyOf('dev1', file)?.id).toBe(p.id);
  });

  it('accepts a verified signature over a fresh challenge, once', () => {
    const c = newChallenge('dev1', 'launch');
    const a = p.assert(c);
    expect(verifyAssertion('dev1', RP, a, { file })).toEqual({ ok: true });
    expect(verifyAssertion('dev1', RP, a, { file }).ok).toBe(false);
  });

  it('refuses everything else', () => {
    const fresh = () => newChallenge('dev1', 'launch');
    expect(verifyAssertion('dev1', RP, p.assert(fresh(), { flags: 0x01 }), { file }).ok).toBe(false); // present but not verified
    expect(verifyAssertion('dev1', RP, p.assert('stale'), { file }).ok).toBe(false);
    fresh();
    expect(verifyAssertion('dev1', RP, p.assert(fresh(), { origin: 'https://evil.example' }), { file }).ok).toBe(false);
    expect(verifyAssertion('dev1', RP, p.assert(fresh(), { rp: 'other.example' }), { file }).ok).toBe(false);
    const other = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
    expect(verifyAssertion('dev1', RP, p.assert(fresh(), { key: other }), { file }).ok).toBe(false);
    const c = newChallenge('dev1', 'launch');
    expect(verifyAssertion('dev1', RP, p.assert(c), { file, now: Date.now() + 3 * 60_000 }).ok).toBe(false); // expired
    const c2 = newChallenge('dev2', 'launch');
    expect(verifyAssertion('dev2', RP, p.assert(c2), { file }).ok).toBe(false); // another device has no key
  });
});
