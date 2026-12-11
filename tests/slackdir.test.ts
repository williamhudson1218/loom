import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureUsers, readDirectory, refreshDirectory, resetEnsureUsersForTests } from '../src/slackdir.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'loom-dir-'));
const fakeFetch = (routes: Record<string, unknown>): typeof fetch =>
  (async (url: string) => {
    const method = new URL(url).pathname.split('/').pop()!;
    const body = routes[method];
    if (body instanceof Error) throw body;
    return { status: 200, json: async () => body } as Response;
  }) as unknown as typeof fetch;

describe('slack directory', () => {
  it('reads channel names from the hook cache without the #', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'ch.json'), JSON.stringify({ C1: '#ops', D1: '@alex' }));
    expect(readDirectory(path.join(dir, 'none.json'), path.join(dir, 'ch.json')).channels).toEqual({ C1: 'ops', D1: 'alex' });
  });

  it('collects users, the sender and custom emoji, and writes a cache', async () => {
    const dir = tmp();
    const file = path.join(dir, 'd.json');
    const d = await refreshDirectory({
      token: 't', file, labelsFile: path.join(dir, 'x'),
      fetchImpl: fakeFetch({
        'users.list': { ok: true, members: [{ id: 'U1', name: 'will', profile: { display_name: 'Will H', image_48: 'https://a/b.png' } }, { id: 'U2', deleted: true, name: 'gone' }, { id: 'U3', name: 'amy', real_name: 'Amy', profile: {} }] },
        'auth.test': { ok: true, user_id: 'U1', user: 'will' },
        'emoji.list': { ok: true, emoji: { party: 'https://e/p.png', yes: 'alias:party' } },
      }),
    });
    expect(d.users).toEqual({ U1: 'Will H', U3: 'Amy' });
    expect(d.me).toEqual({ id: 'U1', name: 'Will H', avatar: 'https://a/b.png' });
    expect(d.custom.party).toBe('https://e/p.png');
    expect(readDirectory(file, path.join(dir, 'x')).users.U1).toBe('Will H');
  });

  it('keeps what it had when a call fails', async () => {
    const dir = tmp();
    const file = path.join(dir, 'd.json');
    fs.writeFileSync(file, JSON.stringify({ fetchedAt: 1, users: { U1: 'Kept' }, custom: { a: 'https://x' }, me: { id: 'U1', name: 'Kept', avatar: '' } }));
    const d = await refreshDirectory({ token: 't', file, labelsFile: path.join(dir, 'x'), fetchImpl: fakeFetch({ 'users.list': new Error('offline'), 'emoji.list': { ok: false, error: 'missing_scope' } }) });
    expect(d.users).toEqual({ U1: 'Kept' });
    expect(d.custom).toEqual({ a: 'https://x' });
  });

  it('resolves an external mention via users.info and keeps it across a users.list refresh', async () => {
    resetEnsureUsersForTests();
    const dir = tmp();
    const file = path.join(dir, 'd.json');
    const labelsFile = path.join(dir, 'x');
    let infoCalls = 0;
    const fetchImpl = (async (url: string) => {
      const method = new URL(url).pathname.split('/').pop()!;
      if (method === 'users.info') {
        infoCalls++;
        return { status: 200, json: async () => ({ ok: true, user: { id: 'UEXT00001', name: 'ext', profile: { display_name: 'Ext Person' } } }) } as Response;
      }
      const body = method === 'users.list' ? { ok: true, members: [{ id: 'U1', name: 'in', profile: { display_name: 'Inside' } }] } : { ok: false, error: 'x' };
      return { status: 200, json: async () => body } as Response;
    }) as unknown as typeof fetch;
    const opts = { token: 't', file, labelsFile, fetchImpl };

    ensureUsers(['hi <@UEXT00001>'], opts);
    ensureUsers(['again <@UEXT00001>'], opts); // in flight: no second lookup
    await vi.waitFor(() => expect(readDirectory(file, labelsFile).users.UEXT00001).toBe('Ext Person'));
    expect(infoCalls).toBe(1);

    const d = await refreshDirectory(opts);
    expect(d.users.U1).toBe('Inside');
    expect(readDirectory(file, labelsFile).users.UEXT00001).toBe('Ext Person');
  });

  it('does not hammer an id that failed to resolve', async () => {
    resetEnsureUsersForTests();
    const dir = tmp();
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return { status: 200, json: async () => ({ ok: false, error: 'user_not_found' }) } as Response;
    }) as unknown as typeof fetch;
    const opts = { token: 't', file: path.join(dir, 'd.json'), labelsFile: path.join(dir, 'x'), fetchImpl };
    ensureUsers(['<@UEXT00002>'], opts);
    await vi.waitFor(() => expect(calls).toBe(1));
    await new Promise((r) => setTimeout(r, 20));
    ensureUsers(['<@UEXT00002>'], opts);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(1);
  });
});
