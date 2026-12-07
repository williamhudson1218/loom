import path from 'node:path';
import type Database from 'better-sqlite3';
import { CLAUDE_PROJECTS_DIR } from '../paths.ts';
import { sessionIdHits, type ArchiveHit, type ArchiveResult } from '../findchat.ts';
import type { ClaudeRunner, RunnerOpts } from '../analyzer.ts';

// The phone's chat search (/m/api/search). Plain mode: board chats whose words match, plus
// find-chat's archive hits. Smart mode: gather ~50 candidates the same way, then ask Haiku
// which ones the user is describing. It never throws: any failure degrades to plain results
// with a note.

export interface BoardRow {
  session_id: string;
  title: string;
  overview: string;
  first_message: string;
  project_dir: string;
  last_active_at: number;
}

export interface Candidate {
  session_id: string;
  title: string;
  overview: string;
  snippet: string;
  project: string;
  date: number; // ms
  board: boolean;
  score: number;
}

export interface SearchHit {
  /** Opens the chat on the phone: `archive:<session id>` for /m/api/session. */
  key: string;
  session_id: string;
  title: string;
  project: string;
  date: number;
  snippet: string;
  reason: string;
  board: boolean;
}

export interface SearchReply {
  ok: true;
  mode: 'plain' | 'smart';
  results: SearchHit[];
  note?: string;
}

export interface SearchDeps {
  boardRows(): BoardRow[];
  archive(q: string): Promise<ArchiveResult>;
  claude: ClaudeRunner;
  claudeOpts: RunnerOpts;
}

export const ARCHIVE_KEY = 'archive:';
export const SMART_CANDIDATES = 50;
export const SMART_PICKS = 5;
export const PLAIN_LIMIT = 30;

const STOP = new Set(('the and for with that this from have has had was were are not but you your about into what when where which who how why did does its it\'s '
  + 'chat chats conversation session thing stuff find found looking remember where was one some any can could would should talk talked discuss discussed '
  + 'where there then than them they their just like also over out our all')
  .split(/\s+/));

/** ms from either unit the index uses (seconds or ms). */
export const toMs = (v: number): number => (!v ? 0 : v < 1e12 ? v * 1000 : v);

/** Lower-case words of a query, no stopwords, no repeats. */
export function keyTerms(q: string, max = 6): string[] {
  const seen = new Set<string>();
  for (const w of q.toLowerCase().split(/[^a-z0-9_.\-/]+/)) {
    const t = w.replace(/^[.\-/]+|[.\-/]+$/g, '');
    if (t.length < 3 || STOP.has(t) || seen.has(t)) continue;
    seen.add(t);
    if (seen.size >= max) break;
  }
  return [...seen];
}

