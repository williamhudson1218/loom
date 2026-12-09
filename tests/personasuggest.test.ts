import { beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { openDb } from '../src/db.ts';
import { addMemory, createPersona, deletePersona, listMemory, logDecision, recordPersonaChat, seededAvatar, getPersona, type ChatLite } from '../src/personas.ts';
import {
  SPLIT_DISMISS_MS, SUGGEST_AGENTS_BYTES, SUGGEST_CHATS_BYTES, SUGGEST_DAY_KEY, SUGGEST_MAX_TRIES, SUGGEST_RETRY_MS, SUGGEST_MAX_CHATS, SUGGEST_TIMEOUT_MS, WHY_MAX, acceptSuggestion, buildSuggestPrompt, dismissSuggestion, dismissedLines,
  insertSuggestion, openSuggestions, ordinaryChats, parseSuggestions, suggestRun, suggestTick, suggestionViews, agentFacts, getSuggestion,
  type NewPayload, type SplitPayload, type SuggestDeps,
} from '../src/personasuggest.ts';

let db: Database.Database;
let now: number;
let views: ChatLite[];
let calls: { prompt: string; model?: string }[];
let answer: string | (() => Promise<string>);

const DAY = 86_400_000;
beforeEach(() => {
  db = openDb(':memory:');
  now = new Date(2026, 11, 7, 10, 0, 0).getTime();
  views = [];
  calls = [];
  answer = '{"suggestions":[]}';
});

const deps = (over: Partial<SuggestDeps> = {}): SuggestDeps => ({
  runner: async (prompt, o) => (calls.push({ prompt, model: o?.model }), typeof answer === 'string' ? answer : answer()),
  now: () => now,
  chats: () => views,
  ...over,
});

const mk = (handle: string, name = handle[0].toUpperCase() + handle.slice(1), area = 'web') => {
  const r = createPersona(db, { name, handle, area, brief: `Own ${area}.`, project_dir: '/work/acme' }, 1000);
  if (!r.ok) throw new Error(r.error);
  return r.persona;
};
const chat = (sid: string, daysAgo: number, title = `Chat ${sid}`, overview = `About ${sid}`): ChatLite => ({
  agent: 'claude', session_id: sid, title, overview, last_active_at: now - daysAgo * DAY,
});
/** Six ordinary chats over four days. */
const themed = (): ChatLite[] => [chat('c1', 1), chat('c2', 1), chat('c3', 2), chat('c4', 3), chat('c5', 4), chat('c6', 4)];
const memory = (id: string, n: number) => {
  for (let i = 1; i <= n; i++) addMemory(db, id, `Lesson number ${i}`, 'chat', '', 1000 + i);
};
const newItem = (over: Record<string, unknown> = {}) => ({ kind: 'new', name: 'Lex', handle: 'lex', area: 'Contracts', brief: 'Read contracts.', why: 'Six chats on contracts.', chats: ['c1', 'c2', 'c3', 'c4', 'c5'], ...over });
const say = (...items: unknown[]) => JSON.stringify({ suggestions: items });
const day = () => (db.prepare(`SELECT value FROM settings WHERE key = ?`).get(SUGGEST_DAY_KEY) as { value: string } | undefined)?.value;

describe('what the model is shown', () => {
  it('lists only ordinary chats of the last 30 days, newest first, capped at 300', () => {
    const kit = mk('kit');
    recordPersonaChat(db, kit.id, 'claude', 'owned');
    const many = Array.from({ length: 400 }, (_, i) => chat('x' + i, 1 + (i % 25)));
    const got = ordinaryChats(db, [...many, chat('owned', 1), chat('old', 40), { ...chat('cx', 1), agent: 'codex' }, chat('empty', 1, '', '')], now);
    expect(got).toHaveLength(SUGGEST_MAX_CHATS);
    expect(got.some((c) => ['owned', 'old', 'cx', 'empty'].includes(c.session_id))).toBe(false);
    for (let i = 1; i < got.length; i++) expect(got[i - 1].last_active_at).toBeGreaterThanOrEqual(got[i].last_active_at);
  });
  it('keeps the chat section under its byte budget and trims each line', () => {
    const big = Array.from({ length: 300 }, (_, i) => chat('s' + i * 1e30, 1, 'T'.repeat(400), 'O'.repeat(2000)));
    const f = buildSuggestPrompt({ now, chats: big, agents: [], dismissed: [] });
    const section = /<ordinary_chats>[^\n]*\n([\s\S]*?)\n<\/ordinary_chats>/.exec(f.prompt)![1];
    expect(section.length).toBeLessThanOrEqual(SUGGEST_CHATS_BYTES);
    expect(f.sessionIds.size).toBeLessThan(300);
    expect(section.split('\n')[0]).toContain('T'.repeat(100));
    expect(section.split('\n')[0]).not.toContain('T'.repeat(101));
    expect(section).not.toContain('OOO');
  });
  it('shows each agent its facts: handle, area, brief, memory with ids, last chat titles, line count and too-big handoffs', () => {
    const kit = mk('kit', 'Kit', 'Releases');
    memory(kit.id, 3);
    recordPersonaChat(db, kit.id, 'claude', 'k1', { now: 1000 });
    logDecision(db, kit.id, 'm', { decision: 'handoff', rule: 'too_big', reason: 'r' }, now - DAY);
    logDecision(db, kit.id, 'm', { decision: 'handoff', rule: 'too_big', reason: 'r' }, now - 40 * DAY);
    logDecision(db, kit.id, 'm', { decision: 'new', rule: 'default', reason: 'r' }, now - DAY);
    const f = buildSuggestPrompt({ now, chats: [], agents: agentFacts(db, [chat('k1', 2, 'Fix the release train')], now), dismissed: ['new agent @lex: Contracts'] });
    expect(f.prompt).toContain('### Kit (@kit)');
    expect(f.prompt).toContain('area: Releases');
    expect(f.prompt).toContain('brief: Own Releases.');
    expect(f.prompt).toContain('memory: 3 of 150 lines; handoffs because a chat grew too big in the last 30 days: 1');
    expect(f.prompt).toContain('Fix the release train');
    const ids = listMemory(db, kit.id).map((m) => m.id);
    for (const id of ids) expect(f.prompt).toContain(`[${id}] Lesson number`);
    expect([...f.memoryIds.get(kit.id)!]).toEqual(expect.arrayContaining(ids));
    expect(f.prompt).toContain('- new agent @lex: Contracts');
    expect(f.prompt).toContain('at least 5 ordinary chats on at least 3 different days');
  });
  it('fits the memory lines of many agents into the agent budget and only knows the ids it showed', () => {
    const agents = ['aa', 'bb', 'cc'].map((h) => mk(h));
    for (const a of agents) memory(a.id, 150);
    const f = buildSuggestPrompt({ now, chats: [], agents: agentFacts(db, [], now), dismissed: [] });
    const section = /<agents>\n([\s\S]*?)\n<\/agents>/.exec(f.prompt)![1];
    expect(section.length).toBeLessThanOrEqual(SUGGEST_AGENTS_BYTES + 3 * 20);
    for (const a of agents) {
      const shown = f.memoryIds.get(a.id)!;
      expect(shown.size).toBeGreaterThan(0);
      expect(shown.size).toBeLessThanOrEqual(150);
      // The newest line is always shown first.
      expect(shown.has(listMemory(db, a.id).at(-1)!.id)).toBe(true);
    }
  });
});

describe('parsing the answer', () => {
  const setup = () => {
    const kit = mk('kit');
    memory(kit.id, 4);
    const other = mk('juno', 'Juno', 'billing');
    memory(other.id, 2);
    const f = buildSuggestPrompt({ now, chats: themed(), agents: agentFacts(db, [], now), dismissed: [] });
    return { kit, other, f, agents: [kit, other] };
  };
  const split = (kit: { id: string }, over: Record<string, unknown> = {}) => ({
    kind: 'split', agent: 'kit', keep: { area: 'Releases', brief: 'Only releases.' }, new: { name: 'Ci', handle: 'ci', area: 'CI health', brief: 'Keep CI green.' }, move: [listMemory(db, kit.id)[0].id], why: 'Two subjects.', ...over,
  });

  it('reads a good answer of both kinds, in prose or a code fence', () => {
    const { kit, f, agents } = setup();
    const out = 'Here you go:\n```json\n' + say(newItem(), split(kit)) + '\n```';
    const d = parseSuggestions(out, f, agents);
    expect(d.map((x) => x.key)).toEqual(['new:lex', `split:${kit.id}`]);
    expect(d[0].payload as NewPayload).toMatchObject({ name: 'Lex', handle: 'lex', area: 'Contracts', chats: ['c1', 'c2', 'c3', 'c4', 'c5'] });
    expect(d[1].payload as SplitPayload).toMatchObject({ agent_id: kit.id, keep: { area: 'Releases' }, new: { handle: 'ci' }, move: [listMemory(db, kit.id)[0].id] });
  });
  it('changes nothing for bad JSON, a wrong shape or no suggestions', () => {
    const { f, agents } = setup();
    for (const out of ['', 'no json here', '{"suggestions": "x"}', '{"suggestions": {"kind":"new"}}', '{"other": []}', '{"suggestions": [', '[1,2]', say()]) expect(parseSuggestions(out, f, agents)).toEqual([]);
  });
  it('drops a bad item and keeps the good ones next to it', () => {
    const { kit, f, agents } = setup();
    const d = parseSuggestions(say(null, 'x', 5, [], { kind: 'bogus' }, newItem({ handle: 'Bad Handle' }), newItem({ name: '' }), newItem({ area: '' }), newItem({ handle: 'new' }), newItem({ handle: 'k' }), newItem(), split(kit, { agent: 'nobody' })), f, agents);
    expect(d.map((x) => x.key)).toEqual(['new:lex']);
  });
  it('drops a handle an agent already has, and a repeat inside the answer', () => {
    const { kit, f, agents } = setup();
    expect(parseSuggestions(say(newItem({ handle: 'kit' }), newItem({ handle: '@Juno' })), f, agents)).toEqual([]);
    const d = parseSuggestions(say(newItem(), newItem({ name: 'Lex two' }), newItem({ handle: 'lexa' }), split(kit, { new: { name: 'Lex', handle: 'lex', area: 'x', brief: '' } })), f, agents);
    expect(d.map((x) => x.key)).toEqual(['new:lex', 'new:lexa']);
  });
  it('drops session ids that were not shown, and a new agent left with none', () => {
    const { f, agents } = setup();
    const d = parseSuggestions(say(newItem({ chats: ['c1', 'ghost', 'c1', 7, 'c2'] }), newItem({ handle: 'zed', chats: ['ghost'] }), newItem({ handle: 'yo', chats: 'c1' })), f, agents);
    expect(d).toHaveLength(1);
    expect((d[0].payload as NewPayload).chats).toEqual(['c1', 'c2']);
  });
  it('drops memory ids that are not that agent\'s, one by one, and keeps a split with none left', () => {
    const { kit, other, f, agents } = setup();
    const mine = listMemory(db, kit.id).map((m) => m.id);
    const theirs = listMemory(db, other.id)[0].id;
    const d = parseSuggestions(say(split(kit, { move: [mine[1], theirs, 99999, 'x', 1.5, mine[1], mine[2]] })), f, agents);
    expect((d[0].payload as SplitPayload).move).toEqual([mine[1], mine[2]]);
    expect((parseSuggestions(say(split(kit, { move: [theirs] })), f, agents)[0].payload as SplitPayload).move).toEqual([]);
  });
  it('needs the agent, the keep area and the new agent\'s name, handle and area', () => {
    const { kit, f, agents } = setup();
    const bad = [
      split(kit, { keep: { area: '' } }), split(kit, { keep: null }), split(kit, { new: null }),
      split(kit, { new: { name: '', handle: 'ci', area: 'x' } }), split(kit, { new: { name: 'Ci', handle: 'ci', area: '' } }), split(kit, { new: { name: 'Ci', handle: 'kit', area: 'x' } }),
    ];
    expect(parseSuggestions(say(...bad), f, agents)).toEqual([]);
  });
  it('caps text lengths and flattens white space', () => {
    const { f, agents } = setup();
    const d = parseSuggestions(say(newItem({ name: 'N'.repeat(200), area: 'A\n'.repeat(300), brief: 'B'.repeat(9000), why: 'W '.repeat(400) })), f, agents);
    const p = d[0].payload as NewPayload;
    expect(p.name).toHaveLength(60);
    expect(p.area.length).toBeLessThanOrEqual(200);
    expect(p.area).not.toContain('\n');
    expect(p.brief.length).toBeLessThanOrEqual(2000);
    expect(d[0].why.length).toBeLessThanOrEqual(WHY_MAX);
  });
});

describe('storage', () => {
  const payload: NewPayload = { name: 'Lex', handle: 'lex', area: 'Contracts', brief: '', chats: ['c1'] };
  it('does not insert a key that is open or dismissed, but does after it was accepted', () => {
    expect(insertSuggestion(db, 'new', 'new:lex', payload, 'why', 1)).toBe(true);
    expect(insertSuggestion(db, 'new', 'new:lex', payload, 'again', 2)).toBe(false);
    const id = openSuggestions(db)[0].id;
    expect(dismissSuggestion(db, id, 3)).toBe(true);
    expect(dismissSuggestion(db, id, 4)).toBe(false);
    expect(insertSuggestion(db, 'new', 'new:lex', payload, 'again', 5)).toBe(false);
    expect(openSuggestions(db)).toEqual([]);
    expect(dismissedLines(db, 5 + 400 * DAY)).toEqual(['new agent @lex: Contracts']);
    expect(insertSuggestion(db, 'new', 'new:lex', payload, 'again', 5 + 400 * DAY)).toBe(false);
    db.prepare(`UPDATE persona_suggestions SET status = 'accepted'`).run();
    expect(insertSuggestion(db, 'new', 'new:lex', payload, 'again', 6)).toBe(true);
  });
  it('a dismissed split blocks new splits of that agent for 30 days, then no longer', () => {
    const kit = mk('kit');
    const split: SplitPayload = { agent_id: kit.id, keep: { area: 'a', brief: '' }, new: { name: 'Ci', handle: 'ci', area: 'CI', brief: '' }, move: [] };
    insertSuggestion(db, 'split', `split:${kit.id}`, split, 'w', 1);
    dismissSuggestion(db, openSuggestions(db)[0].id, 1000);
    expect(insertSuggestion(db, 'split', `split:${kit.id}`, split, 'w', 1000 + SPLIT_DISMISS_MS)).toBe(false);
    expect(dismissedLines(db, 1000 + SPLIT_DISMISS_MS)).toHaveLength(1);
    expect(dismissedLines(db, 1001 + SPLIT_DISMISS_MS)).toEqual([]);
    expect(insertSuggestion(db, 'split', `split:${kit.id}`, split, 'w', 1001 + SPLIT_DISMISS_MS)).toBe(true);
    expect(SPLIT_DISMISS_MS).toBe(30 * DAY);
  });
  it('deleting an agent removes its open split suggestion and nothing else', () => {
    const kit = mk('kit');
    const juno = mk('juno');
    const sp = (id: string): SplitPayload => ({ agent_id: id, keep: { area: 'a', brief: '' }, new: { name: 'Ci', handle: 'ci' + id.slice(-3), area: 'x', brief: '' }, move: [] });
    insertSuggestion(db, 'split', `split:${kit.id}`, sp(kit.id), 'w', 1);
    insertSuggestion(db, 'split', `split:${juno.id}`, sp(juno.id), 'w', 1);
    insertSuggestion(db, 'new', 'new:lex', payload, 'w', 1);
    expect(suggestionViews(db)).toHaveLength(3);
    deletePersona(db, kit.id);
    expect(openSuggestions(db).map((s) => s.key)).toEqual([`split:${juno.id}`, 'new:lex']);
    expect(suggestionViews(db).find((s) => s.kind === 'split')).toMatchObject({ agent_name: 'Juno', agent_handle: 'juno' });
  });
});

describe('the daily look', () => {
  it('asks sonnet once, stores what holds up, and records the day', async () => {
    views = themed();
    answer = say(newItem());
    expect(await suggestRun(db, deps())).toEqual({ added: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe('sonnet');
    expect(openSuggestions(db).map((s) => s.key)).toEqual(['new:lex']);
    expect(day()).toBe('2026-12-07');
  });
  it('waits for 03:00 and for a new day', async () => {
    views = themed();
    answer = say(newItem());
    now = new Date(2026, 11, 7, 2, 59).getTime();
    expect(await suggestRun(db, deps())).toEqual({ added: 0, skipped: 'day' });
    expect(calls).toHaveLength(0);
    now = new Date(2026, 11, 7, 3, 0).getTime();
    await suggestTick(db, deps());
    expect(calls).toHaveLength(1);
    now = new Date(2026, 11, 7, 23, 0).getTime();
    expect(await suggestRun(db, deps())).toEqual({ added: 0, skipped: 'day' });
    now = new Date(2026, 11, 8, 3, 5).getTime();
    views = themed().map((c) => ({ ...c, last_active_at: now - DAY }));
    answer = say(newItem({ handle: 'lexb' }));
    await suggestTick(db, deps());
    expect(calls).toHaveLength(2);
  });
  it('force ignores the day gate and the hour but still makes one call', async () => {
    views = themed();
    answer = say(newItem());
    await suggestRun(db, deps());
    now = new Date(2026, 11, 7, 1, 0).getTime();
    answer = say(newItem({ handle: 'lexb' }));
    expect(await suggestRun(db, deps(), { force: true })).toEqual({ added: 1 });
    expect(calls).toHaveLength(2);
  });
  it('makes no call with three open suggestions', async () => {
    views = themed();
    for (const h of ['aa', 'bb', 'cc']) insertSuggestion(db, 'new', 'new:' + h, { name: h, handle: h, area: 'x', brief: '', chats: ['c1'] }, 'w', 1);
    expect(await suggestRun(db, deps(), { force: true })).toEqual({ added: 0, skipped: 'open' });
    expect(calls).toHaveLength(0);
    expect(day()).toBeUndefined();
  });
  it('makes no call with fewer than five ordinary chats and no agent with 20 memory lines', async () => {
    views = themed().slice(0, 4);
    const kit = mk('kit');
    memory(kit.id, 19);
    expect(await suggestRun(db, deps(), { force: true })).toEqual({ added: 0, skipped: 'little' });
    expect(calls).toHaveLength(0);
    addMemory(db, kit.id, 'one more', 'chat', '', 5000);
    answer = say();
    expect(await suggestRun(db, deps(), { force: true })).toEqual({ added: 0 });
    expect(calls).toHaveLength(1);
  });
  it('stores at most as many as there are free slots', async () => {
    views = themed();
    insertSuggestion(db, 'new', 'new:aa', { name: 'a', handle: 'aa', area: 'x', brief: '', chats: ['c1'] }, 'w', 1);
    answer = say(newItem({ handle: 'lexa' }), newItem({ handle: 'lexb' }), newItem({ handle: 'lexc' }));
    expect(await suggestRun(db, deps(), { force: true })).toEqual({ added: 2 });
    expect(openSuggestions(db)).toHaveLength(3);
  });
  it('does not store a dismissed or already open key again', async () => {
    views = themed();
    answer = say(newItem());
    await suggestRun(db, deps(), { force: true });
    await suggestRun(db, deps(), { force: true });
    expect(openSuggestions(db)).toHaveLength(1);
    dismissSuggestion(db, openSuggestions(db)[0].id, 1);
    expect(await suggestRun(db, deps(), { force: true })).toEqual({ added: 0 });
    expect(calls[2].prompt).toContain('- new agent @lex: Contracts');
  });
  it('tries a failed daily look again after an hour, three times a day at most, and stops once the model answers', async () => {
    views = themed();
    answer = async () => { throw new Error('no model'); };
    expect(await suggestRun(db, deps())).toEqual({ added: 0, skipped: 'failed' });
    expect(day()).toBeUndefined();
    now += SUGGEST_RETRY_MS - 1;
    expect(await suggestRun(db, deps())).toEqual({ added: 0, skipped: 'day' });
    expect(calls).toHaveLength(1);
    now += 1;
    expect(await suggestRun(db, deps())).toEqual({ added: 0, skipped: 'failed' });
    now += SUGGEST_RETRY_MS;
    expect(await suggestRun(db, deps())).toEqual({ added: 0, skipped: 'failed' });
    now += SUGGEST_RETRY_MS;
    expect(await suggestRun(db, deps())).toEqual({ added: 0, skipped: 'day' });
    expect(calls).toHaveLength(SUGGEST_MAX_TRIES);
    // The next day starts fresh, and an answer closes the day.
    now += DAY;
    answer = say(newItem());
    expect(await suggestRun(db, deps())).toEqual({ added: 1 });
    expect(await suggestRun(db, deps())).toEqual({ added: 0, skipped: 'day' });
    expect(calls).toHaveLength(SUGGEST_MAX_TRIES + 1);
  });
  it('survives a failing, hanging or garbled model, and records the day once it answers', async () => {
    views = themed();
    answer = async () => { throw new Error('no model'); };
    expect(await suggestRun(db, deps(), { force: true })).toEqual({ added: 0, skipped: 'failed' });
    answer = () => new Promise(() => {});
    expect(await suggestRun(db, deps({ timeoutMs: 20 }), { force: true })).toEqual({ added: 0, skipped: 'failed' });
    expect(day()).toBeUndefined();
    answer = 'garbage';
    expect(await suggestRun(db, deps(), { force: true })).toEqual({ added: 0 });
    expect(day()).toBe('2026-12-07');
    expect(SUGGEST_TIMEOUT_MS).toBe(110_000);
  });
  it('survives a board that cannot be read', async () => {
    expect(await suggestRun(db, deps({ chats: () => { throw new Error('x'); } }), { force: true })).toEqual({ added: 0, skipped: 'failed' });
  });
});

describe('accepting', () => {
  const face = seededAvatar('x');
  it('creates a new agent with the typed edits over the suggestion', () => {
    insertSuggestion(db, 'new', 'new:lex', { name: 'Lex', handle: 'lex', area: 'Contracts', brief: 'B', chats: ['c1'] }, 'w', 1);
    const id = openSuggestions(db)[0].id;
    const r = acceptSuggestion(db, id, { name: 'Lexi', handle: '@Lexi', area: 'Legal', brief: 'Mine.', project_dir: '/work/legal' }, face, 9);
    expect(r.ok && r.persona).toMatchObject({ name: 'Lexi', handle: 'lexi', area: 'Legal', brief: 'Mine.', project_dir: '/work/legal' });
    expect(getSuggestion(db, id)!.status).toBe('accepted');
    expect(openSuggestions(db)).toEqual([]);
  });
  it('a new agent adopts the chats it was based on, except unknown ones and those another agent owns', () => {
    const kit = mk('kit');
    const add = (sid: string, at: number) =>
      db.prepare(`INSERT INTO chats (agent, session_id, project_dir, jsonl_path, started_at, ended_at, last_active_at, message_count, jsonl_mtime, last_indexed_at) VALUES ('claude', ?, '/p', '/p/x.jsonl', 1, 1, ?, 9, 1, 1)`).run(sid, at);
    add('c1', 111);
    add('c2', 222);
    add('c3', 333);
    recordPersonaChat(db, kit.id, 'claude', 'c3', { now: 1000 });
    insertSuggestion(db, 'new', 'new:lex', { name: 'Lex', handle: 'lex', area: 'Contracts', brief: 'B', chats: ['c1', 'c2', 'c3', 'gone'] }, 'w', 1);
    const r = acceptSuggestion(db, openSuggestions(db)[0].id, {}, face, 9);
    expect(r.ok && r.adopted).toBe(2);
    const lex = r.ok ? r.persona.id : '';
    expect(db.prepare(`SELECT session_id, persona_id, origin, created_at, lessons_at FROM persona_chats ORDER BY session_id`).all()).toEqual([
      { session_id: 'c1', persona_id: lex, origin: 'adopted', created_at: 111, lessons_at: 0 },
      { session_id: 'c2', persona_id: lex, origin: 'adopted', created_at: 222, lessons_at: 0 },
      { session_id: 'c3', persona_id: kit.id, origin: 'new', created_at: 1000, lessons_at: 0 },
    ]);
  });
  it('uses the suggestion as it is when nothing was typed', () => {
    insertSuggestion(db, 'new', 'new:lex', { name: 'Lex', handle: 'lex', area: 'Contracts', brief: 'B', chats: ['c1'] }, 'w', 1);
    const r = acceptSuggestion(db, openSuggestions(db)[0].id, {}, face, 9);
    expect(r.ok && r.persona).toMatchObject({ name: 'Lex', handle: 'lex', area: 'Contracts', brief: 'B' });
  });
  it('changes nothing and leaves the suggestion open when the handle is taken, bad, or the folder is not absolute', () => {
    mk('lex');
    insertSuggestion(db, 'new', 'new:lex', { name: 'Lex', handle: 'lex', area: 'Contracts', brief: '', chats: ['c1'] }, 'w', 1);
    const id = openSuggestions(db)[0].id;
    expect(acceptSuggestion(db, id, {}, face, 9)).toEqual({ ok: false, error: '@lex is taken' });
    expect(acceptSuggestion(db, id, { handle: 'x y' }, face, 9).ok).toBe(false);
    expect(acceptSuggestion(db, id, { handle: 'lexa', project_dir: 'relative' }, face, 9).ok).toBe(false);
    expect(getSuggestion(db, id)!.status).toBe('open');
    expect(db.prepare(`SELECT COUNT(*) AS n FROM personas`).get()).toEqual({ n: 1 });
    expect(acceptSuggestion(db, 9999, {}, face, 9)).toEqual({ ok: false, error: 'no such suggestion' });
  });
  it('a split narrows the old agent, moves the listed memory lines and leaves the chats', () => {
    const kit = mk('kit', 'Kit', 'Releases and CI');
    memory(kit.id, 5);
    recordPersonaChat(db, kit.id, 'claude', 'k1', { now: 1000 });
    const ids = listMemory(db, kit.id).map((m) => m.id);
    insertSuggestion(db, 'split', `split:${kit.id}`, { agent_id: kit.id, keep: { area: 'Releases', brief: 'Only releases.' }, new: { name: 'Ci', handle: 'ci', area: 'CI health', brief: 'Keep CI green.' }, move: [ids[1], ids[3], 99999] }, 'w', 1);
    const r = acceptSuggestion(db, openSuggestions(db)[0].id, { area: 'CI and flaky tests' }, face, 9);
    expect(r.ok && r.moved).toBe(2);
    const ci = r.ok ? r.persona : null;
    expect(ci).toMatchObject({ handle: 'ci', area: 'CI and flaky tests', brief: 'Keep CI green.', project_dir: '/work/acme' });
    expect(getPersona(db, kit.id)).toMatchObject({ area: 'Releases', brief: 'Only releases.', handle: 'kit', name: 'Kit' });
    expect(listMemory(db, ci!.id).map((m) => m.id)).toEqual([ids[1], ids[3]]);
    expect(listMemory(db, kit.id).map((m) => m.id)).toEqual([ids[0], ids[2], ids[4]]);
    expect(db.prepare(`SELECT persona_id FROM persona_chats WHERE session_id = 'k1'`).get()).toEqual({ persona_id: kit.id });
    expect(openSuggestions(db)).toEqual([]);
  });
  it('a failed split rolls everything back', () => {
    const kit = mk('kit');
    memory(kit.id, 2);
    mk('ci');
    insertSuggestion(db, 'split', `split:${kit.id}`, { agent_id: kit.id, keep: { area: 'Releases', brief: 'x' }, new: { name: 'Ci', handle: 'ci', area: 'CI', brief: '' }, move: [listMemory(db, kit.id)[0].id] }, 'w', 1);
    expect(acceptSuggestion(db, openSuggestions(db)[0].id, {}, face, 9)).toEqual({ ok: false, error: '@ci is taken' });
    expect(getPersona(db, kit.id)!.area).toBe('web');
    expect(listMemory(db, kit.id)).toHaveLength(2);
    expect(openSuggestions(db)).toHaveLength(1);
  });
});
