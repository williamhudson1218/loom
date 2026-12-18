import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.ts';
import { parseJsonlFile } from '../src/parser.ts';
import { upsertChat } from '../src/indexer.ts';
import { toChatViews, renderDashboard } from '../src/dashboard.ts';
import { GROUPING_JS } from '../src/grouping.ts';
import { SIDESORT_JS } from '../src/sidesort.ts';
import { autoFileLiveChats, autoFileTarget, chatGroupMap, chatGroupMoveLine, cleanSessionPattern, createGroup, deleteGroup, listGroups, renameGroup, reorderGroups, sessionPatternMatches, setChatGroup, setGroupPattern } from '../src/chatgroups.ts';

const FIX = path.join(__dirname, 'fixtures', 'sample-chat.jsonl');
async function seeded(file = ':memory:') {
  const db = openDb(file);
  const chat = await parseJsonlFile(FIX);
  upsertChat(db, chat, 1000, 5000);
  return { db, agent: chat.agent, sid: chat.session_id };
}

describe('chat groups data layer', () => {
  it('reports the group a move left, and logs one line per change naming the route', () => {
    const db = openDb(':memory:');
    const a = createGroup(db, 'A') as { group: { id: number } };
    const b = createGroup(db, 'B') as { group: { id: number } };
    const sid = 'unindexed-sid';
    const into = setChatGroup(db, 'claude', sid, a.group.id, { allowUnindexed: true });
    expect(into).toMatchObject({ ok: true, from: null });
    expect(chatGroupMoveLine('phone', 'claude', sid, into)).toBe(`groups: phone claude:${sid} none -> ${a.group.id}`);
    const again = setChatGroup(db, 'claude', sid, a.group.id, { allowUnindexed: true });
    expect(chatGroupMoveLine('desktop', 'claude', sid, again)).toBeNull();
    const across = setChatGroup(db, 'claude', sid, b.group.id, { allowUnindexed: true });
    expect(chatGroupMoveLine('desktop', 'claude', sid, across)).toBe(`groups: desktop claude:${sid} ${a.group.id} -> ${b.group.id}`);
    const out = setChatGroup(db, 'claude', sid, null);
    expect(out).toMatchObject({ ok: true, group: null, from: b.group.id });
    expect(chatGroupMoveLine('phone', 'claude', sid, out)).toBe(`groups: phone claude:${sid} ${b.group.id} -> none`);
    expect(chatGroupMoveLine('phone', 'claude', sid, setChatGroup(db, 'claude', sid, null))).toBeNull();
    expect(chatGroupMoveLine('desktop', 'claude', 'x', setChatGroup(db, 'claude', 'x', 999))).toBe('groups: desktop claude:x refused (unknown group)');
    db.close();
  });

  it('creates groups with unique case-insensitive names, in creation order', async () => {
    const { db } = await seeded();
    expect(createGroup(db, '  Billing  ')).toMatchObject({ ok: true, group: { name: 'Billing' } });
    expect(createGroup(db, 'billing')).toMatchObject({ ok: false, code: 409 });
    expect(createGroup(db, '   ')).toMatchObject({ ok: false, code: 400 });
    createGroup(db, 'Alpha');
    expect(listGroups(db).map((g) => g.name)).toEqual(['Billing', 'Alpha']);
    db.close();
  });

  it('moves a chat in and out, one group at a time, and counts members', async () => {
    const { db, agent, sid } = await seeded();
    const a = createGroup(db, 'A') as { group: { id: number } };
    const b = createGroup(db, 'B') as { group: { id: number } };
    expect(setChatGroup(db, agent, sid, a.group.id)).toMatchObject({ ok: true, group: { name: 'A' } });
    expect(setChatGroup(db, agent, sid, b.group.id)).toMatchObject({ ok: true, group: { name: 'B' } });
    expect(listGroups(db).map((g) => g.count)).toEqual([0, 1]);
    expect(chatGroupMap(db).get(`${agent}:${sid}`)).toMatchObject({ name: 'B' });
    expect(setChatGroup(db, agent, sid, 999)).toMatchObject({ ok: false, code: 404 });
    expect(setChatGroup(db, agent, 'nope', a.group.id)).toMatchObject({ ok: false, code: 404 });
    expect(setChatGroup(db, agent, 'fresh', a.group.id, { allowUnindexed: true })).toMatchObject({ ok: true });
    expect(setChatGroup(db, agent, 'fresh', null)).toMatchObject({ ok: true, group: null });
    expect(setChatGroup(db, agent, sid, null)).toMatchObject({ ok: true, group: null });
    expect(chatGroupMap(db).size).toBe(0);
    db.close();
  });

  it('renames (refusing a clash) and deleting returns the chats to ungrouped', async () => {
    const { db, agent, sid } = await seeded();
    const a = createGroup(db, 'A') as { group: { id: number } };
    createGroup(db, 'B');
    expect(renameGroup(db, a.group.id, 'b')).toMatchObject({ ok: false, code: 409 });
    expect(renameGroup(db, a.group.id, 'Renamed')).toMatchObject({ ok: true });
    expect(renameGroup(db, 999, 'x')).toMatchObject({ ok: false, code: 404 });
    setChatGroup(db, agent, sid, a.group.id);
    expect(deleteGroup(db, a.group.id)).toMatchObject({ ok: true });
    expect(listGroups(db).map((g) => g.name)).toEqual(['B']);
    expect(chatGroupMap(db).size).toBe(0);
    expect(deleteGroup(db, a.group.id)).toMatchObject({ ok: false, code: 404 });
    db.close();
  });

  it('survives a restart and reaches the board view', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-groups-'));
    const file = path.join(dir, 'loom.db');
    try {
      const first = await seeded(file);
      const g = createGroup(first.db, 'Keep') as { group: { id: number } };
      setChatGroup(first.db, first.agent, first.sid, g.group.id);
      first.db.close();
      const db = openDb(file);
      const view = toChatViews(db).find((v) => v.session_id === first.sid)!;
      expect(view.group).toEqual({ id: g.group.id, name: 'Keep' });
      expect(listGroups(db)).toEqual([{ id: g.group.id, name: 'Keep', count: 1, session_pattern: '' }]);
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('group session patterns', () => {
  it('matches literal text and * only, case-insensitively, against the whole name', () => {
    expect(sessionPatternMatches('loom-research-*', 'loom-research-1')).toBe(true);
    expect(sessionPatternMatches('LOOM-Research-*', 'loom-research-')).toBe(true);
    expect(sessionPatternMatches('loom-research-*', 'my-loom-research-1')).toBe(false);
    expect(sessionPatternMatches('loom-research', 'loom-research-1')).toBe(false);
    expect(sessionPatternMatches('*-research-*', 'loom-research-9')).toBe(true);
    expect(sessionPatternMatches('loom-a.c', 'loom-abc')).toBe(false);
    expect(sessionPatternMatches('loom-a.c', 'loom-a.c')).toBe(true);
    expect(sessionPatternMatches('', 'anything')).toBe(false);
    expect(sessionPatternMatches('*', '')).toBe(true);
  });
  it('cleans a pattern: trimmed, capped, nothing else rejected', () => {
    expect(cleanSessionPattern('  loom-x-*  ')).toBe('loom-x-*');
    expect(cleanSessionPattern('a'.repeat(200))).toHaveLength(80);
    expect(cleanSessionPattern(5)).toBe('');
  });
  it('picks the first group in display order whose pattern matches, unless the chat is settled', () => {
    const groups = [{ id: 1, session_pattern: '' }, { id: 2, session_pattern: 'loom-r-*' }, { id: 3, session_pattern: 'loom-*' }];
    expect(autoFileTarget(groups, 'loom-r-1', { member: false, filed: false })).toBe(2);
    expect(autoFileTarget(groups, 'loom-z', { member: false, filed: false })).toBe(3);
    expect(autoFileTarget(groups, 'other', { member: false, filed: false })).toBeNull();
    expect(autoFileTarget(groups, 'loom-r-1', { member: true, filed: false })).toBeNull();
    expect(autoFileTarget(groups, 'loom-r-1', { member: false, filed: true })).toBeNull();
  });

  it('stores the pattern, lists it, and rejects an unknown group', async () => {
    const { db } = await seeded();
    const g = createGroup(db, 'Research') as { group: { id: number } };
    expect(listGroups(db)[0].session_pattern).toBe('');
    expect(setGroupPattern(db, g.group.id, '  loom-research-*  ')).toMatchObject({ ok: true, group: { id: g.group.id, session_pattern: 'loom-research-*' } });
    expect(listGroups(db)[0].session_pattern).toBe('loom-research-*');
    expect(setGroupPattern(db, g.group.id, '')).toMatchObject({ ok: true });
    expect(listGroups(db)[0].session_pattern).toBe('');
    expect(setGroupPattern(db, 999, 'x')).toMatchObject({ ok: false, code: 404 });
    db.close();
  });

  it('files a live chat once, and leaves it where the user puts it afterwards', async () => {
    const { db, agent, sid } = await seeded();
    const a = (createGroup(db, 'A') as any).group.id;
    const b = (createGroup(db, 'B') as any).group.id;
    const live = [{ agent, session_id: sid, tmux_session: 'loom-research-2' }];
    expect(autoFileLiveChats(db, live)).toEqual([]);
    setGroupPattern(db, b, 'loom-research-*');
    setGroupPattern(db, a, 'loom-*');
    // A is first in display order, so it wins.
    expect(autoFileLiveChats(db, live)).toEqual([{ agent, session_id: sid, group: { id: a, name: 'A' } }]);
    expect(chatGroupMap(db).get(`${agent}:${sid}`)).toMatchObject({ id: a });
    // The user drags it out, then into another group: neither is undone.
    setChatGroup(db, agent, sid, null);
    expect(autoFileLiveChats(db, live)).toEqual([]);
    expect(chatGroupMap(db).size).toBe(0);
    setChatGroup(db, agent, sid, b);
    expect(autoFileLiveChats(db, live)).toEqual([]);
    expect(chatGroupMap(db).get(`${agent}:${sid}`)).toMatchObject({ id: b });
    db.close();
  });

  it('never moves a chat that already has a group, and does not retry it later', async () => {
    const { db, agent, sid } = await seeded();
    const a = (createGroup(db, 'A') as any).group.id;
    const b = (createGroup(db, 'B') as any).group.id;
    setChatGroup(db, agent, sid, b);
    setGroupPattern(db, a, 'loom-*');
    const live = [{ agent, session_id: sid, tmux_session: 'loom-x' }];
    expect(autoFileLiveChats(db, live)).toEqual([]);
    setChatGroup(db, agent, sid, null);
    expect(autoFileLiveChats(db, live)).toEqual([]);
    db.close();
  });

  it('does nothing for a chat whose session matches no pattern, and files it once it does', async () => {
    const { db, agent, sid } = await seeded();
    const a = (createGroup(db, 'A') as any).group.id;
    setGroupPattern(db, a, 'loom-research-*');
    expect(autoFileLiveChats(db, [{ agent, session_id: sid, tmux_session: 'loom-other' }])).toEqual([]);
    expect(autoFileLiveChats(db, [{ agent, session_id: sid, tmux_session: 'loom-research-1' }])).toHaveLength(1);
    db.close();
  });

  it('adds the column to a database made before it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-groups-'));
    const file = path.join(dir, 'loom.db');
    try {
      const first = await seeded(file);
      createGroup(first.db, 'One');
      first.db.exec(`ALTER TABLE chat_groups DROP COLUMN session_pattern`);
      first.db.close();
      const db = openDb(file);
      expect(listGroups(db)[0].session_pattern).toBe('');
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('splitUserGroups', () => {
  const { splitUserGroups } = new Function(`${GROUPING_JS}; return {splitUserGroups};`)() as {
    splitUserGroups: (rows: R[], groups: { id: number; name: string }[], f: (c: R) => number, keepEmpty: boolean) => { groups: { id: number; name: string; rows: R[] }[]; rest: R[] };
  };
  type R = { id: string; g: number };
  const rows: R[] = [{ id: 'a', g: 2 }, { id: 'b', g: 0 }, { id: 'c', g: 1 }, { id: 'd', g: 2 }, { id: 'e', g: 9 }];
  const groups = [{ id: 1, name: 'One' }, { id: 2, name: 'Two' }, { id: 3, name: 'Three' }];
  const f = (c: R) => c.g;

  it('keeps definition order, incoming row order, and sends unknown groups to the main list', () => {
    const sp = splitUserGroups(rows, groups, f, false);
    expect(sp.groups.map((g) => [g.name, g.rows.map((r) => r.id)])).toEqual([['One', ['c']], ['Two', ['a', 'd']]]);
    expect(sp.rest.map((r) => r.id)).toEqual(['b', 'e']);
  });
  it('shows empty groups only when asked', () => {
    expect(splitUserGroups(rows, groups, f, true).groups.map((g) => g.name)).toEqual(['One', 'Two', 'Three']);
  });
  it('orders each group by the same comparator as the main list', () => {
    const { sortComparator } = new Function(`${SIDESORT_JS}; return {sortComparator};`)() as {
      sortComparator: (m: string, f: Record<string, (c: { id: string; s: number }) => unknown>) => (a: { id: string; s: number }, b: { id: string; s: number }) => number;
    };
    const cmp = sortComparator('recent', { started: () => 0, stamp: (c) => c.s, key: (c) => c.id });
    const rs = [{ id: 'a', s: 1, g: 2 }, { id: 'b', s: 5, g: 0 }, { id: 'c', s: 3, g: 2 }, { id: 'd', s: 9, g: 2 }];
    const sp = splitUserGroups(rs as never, groups, (c) => (c as { g: number }).g, false);
    expect(sp.groups[0].rows.slice().sort(cmp as never).map((r) => (r as unknown as { id: string }).id)).toEqual(['d', 'c', 'a']);
  });
});

describe('empty group fold', () => {
  const { splitUserGroups, emptyGroupsOf, emptyFoldLabel } = new Function(`${GROUPING_JS}; return {splitUserGroups, emptyGroupsOf, emptyFoldLabel};`)() as any;
  const groups = [{ id: 1, name: 'One' }, { id: 2, name: 'Two' }, { id: 3, name: 'Three' }];
  it('lists the groups with no chats, in definition order', () => {
    const rows = [{ g: 2 }, { g: 0 }];
    const sp = splitUserGroups(rows, groups, (c: { g: number }) => c.g, false);
    expect(sp.groups.map((g: { id: number }) => g.id)).toEqual([2]);
    expect(emptyGroupsOf(groups, sp).map((g: { id: number }) => g.id)).toEqual([1, 3]);
    expect(emptyGroupsOf(groups, splitUserGroups([], groups, () => 0, false))).toHaveLength(3);
    expect(emptyGroupsOf([], splitUserGroups(rows, [], () => 0, false))).toEqual([]);
  });
  it('words the line for one and many, closed and open', () => {
    expect(emptyFoldLabel(3, false)).toBe('▸ 3 empty groups');
    expect(emptyFoldLabel(1, false)).toBe('▸ 1 empty group');
    expect(emptyFoldLabel(2, true)).toBe('▾ 2 empty groups');
  });
});

describe('sidebar wiring', () => {
  it('drops the old placeholder and folds empty groups behind one line, kept in the DOM for drags', () => {
    const html = renderDashboard([], 1000, {}, 'claude', [], [], '', null, [], {}, [{ id: 1, name: 'Billing', count: 0, session_pattern: '' }]);
    expect(html).not.toContain('Empty. Drag a chat here');
    expect(html).toContain("'ugrp:empty'");
    expect(html).toContain('emptyFoldLabel(');
    expect(html).toContain("classList.toggle('dragchat'");
    expect(html).toContain('#sidelist.dragchat .emptybox');
    expect(html).toContain('/api/groups/pattern');
    expect(html).toContain('Auto-file sessions');
    expect(html).toContain('loom-research-*');
  });
  it('saves a typed auto-file pattern when the group menu closes, not only on Enter', () => {
    const html = renderDashboard([], 1000, {}, 'claude', [], [], '', null, [], {}, [{ id: 1, name: 'Billing', count: 0, session_pattern: '' }]);
    const close = html.slice(html.indexOf('function closeCtx(){'), html.indexOf('function closeCtx(){') + 600);
    expect(close).toContain("$('#grppat')");
    expect(close).toContain("pv!==groupPatternOf(g)");
    expect(close).toContain("grpPost('/api/groups/pattern',{id:g.id,pattern:pv})");
  });
  const html = renderDashboard([], 1000, {}, 'claude', [], [], '', null, [], {}, [{ id: 1, name: 'Billing', count: 0, session_pattern: '' }]);
  it('embeds the group list and renders user groups through the shared ordering and collapse code', () => {
    expect(html).toContain('"groups":[{"id":1,"name":"Billing","count":0,"session_pattern":""}]');
    expect(html).toContain("orderRows(gk,gfm.roots,selKey)");
    expect(html).toContain("'ugrp:'+g.id");
  });
  it('keeps Stale to ungrouped chats: the stale split runs on what the groups left over', () => {
    expect(html.indexOf('splitUserGroups(rows')).toBeLessThan(html.indexOf('splitStale(rows,chatKey'));
  });
});

describe('chat group order', () => {
  const ids = (db: any) => listGroups(db).map((g) => g.name);
  it('reorders in one go, new groups land last, and rejects bad id lists', async () => {
    const { db } = await seeded();
    const a = (createGroup(db, 'A') as any).group.id;
    const b = (createGroup(db, 'B') as any).group.id;
    const c = (createGroup(db, 'C') as any).group.id;
    expect(reorderGroups(db, [c, a, b])).toEqual({ ok: true });
    expect(ids(db)).toEqual(['C', 'A', 'B']);
    createGroup(db, 'D');
    expect(ids(db)).toEqual(['C', 'A', 'B', 'D']);
    expect(reorderGroups(db, [a, b])).toMatchObject({ ok: false, code: 400 });
    expect(reorderGroups(db, [a, a, b, c])).toMatchObject({ ok: false, code: 400 });
    expect(reorderGroups(db, [a, b, c, 999])).toMatchObject({ ok: false, code: 400 });
    expect(reorderGroups(db, 'x')).toMatchObject({ ok: false, code: 400 });
    expect(ids(db)).toEqual(['C', 'A', 'B', 'D']);
    deleteGroup(db, c);
    createGroup(db, 'E');
    expect(ids(db)).toEqual(['A', 'B', 'D', 'E']);
    db.close();
  });

  it('backfills positions in id order for a database made before the column', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-groups-'));
    const file = path.join(dir, 'loom.db');
    try {
      const first = await seeded(file);
      createGroup(first.db, 'One');
      createGroup(first.db, 'Two');
      first.db.exec(`ALTER TABLE chat_groups DROP COLUMN position`);
      first.db.close();
      const db = openDb(file);
      expect(ids(db)).toEqual(['One', 'Two']);
      expect((db.prepare(`SELECT position FROM chat_groups ORDER BY id`).all() as any[]).map((r) => r.position)).toEqual([1, 2]);
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('drag helpers', () => {
  const lib = new Function(`${GROUPING_JS}; return { reorderIds, dropGroupOf, applyGroupHoldsTo, dndScrollSpeed };`)() as any;
  const key = (c: any) => c.agent + ':' + c.session_id;
  const G = [{ id: 1, name: 'a' }, { id: 2, name: 'b' }, { id: 3, name: 'c' }];
  it('a dropped chat stays where it was dropped when a stale poll lands, until the write is confirmed', () => {
    const hold: any = { chats: { 'claude:s1': { gid: 2, until: 1000, acked: false } }, order: null };
    const stale = [{ agent: 'claude', session_id: 's1', group: G[0] }];
    lib.applyGroupHoldsTo(hold, stale, G, key, 10);
    expect(stale[0].group).toBe(G[1]);
    // The poll agrees but the write is not confirmed yet: keep holding (an older poll may still land).
    const agrees = [{ agent: 'claude', session_id: 's1', group: G[1] }];
    lib.applyGroupHoldsTo(hold, agrees, G, key, 20);
    expect(hold.chats['claude:s1']).toBeTruthy();
    hold.chats['claude:s1'].acked = true;
    lib.applyGroupHoldsTo(hold, agrees, G, key, 30);
    expect(hold.chats).toEqual({});
    // Out of every group, and expiry lets the server win.
    const h2: any = { chats: { 'claude:s1': { gid: 0, until: 100, acked: false } }, order: null };
    const rows = [{ agent: 'claude', session_id: 's1', group: G[0] }];
    lib.applyGroupHoldsTo(h2, rows, G, key, 50);
    expect(rows[0].group).toBeNull();
    rows[0].group = G[0];
    lib.applyGroupHoldsTo(h2, rows, G, key, 101);
    expect(rows[0].group).toBe(G[0]);
    expect(h2.chats).toEqual({});
  });
  it('a reorder stays put over a stale poll, and yields when the groups changed underneath', () => {
    const hold: any = { chats: {}, order: { ids: [3, 1, 2], until: 1000, acked: true } };
    expect(lib.applyGroupHoldsTo(hold, [], G, key, 10).map((g: any) => g.id)).toEqual([3, 1, 2]);
    expect(hold.order).toBeTruthy();
    expect(lib.applyGroupHoldsTo(hold, [], [G[2], G[0], G[1]], key, 20).map((g: any) => g.id)).toEqual([3, 1, 2]);
    expect(hold.order).toBeNull();
    const h2: any = { chats: {}, order: { ids: [3, 1, 2], until: 1000, acked: false } };
    expect(lib.applyGroupHoldsTo(h2, [], [G[0], G[1]], key, 10).map((g: any) => g.id)).toEqual([1, 2]);
  });
  it('drag autoscroll: still in the middle, faster toward and past each edge, capped', () => {
    expect(lib.dndScrollSpeed(100, 700, 400)).toBe(0);
    expect(lib.dndScrollSpeed(100, 700, 150)).toBeLessThan(0);
    expect(lib.dndScrollSpeed(100, 700, 110)).toBeLessThan(lib.dndScrollSpeed(100, 700, 150));
    expect(lib.dndScrollSpeed(100, 700, 20)).toBe(-22);
    expect(lib.dndScrollSpeed(100, 700, 690)).toBeGreaterThan(0);
    expect(lib.dndScrollSpeed(100, 700, 900)).toBe(22);
  });
  it('reorderIds places the dragged id before or after the target', () => {
    expect(lib.reorderIds([1, 2, 3], 3, 1, false)).toEqual([3, 1, 2]);
    expect(lib.reorderIds([1, 2, 3], 1, 3, true)).toEqual([2, 3, 1]);
    expect(lib.reorderIds([1, 2, 3], 1, 2, true)).toEqual([2, 1, 3]);
    expect(lib.reorderIds([1, 2, 3], 2, 2, true)).toEqual([1, 2, 3]);
    expect(lib.reorderIds([1, 2, 3], 9, 2, true)).toEqual([1, 2, 3]);
    expect(lib.reorderIds([1, 2, 3], 1, 9, true)).toEqual([1, 2, 3]);
  });
  it('dropGroupOf is 0 for ungrouped sections', () => {
    expect(lib.dropGroupOf('7')).toBe(7);
    expect(lib.dropGroupOf(undefined)).toBe(0);
    expect(lib.dropGroupOf('')).toBe(0);
  });
});
