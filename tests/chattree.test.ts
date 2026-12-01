import vm from 'node:vm';
import { describe, it, expect } from 'vitest';
import { renderDashboard } from '../src/dashboard.ts';
import { CHATTREE_JS, famFlatten, nestFamilies } from '../src/chattree.ts';
import { GROUPING_JS } from '../src/grouping.ts';
import { sessionsPayload, type MobileChat } from '../src/mobile/api.ts';

interface Row { id: string; parent?: string; st?: 'turn' | 'working' | 'idle'; live?: boolean; at?: number }
const opts = {
  key: (c: Row) => c.id,
  parent: (c: Row) => c.parent ?? '',
  status: (c: Row) => c.st ?? 'idle',
  live: (c: Row) => c.live !== false,
  urgency: (c: Row) => ({ turn: 5, working: 4, idle: 2 })[c.st ?? 'idle'],
};
const ids = (rs: Row[]) => rs.map((r) => r.id);

describe('nestFamilies', () => {
  it('nests children under a parent in view and leaves unrelated rows as roots', () => {
    const f = nestFamilies<Row>([{ id: 'a' }, { id: 'b', parent: 'a' }, { id: 'c' }, { id: 'd', parent: 'b' }], opts);
    expect(ids(f.roots)).toEqual(['a', 'c']);
    expect(ids(f.kids.a)).toEqual(['b']);
    expect(ids(f.kids.b)).toEqual(['d']);
    expect(f.depth).toMatchObject({ a: 0, b: 1, c: 0, d: 2 });
    expect(f.count).toMatchObject({ a: 2, b: 1 });
    expect(f.size).toMatchObject({ a: 3, c: 1 });
    expect(ids(famFlatten(f, { id: 'a' }, opts.key))).toEqual(['a', 'b', 'd']);
  });

  it('caps display depth at 2 but keeps the nesting', () => {
    const rows: Row[] = [{ id: 'a' }, { id: 'b', parent: 'a' }, { id: 'c', parent: 'b' }, { id: 'd', parent: 'c' }, { id: 'e', parent: 'd' }];
    const f = nestFamilies(rows, opts);
    expect(ids(f.roots)).toEqual(['a']);
    expect([f.depth.c, f.depth.d, f.depth.e]).toEqual([2, 2, 2]);
    expect(ids(famFlatten(f, rows[0], opts.key))).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('renders a child whose parent is not in the row set as a normal top-level row', () => {
    const f = nestFamilies<Row>([{ id: 'k', parent: 'gone' }, { id: 'x' }], opts);
    expect(ids(f.roots)).toEqual(['k', 'x']);
    expect(f.kids).toEqual({});
    expect(f.depth.k).toBe(0);
  });

  it('ignores self-parenting and cycles', () => {
    const self = nestFamilies<Row>([{ id: 'a', parent: 'a' }], opts);
    expect(ids(self.roots)).toEqual(['a']);
    const loop = nestFamilies<Row>([{ id: 'a', parent: 'b' }, { id: 'b', parent: 'a' }, { id: 'x', parent: 'a' }], opts);
    expect(ids(loop.roots).sort()).toEqual(['a', 'b']);
    expect(ids(loop.kids.a)).toEqual(['x']);
  });

  it('rolls up the most urgent descendant status (your turn > working > idle)', () => {
    const f = nestFamilies<Row>([{ id: 'p', st: 'turn' }, { id: 'a', parent: 'p', st: 'working' }, { id: 'b', parent: 'p', st: 'idle' }, { id: 'q' }, { id: 'c', parent: 'q', st: 'idle' }, { id: 'r' }, { id: 'd', parent: 'r', st: 'working' }, { id: 'e', parent: 'd', st: 'turn' }], opts);
    expect(f.status).toMatchObject({ p: 'working', q: 'idle', r: 'turn', d: 'turn' });
  });

  it('dims an ended parent only while a descendant is live', () => {
    const f = nestFamilies<Row>([{ id: 'p', live: false }, { id: 'a', parent: 'p', live: true }, { id: 'q', live: false }, { id: 'b', parent: 'q', live: false }], opts);
    expect(f.dim).toEqual({ p: true });
  });

  it('orders children with cmp, else by incoming order', () => {
    const rows: Row[] = [{ id: 'p' }, { id: 'b', parent: 'p', at: 2 }, { id: 'a', parent: 'p', at: 1 }];
    expect(ids(nestFamilies(rows, opts).kids.p)).toEqual(['b', 'a']);
    expect(ids(nestFamilies(rows, { ...opts, cmp: (x: Row, y: Row) => (x.at ?? 0) - (y.at ?? 0) }).kids.p)).toEqual(['a', 'b']);
  });

  it('picks the most urgent member of each family as its rep, the root winning ties', () => {
    const f = nestFamilies<Row>([{ id: 'p' }, { id: 'a', parent: 'p', st: 'turn' }, { id: 'q' }, { id: 'b', parent: 'q' }], opts);
    expect(f.rep.p.id).toBe('a');
    expect(f.rep.q.id).toBe('q');
  });
});

describe('the family stays in one section', () => {
  const lib = new Function(`${GROUPING_JS}\n${CHATTREE_JS}; return { groupChats, nestFamilies, famFacade };`)() as {
    groupChats: (rows: Row[], mode: string, f: unknown) => { name: string; rows: Row[] }[];
    nestFamilies: typeof nestFamilies;
    famFacade: (f: unknown, fam: unknown, key: (c: Row) => string) => unknown;
  };
  const f = {
    saved: () => false, done: () => false, parked: () => '',
    working: (c: Row) => c.st === 'working', turn: (c: Row) => c.st === 'turn', live: (c: Row) => c.live !== false,
    tags: () => [], fresh: () => 0,
  };
  const sections = (rows: Row[]) => {
    const fam = lib.nestFamilies(rows, opts);
    return { fam, secs: lib.groupChats(fam.roots, 'status', lib.famFacade(f, fam, opts.key)).map((g) => [g.name, ids(g.rows)]) };
  };

  it('a child waiting on Will pulls its whole family into Your turn', () => {
    const { secs } = sections([{ id: 'p', st: 'idle' }, { id: 'k', parent: 'p', st: 'turn' }, { id: 'solo', st: 'working' }]);
    expect(secs).toEqual([['Working', ['solo']], ['Your turn', ['p']]]);
  });

  it('a working child puts an idle parent in Working', () => {
    expect(sections([{ id: 'p' }, { id: 'k', parent: 'p', st: 'working' }]).secs).toEqual([['Working', ['p']]]);
  });

  it('a family with nothing urgent is Recent, and only its root is a section row', () => {
    const { secs, fam } = sections([{ id: 'p' }, { id: 'k', parent: 'p' }, { id: 'g', parent: 'k' }]);
    expect(secs).toEqual([['Recent', ['p']]]);
    expect(fam.size.p).toBe(3);
  });
});

describe('the phone list nests the same way', () => {
  const chat = (id: string, over: Partial<MobileChat> = {}): MobileChat => ({
    agent: 'claude', session_id: id, title: id, project: 'p', state: 'done', jsonl_path: '', last_active_at: Date.now(), last_turn_at: Date.now(),
    live: { agent: 'claude', session_id: id, pane_id: '%1', tmux_session: 's', window_index: '1', pane_index: '0', cwd: '/', working: false } as MobileChat['live'],
    ...over,
  });
  it('lists a child right after its parent with depth, a count and the most urgent kid status', () => {
    const now = Date.now();
    const p = sessionsPayload(
      [chat('p', { last_active_at: now, last_turn_at: now }), chat('solo', { last_active_at: now - 1000, last_turn_at: now - 1000 }), chat('k', { parent: 'claude:p', state: 'waiting_on_user', last_active_at: now - 2000, last_turn_at: now - 2000 })],
      () => '', [], new Map(), [], now,
    );
    const rows = p.sections.flatMap((s) => s.sessions);
    expect(rows.map((r) => r.key)).toEqual(['claude:p', 'claude:k', 'claude:solo']);
    expect(rows[0]).toMatchObject({ depth: 0, kids: 1 });
    expect(rows[1]).toMatchObject({ depth: 1, parent: 'claude:p', kids: 0 });
    expect(rows[0].kid_status).toBe('turn');
  });
});

describe('dashboard wiring', () => {
  const html = String(renderDashboard([], Date.now(), {}, 'claude'));
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
  it('the page script parses with the family code in it', () => {
    expect(() => new vm.Script(script)).not.toThrow();
    for (const f of ['function nestFamilies', 'function famFacade', 'function srowTree', 'function famToggle', 'function parentChip']) expect(script).toContain(f);
  });
  it('the sidebar groups families through the facade and nests rows with srowTree', () => {
    expect(script).toContain('groupChats(rows,groupBy,famFacade(GF,fm,chatKey))');
    expect(script).toContain("lsSet('loom.famCollapsed'");
    expect(script.match(/\.map\(srowTree\)/g)?.length).toBeGreaterThanOrEqual(4);
  });
  it('a kanban card gets a chip that opens the parent without opening the card', () => {
    expect(script).toContain("el.onclick=function(e){e.stopPropagation();openInBoard(el.dataset.psid,el.dataset.pagent);}");
  });
});
