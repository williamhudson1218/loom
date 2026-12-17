import { beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openDb } from '../src/db.ts';
import {
  MEMORY_CAP, shelfOrder, addLessons, addMemory, allAvatarCombos, boardPersonas, buildSystemPrompt, checkHandle, createPersona, decideRoute, decisionForChat,
  deletePersona, editMemory, forgetMemory, getPersona, listMemory, listPersonaChats, logDecision, normalizeAvatar, parseAtMessage, personaViews,
  pickAvatar, facesTooClose, cleanArt, drawAvatar, faceLabel, AVATAR_HAIR_COLOR, recentDecisions, recordPersonaChat, renderAvatarSvg, seededAvatar, updatePersona, writeSystemPrompt, type ChatLite,
} from '../src/personas.ts';
import { getSetting, setSetting } from '../src/settingsSchema.ts';

let db: Database.Database;
beforeEach(() => {
  db = openDb(':memory:');
});

const mk = (handle = 'kit', over: Record<string, unknown> = {}) => {
  const r = createPersona(db, { name: 'Kit', handle, area: 'the web app', brief: 'Own acme/web.', project_dir: '/work/acme-web', ...over }, 1000);
  if (!r.ok) throw new Error(r.error);
  return r.persona;
};

const who = { handle: 'kit', name: 'Kit', area: 'web' };
describe('handles', () => {
  it('accepts one lowercase word and strips an @', () => {
    expect(checkHandle('@Kit')).toEqual({ ok: true, handle: 'kit' });
    expect(checkHandle('ab9')).toMatchObject({ ok: true });
  });
  it('refuses hyphens, digits first, too short or long, and the reserved words', () => {
    for (const h of ['blue-vanilla', '9kit', 'k', 'a'.repeat(21), 'new', 'continue', '', 'ki t', 5]) expect(checkHandle(h).ok, String(h)).toBe(false);
  });
  it('is unique', () => {
    mk('kit');
    expect(createPersona(db, { name: 'Other', handle: 'kit' })).toMatchObject({ ok: false });
  });
});

