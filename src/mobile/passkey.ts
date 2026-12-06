import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { TOOL_DIR } from '../paths.ts';

// Face ID (or Touch ID, or the phone's passcode) in front of a launch started from the phone.
// WebAuthn with the phone's built-in authenticator: the phone makes a key pair once, Loom keeps the
// public half per paired device, and each launch must come with a fresh challenge signed by that
// key with the "user verified" flag set, which the phone only sets after Face ID. Nothing here
// needs a library: the page sends the public key as SPKI (PublicKeyCredential's getPublicKey), and
// an assertion is a signature over authenticatorData || SHA-256(clientDataJSON).

export const PASSKEY_PATH = path.join(TOOL_DIR, 'mobile-passkeys.json');
export const CHALLENGE_TTL_MS = 2 * 60_000;

export interface Passkey {
  id: string; // credential id, base64url
  spki: string; // public key, base64url DER
  rpId: string;
  at: number;
}

const b64u = (b: Buffer): string => b.toString('base64url');
const isB64u = (s: unknown, max = 4096): s is string => typeof s === 'string' && s.length > 0 && s.length <= max && /^[A-Za-z0-9_-]+$/.test(s);

function readAll(file: string): Record<string, Passkey> {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && typeof j === 'object' ? (j as Record<string, Passkey>) : {};
  } catch {
    return {};
  }
}

export function passkeyOf(deviceId: string, file: string = PASSKEY_PATH): Passkey | null {
  return readAll(file)[deviceId] ?? null;
}

function save(deviceId: string, k: Passkey, file: string): void {
  const all = readAll(file);
  all[deviceId] = k;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// One live challenge per device and purpose; used once.
const challenges = new Map<string, { value: string; until: number }>();

export function newChallenge(deviceId: string, purpose: 'register' | 'launch', now: number = Date.now()): string {
  const value = b64u(crypto.randomBytes(32));
  challenges.set(`${deviceId}:${purpose}`, { value, until: now + CHALLENGE_TTL_MS });
  return value;
}

function takeChallenge(deviceId: string, purpose: 'register' | 'launch', now: number): string | null {
  const k = `${deviceId}:${purpose}`;
  const c = challenges.get(k);
  challenges.delete(k);
  return c && c.until >= now ? c.value : null;
}

/** The hostname the phone reached Loom on: the WebAuthn relying-party id. */
export function rpIdOf(host: string | undefined): string {
  return String(host ?? '')
    .replace(/:\d+$/, '')
    .toLowerCase();
}

type Check = { ok: true } | { ok: false; detail: string };

function clientDataOk(raw: Buffer, type: string, challenge: string | null, rpId: string): Check {
  let cd: { type?: unknown; challenge?: unknown; origin?: unknown };
  try {
    cd = JSON.parse(raw.toString('utf8'));
  } catch {
    return { ok: false, detail: 'unreadable client data' };
  }
  if (cd.type !== type) return { ok: false, detail: 'wrong ceremony' };
  if (!challenge || cd.challenge !== challenge) return { ok: false, detail: 'That Face ID check expired. Try again.' };
  let host = '';
  try {
    const u = new URL(String(cd.origin));
    if (u.protocol === 'https:') host = u.hostname.toLowerCase();
  } catch {
    /* '' */
  }
  if (!host || host !== rpId) return { ok: false, detail: 'wrong origin' };
  return { ok: true };
}

/** Keep the key the phone just made. Trusted because it comes from the paired device, with this device's fresh challenge. */
export function registerPasskey(deviceId: string, rpId: string, b: Record<string, unknown>, o: { now?: number; file?: string } = {}): Check {
  const now = o.now ?? Date.now();
  if (!isB64u(b.id, 1024) || !isB64u(b.spki) || !isB64u(b.clientDataJSON, 8192)) return { ok: false, detail: 'bad passkey' };
  const cd = clientDataOk(Buffer.from(b.clientDataJSON, 'base64url'), 'webauthn.create', takeChallenge(deviceId, 'register', now), rpId);
  if (!cd.ok) return cd;
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(b.spki, 'base64url'), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ec') return { ok: false, detail: 'unsupported key' };
  } catch {
    return { ok: false, detail: 'bad public key' };
  }
  save(deviceId, { id: b.id, spki: b.spki, rpId, at: now }, o.file ?? PASSKEY_PATH);
  return { ok: true };
}

/** True only for a signature by this device's key over its fresh launch challenge, made with the user verified. */
export function verifyAssertion(deviceId: string, rpId: string, b: Record<string, unknown>, o: { now?: number; file?: string } = {}): Check {
  const now = o.now ?? Date.now();
  const challenge = takeChallenge(deviceId, 'launch', now);
  const k = passkeyOf(deviceId, o.file ?? PASSKEY_PATH);
  if (!k) return { ok: false, detail: 'Face ID is not set up on this phone.' };
  if (!isB64u(b.id, 1024) || !isB64u(b.authenticatorData) || !isB64u(b.clientDataJSON, 8192) || !isB64u(b.signature)) return { ok: false, detail: 'bad assertion' };
  if (b.id !== k.id || k.rpId !== rpId) return { ok: false, detail: 'unknown passkey' };
  const clientData = Buffer.from(b.clientDataJSON, 'base64url');
  const cd = clientDataOk(clientData, 'webauthn.get', challenge, rpId);
  if (!cd.ok) return cd;
  const auth = Buffer.from(b.authenticatorData, 'base64url');
  if (auth.length < 37) return { ok: false, detail: 'bad authenticator data' };
  if (!auth.subarray(0, 32).equals(crypto.createHash('sha256').update(rpId).digest())) return { ok: false, detail: 'wrong site' };
  const flags = auth[32];
  if (!(flags & 0x01) || !(flags & 0x04)) return { ok: false, detail: 'Face ID did not confirm it was you.' };
  const signed = Buffer.concat([auth, crypto.createHash('sha256').update(clientData).digest()]);
  let good = false;
  try {
    good = crypto.verify('sha256', signed, crypto.createPublicKey({ key: Buffer.from(k.spki, 'base64url'), format: 'der', type: 'spki' }), Buffer.from(b.signature, 'base64url'));
  } catch {
    good = false;
  }
  return good ? { ok: true } : { ok: false, detail: 'That Face ID check did not verify.' };
}