const words = (q: string): string[] => [...new Set(q.toLowerCase().split(/\s+/).filter((w) => w.length >= 2))];
const base = (p: string): string => (p ? path.basename(p) : '');
const oneLine = (s: string, n: number): string => {
  const t = (s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

function boardCandidate(r: BoardRow, score: number): Candidate {
  return {
    session_id: r.session_id,
    title: r.title || oneLine(r.first_message, 80) || r.session_id,
    overview: r.overview || '',
    snippet: oneLine(r.overview || r.first_message, 160),
    project: base(r.project_dir),
    date: toMs(r.last_active_at),
    board: true,
    score,
  };
}

/** Board chats matching the query. all=true: every word must hit (plain); false: any word, ranked by how many (smart). */
export function matchBoard(rows: BoardRow[], terms: string[], all: boolean): Candidate[] {
  if (!terms.length) return [];
  const out: Candidate[] = [];
  for (const r of rows) {
    const hay = `${r.title}\n${r.overview}\n${r.first_message}\n${base(r.project_dir)}`.toLowerCase();
    const n = terms.filter((t) => hay.includes(t)).length;
    if (all ? n === terms.length : n > 0) out.push(boardCandidate(r, n / terms.length));
  }
  return out.sort((a, b) => b.score - a.score || b.date - a.date);
}

export function archiveCandidate(h: ArchiveHit): Candidate {
  return {
    session_id: h.session_id,
    title: oneLine(h.title, 120) || h.session_id,
    overview: '',
    snippet: oneLine(h.snippet, 200),
    project: base(h.project_dir),
    date: toMs(h.ended_at || h.started_at),
    board: false,
    score: h.score || 0,
  };
}

/** Merge by session id, board data first; an archive snippet fills a board chat that has none. */
export function mergeCandidates(lists: Candidate[][], cap: number): Candidate[] {
  const by = new Map<string, Candidate>();
  for (const list of lists) {
    for (const c of list) {
      const have = by.get(c.session_id);
      if (!have) by.set(c.session_id, { ...c });
      else {
        if (!have.snippet && c.snippet) have.snippet = c.snippet;
        if (!have.project && c.project) have.project = c.project;
        if (!have.date && c.date) have.date = c.date;
        have.board = have.board || c.board;
      }
    }
  }
  return [...by.values()].slice(0, cap);
}

const hitOf = (c: Candidate, reason = ''): SearchHit => ({
  key: ARCHIVE_KEY + c.session_id,
  session_id: c.session_id,
  title: c.title,
  project: c.project,
  date: c.date,
  snippet: c.overview ? oneLine(c.overview, 200) : c.snippet,
  reason,
  board: c.board,
});

async function archiveSafe(deps: SearchDeps, q: string): Promise<{ hits: Candidate[]; error: string }> {
  try {
    const r = await deps.archive(q);
    return r.ok ? { hits: r.results.map(archiveCandidate), error: '' } : { hits: [], error: r.detail };
  } catch (e) {
    return { hits: [], error: (e as Error).message };
  }
}

export async function plainSearch(q: string, deps: SearchDeps): Promise<{ results: SearchHit[]; note?: string }> {
  const query = q.trim();
  if (!query) return { results: [] };
  const board = matchBoard(safeRows(deps), words(query), true);
  const a = await archiveSafe(deps, query);
  const results = mergeCandidates([board, a.hits], PLAIN_LIMIT).map((c) => hitOf(c));
  return { results, ...(a.error && !results.length ? { note: `Archive search unavailable: ${a.error}` } : {}) };
}

function safeRows(deps: SearchDeps): BoardRow[] {
  try {
    return deps.boardRows();
  } catch {
    return [];
  }
}

export async function gatherCandidates(q: string, deps: SearchDeps): Promise<Candidate[]> {
  const terms = keyTerms(q);
  const rows = safeRows(deps);
  const board = matchBoard(rows, terms.length ? terms : words(q), false).slice(0, 25);
  const queries = [q.trim(), ...terms.slice(0, 4)];
  const found = await Promise.all(queries.map((x) => archiveSafe(deps, x)));
  const merged = mergeCandidates([board, ...found.map((f) => f.hits)], SMART_CANDIDATES);
  if (merged.length < 10) {
    // A vague question: let the model see what is recent on the board.
    const recent = [...rows].sort((a, b) => toMs(b.last_active_at) - toMs(a.last_active_at)).slice(0, 15).map((r) => boardCandidate(r, 0));
    return mergeCandidates([merged, recent], SMART_CANDIDATES);
  }
  return merged;
}

const dateOf = (ms: number): string => (ms ? new Date(ms).toISOString().slice(0, 10) : 'unknown');

export function buildSmartPrompt(q: string, cands: Candidate[]): string {
  const lines = cands.map((c, i) => {
    const text = oneLine(c.overview || c.snippet, 220);
    return `c${i + 1} | ${dateOf(c.date)} | ${c.project || '-'} | ${oneLine(c.title, 90)}${text ? ' | ' + text : ''}`;
  });
  return [
    'You help find one past coding chat from a list. The user describes the chat in plain words.',
    `User's description: ${JSON.stringify(q.trim())}`,
    '',
    'Candidates, one per line: id | date | project | title | overview or snippet',
    ...lines,
    '',
    `Pick up to ${SMART_PICKS} candidates that best match the description, best first. Only use ids from the list.`,
    'Respond with ONLY a JSON object, no prose, no markdown fences:',
    '{"results":[{"id":"c3","reason":"one short line on why it matches"}]}',
    'If nothing matches, return {"results":[]}.',
  ].join('\n');
}

/** The picks out of the model's reply, as candidate indexes with reasons. Throws on a reply with no JSON. */
export function parsePicks(raw: string, cands: Candidate[]): { cand: Candidate; reason: string }[] {
  const s = raw.indexOf('{');
  const e = raw.lastIndexOf('}');
  const a = raw.indexOf('[');
  const z = raw.lastIndexOf(']');
  let val: unknown;
  try {
    if (s >= 0 && e > s && (a < 0 || s < a)) val = JSON.parse(raw.slice(s, e + 1));
    else if (a >= 0 && z > a) val = JSON.parse(raw.slice(a, z + 1));
    else throw new Error('no JSON in response');
  } catch (err) {
    throw new Error(`unreadable response: ${(err as Error).message}`);
  }
  const list = Array.isArray(val) ? val : (val as { results?: unknown })?.results;
  if (!Array.isArray(list)) throw new Error('response has no results list');
  const out: { cand: Candidate; reason: string }[] = [];
  const seen = new Set<string>();
  for (const it of list) {
    const id = String((it as { id?: unknown })?.id ?? '').trim();
    const m = /^c(\d+)$/i.exec(id);
    const cand = m ? cands[Number(m[1]) - 1] : cands.find((c) => c.session_id === id);
    if (!cand || seen.has(cand.session_id)) continue;
    seen.add(cand.session_id);
    out.push({ cand, reason: oneLine(String((it as { reason?: unknown }).reason ?? ''), 160) });
    if (out.length >= SMART_PICKS) break;
  }
  return out;
}

export async function smartSearch(q: string, deps: SearchDeps): Promise<SearchReply> {
  const query = q.trim();
  if (!query) return { ok: true, mode: 'smart', results: [] };
  const cands = await gatherCandidates(query, deps);
  const degrade = async (note: string): Promise<SearchReply> => {
    const p = await plainSearch(query, deps);
    return { ok: true, mode: 'plain', results: p.results, note };
  };
  if (!cands.length) return degrade('Nothing to rank for that description. Showing keyword results.');
  try {
    const raw = await deps.claude(buildSmartPrompt(query, cands), deps.claudeOpts);
    const picks = parsePicks(raw, cands);
    if (!picks.length) return degrade('No confident match. Showing keyword results.');
    return { ok: true, mode: 'smart', results: picks.map((p) => hitOf(p.cand, p.reason)) };
  } catch (e) {
    return degrade(`Smart search failed (${oneLine((e as Error).message, 80)}). Showing keyword results.`);
  }
}

export async function runSearch(q: string, smart: boolean, deps: SearchDeps): Promise<SearchReply> {
  try {
    if (smart) return await smartSearch(q, deps);
    const p = await plainSearch(q, deps);
    return { ok: true, mode: 'plain', ...p };
  } catch (e) {
    return { ok: true, mode: 'plain', results: [], note: `Search failed: ${oneLine((e as Error).message, 80)}` };
  }
}

/** Claude chats in Loom's db, for matching and for enriching archive hits. */
export function boardRowsFrom(db: Database.Database): BoardRow[] {
  return db
    .prepare(`SELECT session_id, title, overview, first_message, project_dir, last_active_at FROM chats WHERE agent = 'claude' ORDER BY last_active_at DESC LIMIT 3000`)
    .all() as BoardRow[];
}

export const modelOpts = (claudeBin: string): RunnerOpts => ({ model: 'haiku', ...(claudeBin ? { claudeBin } : {}) });

/* ------------------------------------------------------------------ opening an archived chat */

const SESSION_ID = /^[0-9a-zA-Z_-]{8,80}$/;

export interface ArchivedChat {
  jsonl_path: string;
  title: string;
  project: string;
  /** The folder the chat ran in: where a resume reopens it. */
  project_dir: string;
  last_active_at: number;
}

/** The transcript for an archived chat id: found by file name under the projects folder (never a caller-supplied path). */
export function resolveArchived(sid: string, rows: BoardRow[] = [], root: string = CLAUDE_PROJECTS_DIR): ArchivedChat | null {
  if (!SESSION_ID.test(sid)) return null;
  const hit = sessionIdHits(sid, [], root).find((h) => h.session_id === sid);
  if (!hit) return null;
  const row = rows.find((r) => r.session_id === sid);
  return {
    jsonl_path: hit.jsonl_path,
    title: (row?.title || hit.title || sid).trim(),
    project: base(row?.project_dir || hit.project_dir),
    project_dir: row?.project_dir || hit.project_dir,
    last_active_at: toMs(row?.last_active_at || hit.ended_at),
  };
}