describe('CRUD', () => {
  it('creates with a seeded face when none is given, and reads it back', () => {
    const p = mk();
    expect(p.avatar).toEqual(seededAvatar('kit'));
    expect(getPersona(db, p.id)?.handle).toBe('kit');
  });
  it('requires a name and an absolute folder', () => {
    expect(createPersona(db, { name: ' ', handle: 'kit' }).ok).toBe(false);
    expect(createPersona(db, { name: 'K', handle: 'kit', project_dir: 'relative/dir' }).ok).toBe(false);
  });
  it('updates only the fields given', () => {
    const p = mk();
    const r = updatePersona(db, p.id, { brief: 'New brief' }, 2000);
    expect(r).toMatchObject({ ok: true, persona: { brief: 'New brief', name: 'Kit', area: 'the web app', updated_at: 2000 } });
    expect(updatePersona(db, p.id, { name: '' }).ok).toBe(false);
    expect(updatePersona(db, 'nope', {}).ok).toBe(false);
  });
  it('delete removes the agent, its memory, decisions and chat links', () => {
    const p = mk();
    addMemory(db, p.id, 'a lesson', 'user');
    logDecision(db, p.id, 'hi', { decision: 'new', rule: 'default', reason: 'x', session_id: 's1' });
    recordPersonaChat(db, p.id, 'claude', 's1');
    expect(deletePersona(db, p.id)).toBe(true);
    for (const t of ['personas', 'persona_memory', 'persona_decisions', 'persona_chats']) expect((db.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n, t).toBe(0);
    expect(deletePersona(db, p.id)).toBe(false);
  });
});

describe('memory', () => {
  it('adds, edits and forgets lines, trimming and flattening them', () => {
    const p = mk();
    const m = addMemory(db, p.id, '  use yarn\nnot npm ', 'user', '', 5);
    expect(m).toMatchObject({ ok: true, memory: { text: 'use yarn not npm', source: 'user' } });
    if (!m.ok) return;
    expect(editMemory(db, p.id, m.memory.id, 'use yarn').ok).toBe(true);
    expect(listMemory(db, p.id).map((l) => l.text)).toEqual(['use yarn']);
    expect(editMemory(db, 'other', m.memory.id, 'x').ok).toBe(false);
    expect(forgetMemory(db, 'other', m.memory.id)).toBe(false);
    expect(forgetMemory(db, p.id, m.memory.id)).toBe(true);
    expect(addMemory(db, p.id, '   ', 'user').ok).toBe(false);
  });
  it('caps at 150 lines, dropping the oldest chat-sourced lines first', () => {
    const p = mk();
    addMemory(db, p.id, 'user line', 'user');
    for (let i = 0; i < MEMORY_CAP + 5; i++) addMemory(db, p.id, `chat ${i}`, 'chat', 's');
    const lines = listMemory(db, p.id);
    expect(lines).toHaveLength(MEMORY_CAP);
    expect(lines[0].text).toBe('user line');
    expect(lines.at(-1)?.text).toBe(`chat ${MEMORY_CAP + 4}`);
    expect(lines.some((l) => l.text === 'chat 0')).toBe(false);
  });
  it('a full memory of user lines drops the oldest user line rather than refusing', () => {
    const p = mk();
    for (let i = 0; i < MEMORY_CAP; i++) addMemory(db, p.id, `u${i}`, 'user');
    expect(addMemory(db, p.id, 'newest', 'user').ok).toBe(true);
    const lines = listMemory(db, p.id);
    expect(lines).toHaveLength(MEMORY_CAP);
    expect(lines[0].text).toBe('u1');
  });
});

describe('lessons', () => {
  it('stores up to 3 trimmed non-empty lessons as chat lines for the owner and stamps the chat', () => {
    const p = mk();
    recordPersonaChat(db, p.id, 'claude', 's1', { now: 10 });
    const r = addLessons(db, 's1', ['  one ', '', 'two', 'three', 'four'], 99);
    expect(r).toEqual({ ok: true, persona_id: p.id, added: 3 });
    expect(listMemory(db, p.id).map((l) => [l.text, l.source, l.source_session_id])).toEqual([['one', 'chat', 's1'], ['two', 'chat', 's1'], ['three', 'chat', 's1']]);
    expect(listPersonaChats(db, p.id)[0].lessons_at).toBe(99);
  });
  it('refuses a chat no agent owns, and a bad payload', () => {
    expect(addLessons(db, 'zzz', ['x'])).toMatchObject({ ok: false });
    expect(addLessons(db, '', ['x']).ok).toBe(false);
    expect(addLessons(db, 's1', 'x').ok).toBe(false);
  });
});

describe('the board view', () => {
  const views: ChatLite[] = [
    { agent: 'claude', session_id: 's1', title: 'Fix the footer', last_active_at: 500 },
    { agent: 'claude', session_id: 's2', title: 'Add dark mode', last_active_at: 900 },
  ];
  it('derives chat and agent state from the live snapshot', () => {
    const p = mk();
    recordPersonaChat(db, p.id, 'claude', 's1', { now: 100 });
    recordPersonaChat(db, p.id, 'claude', 's2', { now: 200 });
    recordPersonaChat(db, p.id, 'claude', 's3', { origin: 'handoff', from: 's1', now: 300 });
    let v = personaViews(db, views, {})[0];
    expect(v.state).toBe('asleep');
    expect(v.chats.map((c) => [c.session_id, c.state])).toEqual([['s2', 'not_running'], ['s1', 'not_running'], ['s3', 'not_running']]);
    expect(v.chats[2]).toMatchObject({ title: '', origin: 'handoff', from_session_id: 's1' });
    v = personaViews(db, views, { 'claude:s1': { running: true } })[0];
    expect(v.state).toBe('your_turn');
    v = personaViews(db, views, { 'claude:s1': { running: true }, 'claude:s2': { running: true, working: true } })[0];
    expect(v.state).toBe('working');
    expect(v.chats.find((c) => c.session_id === 's2')?.state).toBe('working');
    expect(v).toMatchObject({ memory_cap: 150, handle: 'kit' });
    expect(v.avatar_svg).toContain('<svg');
  });
  it('boardPersonas keys chats by agent:session with the latest decision', () => {
    const p = mk();
    recordPersonaChat(db, p.id, 'claude', 's1');
    logDecision(db, p.id, 'first', { decision: 'new', rule: 'default', reason: 'old', session_id: 's1' });
    logDecision(db, p.id, 'second', { decision: 'resume', rule: 'explicit', reason: 'newer', session_id: 's1' });
    const b = boardPersonas(db, views, {});
    expect(b.personas).toEqual([expect.objectContaining({ handle: 'kit', state: 'asleep' })]);
    expect(b.personas[0]).not.toHaveProperty('brief');
    expect(b.persona_chats['claude:s1']).toEqual({ persona_id: p.id, origin: 'new', from_session_id: '', decision: { decision: 'resume', rule: 'explicit', reason: 'newer' } });
    expect(decisionForChat(db, 'nope')).toBeNull();
    expect(recentDecisions(db, p.id, 1)).toHaveLength(1);
  });
});

describe('the system prompt', () => {
  it('names the agent, brief, memory, recent chats and the lessons instruction', () => {
    const p = mk();
    addMemory(db, p.id, 'Prefer small PRs', 'user');
    recordPersonaChat(db, p.id, 'claude', 'sid-abc', { now: Date.UTC(2026, 11, 1) });
    const t = buildSystemPrompt(db, p, [{ agent: 'claude', session_id: 'sid-abc', title: 'Footer fix', last_active_at: Date.UTC(2026, 11, 3) }]);
    expect(t).toContain('You are Kit (@kit)');
    expect(t).toContain('Own acme/web.');
    expect(t).toContain('What you have learned\n- Prefer small PRs');
    expect(t).toContain('- Footer fix (2026-12-03) sid-abc');
    expect(t).toContain('loom persona lessons');
  });
  it('lists at most 10 chats and stays under 6 KB with a huge brief and full memory', () => {
    const p = mk('big', { brief: 'x'.repeat(8000) });
    for (let i = 0; i < MEMORY_CAP; i++) addMemory(db, p.id, 'm'.repeat(250), 'user');
    for (let i = 0; i < 15; i++) recordPersonaChat(db, p.id, 'claude', `s${i}`, { now: i });
    const t = buildSystemPrompt(db, getPersona(db, p.id)!, []);
    expect(t.length).toBeLessThanOrEqual(6000);
    expect(t.split('\n').filter((l) => /^- Untitled/.test(l))).toHaveLength(10);
  });
  it('writes system.md under the home folder', () => {
    const p = mk();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-persona-'));
    const f = writeSystemPrompt(db, p, [], {}, home);
    expect(f).toBe(path.join(home, 'personas', p.id, 'system.md'));
    expect(fs.readFileSync(f, 'utf-8')).toContain('@kit');
    fs.rmSync(home, { recursive: true });
  });
});

describe('parseAtMessage', () => {
  it('splits the name from the message and lowercases it', () => {
    expect(parseAtMessage('@Kit fix the footer')).toEqual({ name: 'kit', rest: 'fix the footer', explicit: null });
    expect(parseAtMessage('  @blue-vanilla  hi\nthere ')).toEqual({ name: 'blue-vanilla', rest: 'hi\nthere', explicit: null });
  });
  it('takes a leading new or continue off the message', () => {
    expect(parseAtMessage('@kit new fix it')).toEqual({ name: 'kit', rest: 'fix it', explicit: 'new' });
    expect(parseAtMessage('@kit CONTINUE where we left off')).toEqual({ name: 'kit', rest: 'where we left off', explicit: 'continue' });
    expect(parseAtMessage('@kit newsletter ideas')).toMatchObject({ rest: 'newsletter ideas', explicit: null });
    expect(parseAtMessage('@kit new')).toEqual({ name: 'kit', rest: '', explicit: 'new' });
  });
  it('is null when it does not start with @name', () => {
    for (const t of ['kit hi', 'hello @kit', '@', '@ kit', '']) expect(parseAtMessage(t), t).toBeNull();
  });
});

describe('decideRoute', () => {
  const facts = { handles: ['kit'], paneNames: ['blue-vanilla'], chats: [{ agent: 'claude' as const, session_id: 's9', last_active_at: 5 }] };
  const go = (t: string, f = facts) => decideRoute(parseAtMessage(t)!, f);
  it('defaults to a new chat', () => {
    expect(go('@kit fix it')).toMatchObject({ kind: 'new', rule: 'default', text: 'fix it' });
  });
  it('explicit new and continue', () => {
    expect(go('@kit new fix it')).toMatchObject({ kind: 'new', rule: 'explicit' });
    expect(go('@kit continue fix it')).toMatchObject({ kind: 'resume', rule: 'explicit', session_id: 's9', text: 'fix it' });
  });
  it('continue with no earlier chat starts a new one and says so', () => {
    const r = go('@kit continue fix it', { ...facts, chats: [] });
    expect(r).toMatchObject({ kind: 'new', rule: 'explicit' });
    expect((r as { reason: string }).reason).toMatch(/no earlier chat/);
  });
  it('relays to a running pane by name, and keeps new/continue as part of that message', () => {
    expect(go('@blue-vanilla new idea')).toMatchObject({ kind: 'relay', paneName: 'blue-vanilla', text: 'new idea' });
  });
  it('unknown names, and an empty message', () => {
    expect(go('@ghost hi').kind).toBe('unknown');
    expect(go('@red-pear hi').kind).toBe('unknown');
    expect(go('@kit').kind).toBe('empty');
    expect(go('@kit new').kind).toBe('empty');
  });
});

describe('the face', () => {
  const combos = allAvatarCombos();
  it('draws every combination of traits as clean inline SVG', () => {
    expect(combos).toHaveLength(6 * 3 * 4 * 7 + 7 * 3 * 4 * 6);
    const seen = new Set<string>();
    for (const t of combos) {
      const svg = renderAvatarSvg(t);
      seen.add(svg);
      expect(svg.startsWith('<svg ')).toBe(true);
      expect(svg).toContain('viewBox="0 0 40 40"');
      expect(svg.endsWith('</svg>')).toBe(true);
      expect(svg).not.toMatch(/id=|<script|href|url\(|javascript|\\|`|on\w+=/i);
      expect(svg.match(/</g)!.length).toBe(svg.match(/>/g)!.length);
    }
    expect(seen.size).toBe(combos.length);
  });
  it('draws every colour in the palettes', () => {
    for (let i = 0; i < 40; i++) expect(renderAvatarSvg(seededAvatar('seed' + i))).toContain('<circle');
  });
  it('normalizeAvatar fills anything invalid from the fallback', () => {
    const fb = seededAvatar('kit');
    expect(normalizeAvatar(null, fb)).toEqual(fb);
    expect(normalizeAvatar({ hair: 'mohawk', bg: 'red', eyes: 'WIDE', accessory: 'cap' }, fb)).toEqual({ ...fb, eyes: 'wide', accessory: 'cap' });
    expect(normalizeAvatar([1], fb)).toEqual(fb);
  });
  it('faces come in every kind, and a face saved before kinds stays human', () => {
    const kinds = new Set(Array.from({ length: 200 }, (_, i) => seededAvatar('k' + i).kind));
    expect(kinds.size).toBe(8);
    const old = { bg: '#5b6cff', skin: '#e0a878', hair_color: '#2b2230', hair: 'curly', eyes: 'smile', mouth: 'grin', accessory: 'glasses' };
    expect(normalizeAvatar(old).kind).toBe('human');
    expect(normalizeAvatar({ kind: 'Robot', accessory: 'beard' })).toMatchObject({ kind: 'robot', accessory: 'none' });
    const robot = { ...seededAvatar('r'), kind: 'robot' as const, color: '#aab2c0' };
    expect(facesTooClose(robot, { ...robot, accessory: 'cap' })).toBe(true);
    expect(facesTooClose(robot, { ...robot, kind: 'cat' })).toBe(false);
    expect(facesTooClose(robot, { ...robot, color: '#7bc96f' })).toBe(false);
    expect(normalizeAvatar({ kind: 'cat', color: '#a78bfa', bg: '#8b5cf6' }).bg).toBe('#3aa0e8');
    expect(normalizeAvatar({ kind: 'human', hair: 'bald', color: '#a78bfa', bg: '#8b5cf6' }).bg).toBe('#8b5cf6');
  });
  it('cleanArt keeps plain shapes and drops everything else', () => {
    const good = '<rect width="64" height="64" fill="#223"/><g transform="rotate(5 32 32)"><circle cx="32" cy="32" r="20" fill="#fc0"/></g>';
    expect(cleanArt('<svg viewBox="0 0 64 64" onload="x()">' + good + '</svg>')).toBe(good);
    expect(cleanArt(good)).toBe(good);
    const dirty = cleanArt(
      '<svg><script>alert(1)</script><style>*{}</style><defs><linearGradient id="g"/></defs><text>hi</text><image href="http://x"/>' +
        '<a href="javascript:x"><circle id="c" class="k" style="fill:red" onclick="x()" cx="1" cy="1" r="1" fill="url(#g)" stroke="javascript:1"/></a>' +
        "<path d='M0 0L1 1' fill='#fff'/></svg>",
    );
    expect(dirty).toBe('<circle cx="1" cy="1" r="1"/><path d="M0 0L1 1" fill="#fff"/>');
    expect(cleanArt('<g><circle r="1"/>')).toBe('');
    expect(cleanArt('<circle r="1"/></g>')).toBe('');
    expect(cleanArt('<g></g>')).toBe('');
    expect(cleanArt('<svg>just words</svg>')).toBe('');
    expect(cleanArt('<circle r="1"/>'.repeat(2000))).toBe('');
    expect(cleanArt(42)).toBe('');
  });
  it('a drawn face is what gets rendered, and survives a save', () => {
    const art = '<rect width="64" height="64" fill="#223"/><circle cx="32" cy="32" r="20" fill="#fc0"/>';
    const t = normalizeAvatar({ ...seededAvatar('kit'), art: '<svg>' + art + '<script>x</script></svg>', what: 'a <b>sun</b> on navy!' });
    expect(t.art).toBe(art);
    expect(t.what).toBe('a bsunb on navy');
    const svg = renderAvatarSvg(t);
    expect(svg).toContain('viewBox="0 0 64 64"');
    expect(svg).toContain(art);
    expect(svg).not.toMatch(/id=|<script|href|url\(|javascript|\\|`|on\w+=/i);
    expect(normalizeAvatar({ ...seededAvatar('kit'), art: '<script>x</script>', what: 'x' })).toEqual(seededAvatar('kit'));
    expect(faceLabel(t)).toBe('a bsunb on navy');
    expect(faceLabel({ ...seededAvatar('kit'), kind: 'fox' })).toBe('a cartoon fox');
  });
  it('drawAvatar takes the drawing from the answer, tells the model what is taken, and gives null for anything unusable', async () => {
    let seen = '';
    const got = await drawAvatar(who, async (prompt, o) => { seen = prompt + '|' + o?.model; return 'WHAT: a tiny lighthouse\n<svg viewBox="0 0 64 64"><rect width="64" height="64" fill="#123"/><circle cx="32" cy="20" r="6" fill="#fe8"/></svg>\nHope you like it'; }, { taken: ['a cartoon fox'] });
    expect(got).toEqual({ what: 'a tiny lighthouse', art: '<rect width="64" height="64" fill="#123"/><circle cx="32" cy="20" r="6" fill="#fe8"/>' });
    expect(seen).toContain('- a cartoon fox');
    expect(seen.endsWith('|opus')).toBe(true);
    expect(await drawAvatar(who, async () => 'no drawing')).toBeNull();
    expect(await drawAvatar(who, async () => { throw new Error('boom'); })).toBeNull();
    expect(await drawAvatar(who, () => new Promise(() => {}), { timeoutMs: 20 })).toBeNull();
  });
  it('a non-human picked face has no shoulders', () => {
    expect(renderAvatarSvg({ ...seededAvatar('kit'), kind: 'human' })).toContain('#f4f5fa');
    expect(renderAvatarSvg({ ...seededAvatar('kit'), kind: 'robot', color: '#7bc96f' })).not.toContain('M6.2 34.5');
  });
  it('a seeded pick is stable per seed and varies across seeds', () => {
    expect(seededAvatar('kit')).toEqual(seededAvatar('kit'));
    expect(new Set(Array.from({ length: 30 }, (_, i) => JSON.stringify(seededAvatar('h' + i)))).size).toBeGreaterThan(20);
  });
  it('pickAvatar takes the model JSON, filling gaps from the seeded pick', async () => {
    const got = await pickAvatar(who, async () => 'Sure!\n{"hair":"curly","eyes":"smile","bg":"#e0558a","mouth":"nope"}');
    expect(got).toMatchObject({ hair: 'curly', eyes: 'smile', bg: '#e0558a', mouth: seededAvatar('kit').mouth });
  });
  it('pickAvatar shows the model the faces already taken and never returns one too close to them', async () => {
    const taken = [{ ...seededAvatar('x'), kind: 'human' as const, hair: 'curly' as const, hair_color: AVATAR_HAIR_COLOR[0], accessory: 'glasses' as const }];
    let seen = '';
    const same = JSON.stringify(taken[0]);
    const got = await pickAvatar(who, async (prompt) => { seen = prompt; return same; }, { taken });
    expect(seen).toContain(same);
    expect(facesTooClose(got, taken[0])).toBe(false);
    expect(got.eyes).toBe(taken[0].eyes);
    // A face that already stands apart is left alone.
    const other = { ...taken[0], hair: 'bald' as const };
    expect(await pickAvatar(who, async () => JSON.stringify(other), { taken })).toEqual(other);
    // The fallback stands apart too.
    const fb = await pickAvatar(who, async () => '', { taken: [seededAvatar(who.handle)] });
    expect(facesTooClose(fb, seededAvatar(who.handle))).toBe(false);
  });
  it('pickAvatar falls back on a runner error, junk output, or a timeout', async () => {
    const fb = seededAvatar('kit');
    expect(await pickAvatar(who, async () => { throw new Error('boom'); })).toEqual(fb);
    expect(await pickAvatar(who, async () => 'no json here')).toEqual(fb);
    expect(await pickAvatar(who, () => new Promise(() => {}), { timeoutMs: 20 })).toEqual(fb);
  });
  it('try again differs from the first pick', async () => {
    const a = await pickAvatar(who, async () => '');
    const b = await pickAvatar(who, async () => '', { attempt: 1 });
    expect(b).not.toEqual(a);
  });
});

describe('the shelf setting', () => {
  it('defaults to open and takes only the three states', () => {
    expect(getSetting(db, 'agents_shelf')).toBe('open');
    expect(setSetting(db, 'agents_shelf', 'hidden')).toMatchObject({ ok: true });
    expect(getSetting(db, 'agents_shelf')).toBe('hidden');
    expect(setSetting(db, 'agents_shelf', 'gone').ok).toBe(false);
  });
});

describe('shelfOrder', () => {
  it('puts agents waiting on you first, then the most recently active, keeping ties in stored order', () => {
    const l = [
      { id: 'a', state: 'asleep' as const, last_active_at: 5 },
      { id: 'b', state: 'working' as const, last_active_at: 9 },
      { id: 'c', state: 'your_turn' as const, last_active_at: 1 },
      { id: 'd', state: 'asleep' as const, last_active_at: 5 },
    ];
    expect(shelfOrder(l).map((x) => x.id)).toEqual(['c', 'b', 'a', 'd']);
  });
});
