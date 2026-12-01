import { describe, expect, it } from 'vitest';
import {
  buildSmartPrompt, gatherCandidates, keyTerms, matchBoard, mergeCandidates, parsePicks, runSearch, smartSearch,
  type BoardRow, type Candidate, type SearchDeps,
} from '../src/mobile/search.ts';

const row = (over: Partial<BoardRow> = {}): BoardRow => ({ session_id: 'b1', title: 'Fix ACH retry', overview: 'Retries failed ACH prenotes', first_message: 'ach is failing', project_dir: '/work/payments', last_active_at: 1_700_000_000, ...over });
const cand = (over: Partial<Candidate> = {}): Candidate => ({ session_id: 'a1', title: 't', overview: '', snippet: '', project: 'p', date: 1_700_000_000_000, board: false, score: 1, ...over });

function deps(over: Partial<SearchDeps> = {}): SearchDeps {
  return { boardRows: () => [], archive: async () => ({ ok: true, results: [] }), claude: async () => '{"results":[]}', claudeOpts: { model: 'haiku' }, ...over };
}
const hit = (id: string, title = 'x') => ({ session_id: id, project_dir: '/work/p', jsonl_path: '/x', started_at: 1, ended_at: 1_700_000_000, message_count: 3, title, snippet: 'snip', score: 2 });

describe('keyTerms', () => {
  it('drops stopwords, short words and repeats', () => {
    expect(keyTerms('the chat where we fixed the ACH retry bug, ach')).toEqual(['fixed', 'ach', 'retry', 'bug']);
  });
});

describe('matchBoard', () => {
  const rows = [row(), row({ session_id: 'b2', title: 'Tax form', overview: '', first_message: 'form 941', project_dir: '/work/forms', last_active_at: 1_700_000_100 })];
  it('plain needs every word; smart needs any, ranked by hits', () => {
    expect(matchBoard(rows, ['ach', 'retry'], true).map((c) => c.session_id)).toEqual(['b1']);
    expect(matchBoard(rows, ['ach', 'form'], true)).toEqual([]);
    expect(matchBoard(rows, ['ach', 'form', 'retry'], false).map((c) => c.session_id)).toEqual(['b1', 'b2']);
  });
  it('matches the project name and converts seconds to ms', () => {
    const m = matchBoard(rows, ['forms'], true);
    expect(m[0]).toMatchObject({ session_id: 'b2', project: 'forms', date: 1_700_000_100_000, board: true });
  });
});

describe('mergeCandidates', () => {
  it('dedupes by session id, keeps board data and fills a missing snippet, and caps', () => {
    const merged = mergeCandidates([[cand({ session_id: 's', board: true, snippet: '' })], [cand({ session_id: 's', snippet: 'from archive' }), cand({ session_id: 'o' })]], 2);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({ session_id: 's', board: true, snippet: 'from archive' });
  });
});

describe('parsePicks', () => {
  const cands = [cand({ session_id: 'one' }), cand({ session_id: 'two' }), cand({ session_id: 'three' })];
  it('maps labels or ids back, ignores unknowns and repeats, keeps order', () => {
    const p = parsePicks('```json\n{"results":[{"id":"c3","reason":"r3"},{"id":"zzz"},{"id":"one","reason":"r1"},{"id":"c3"}]}\n```', cands);
    expect(p.map((x) => [x.cand.session_id, x.reason])).toEqual([['three', 'r3'], ['one', 'r1']]);
  });
  it('accepts a bare array and caps at five', () => {
    const many = Array.from({ length: 8 }, (_, i) => cand({ session_id: 'x' + i }));
    expect(parsePicks(JSON.stringify(many.map((_, i) => ({ id: 'c' + (i + 1), reason: '' }))), many)).toHaveLength(5);
  });
  it('throws on a reply with no JSON', () => {
    expect(() => parsePicks('sorry, no idea', cands)).toThrow(/no JSON/);
  });
});

describe('buildSmartPrompt', () => {
  it('lists one line per candidate with date, project and title, and quotes the question', () => {
    const p = buildSmartPrompt('the "ach" one', [cand({ title: 'Fix ACH', project: 'pay', date: Date.UTC(2026, 0, 2), overview: 'Retries' })]);
    expect(p).toContain('c1 | 2026-01-02 | pay | Fix ACH | Retries');
    expect(p).toContain('"the \\"ach\\" one"');
  });
});

describe('gatherCandidates', () => {
  it('runs find-chat on the query and on key terms, and caps at 50', async () => {
    const asked: string[] = [];
    const d = deps({ archive: async (q) => { asked.push(q); return { ok: true, results: Array.from({ length: 30 }, (_, i) => hit(`${q}-${i}`)) }; } });
    const c = await gatherCandidates('ach retry prenote', d);
    expect(asked).toEqual(['ach retry prenote', 'ach', 'retry', 'prenote']);
    expect(c).toHaveLength(50);
  });
  it('adds recent board chats when little matches', async () => {
    const d = deps({ boardRows: () => [row({ session_id: 'recent' })] });
    expect((await gatherCandidates('something vague', d)).map((c) => c.session_id)).toContain('recent');
  });
});

describe('smartSearch and runSearch', () => {
  it('returns the model picks with reasons', async () => {
    const d = deps({ archive: async () => ({ ok: true, results: [hit('s1', 'A'), hit('s2', 'B')] }), claude: async () => '{"results":[{"id":"c2","reason":"because"}]}' });
    const r = await smartSearch('find b', d);
    expect(r.mode).toBe('smart');
    expect(r.results.map((x) => [x.session_id, x.reason, x.key])).toEqual([['s2', 'because', 'archive:s2']]);
  });
  it('degrades to plain with a note when the model throws or answers nonsense or picks nothing', async () => {
    const base = { archive: async () => ({ ok: true as const, results: [hit('s1')] }) };
    for (const claude of [async () => { throw new Error('boom'); }, async () => 'not json', async () => '{"results":[]}']) {
      const r = await smartSearch('thing', deps({ ...base, claude }));
      expect(r.mode).toBe('plain');
      expect(r.note).toBeTruthy();
      expect(r.results.map((x) => x.session_id)).toEqual(['s1']);
    }
  });
  it('never throws, even when every dependency does', async () => {
    const bad = deps({ boardRows: () => { throw new Error('db'); }, archive: async () => { throw new Error('fc'); }, claude: async () => { throw new Error('cl'); } });
    expect((await runSearch('anything', true, bad)).ok).toBe(true);
    expect((await runSearch('anything', false, bad)).ok).toBe(true);
    expect((await runSearch('', true, bad)).results).toEqual([]);
  });
});
