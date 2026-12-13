import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { openDb } from '../src/db.ts';
import { parseJsonlFile } from '../src/parser.ts';
import { parseCodexJsonlFile } from '../src/codexParser.ts';
import { upsertChat } from '../src/indexer.ts';
import { summarizeDirty, summaryDue, transcriptToText, RESUMMARY_IDLE_MS, RESUMMARY_MIN_NEW_MESSAGES, RESUMMARY_SETTLED_MS } from '../src/analyzer.ts';

const FIX = path.join(__dirname, 'fixtures', 'sample-chat.jsonl');
const CODEX_FIX = path.join(__dirname, 'fixtures', 'codex-chat.jsonl');
const validSummaryJson =
  `{"title":"Sample work","overview":"Did some sample things.","breakdown":["a","b","left off here"]}`;

async function seed(db: any) {
  const parsed = await parseJsonlFile(FIX);
  upsertChat(db, parsed, 1000, 5000);
}

function row(db: any, agent: 'claude' | 'codex', sessionId: string) {
  return db.prepare(
    `SELECT title, summary_dirty, summary_model FROM chats WHERE agent=? AND session_id=?`,
  ).get(agent, sessionId) as any;
}

describe('summarizeDirty', () => {
  it('normalizes Codex user and assistant prose for a summary', async () => {
    const text = await transcriptToText('codex', CODEX_FIX);
    expect(text).toBe('USER: fix the deployment\nASSISTANT: I will inspect the deployment configuration.');
    expect(text).not.toMatch(/failed deployment|deploy status|health check failed/);
  });

  it('writes a summary from the stubbed runner and clears dirty', async () => {
    const db = openDb(':memory:');
    await seed(db);
    const runner = async () =>
      `{"title":"Sample work","overview":"Did some sample things.","breakdown":["a","b","left off here"]}`;
    const res = await summarizeDirty(db, runner, { now: 9000 });
    expect(res.succeeded).toBe(1);
    const row = db.prepare(`SELECT title, overview, breakdown_json, summary_dirty, summary_model FROM chats WHERE session_id=?`).get('sess-abc') as any;
    expect(row.title).toBe('Sample work');
    expect(JSON.parse(row.breakdown_json).length).toBe(3);
    expect(row.summary_dirty).toBe(0);
    db.close();
  });

  it('updates summaries independently for identical agent-qualified IDs', async () => {
    const db = openDb(':memory:');
    await seed(db);
    const codex = await parseCodexJsonlFile(CODEX_FIX);
    upsertChat(db, codex, 1000, 5000);
    db.prepare(`UPDATE chats SET session_id='same-id'`).run();

    await summarizeDirty(db, async () => validSummaryJson, { now: 9000 });

    expect(row(db, 'claude', 'same-id').summary_dirty).toBe(0);
    expect(row(db, 'codex', 'same-id').summary_dirty).toBe(0);
    expect(row(db, 'claude', 'same-id').title).toBe('Sample work');
    expect(row(db, 'codex', 'same-id').title).toBe('fix the deployment');
    expect(row(db, 'codex', 'same-id').summary_model).toBe('heuristic');
    db.close();
  });

  it('leaves the row dirty and counts failure when the runner returns garbage', async () => {
    const db = openDb(':memory:');
    await seed(db);
    const runner = async () => `not json`;
    const res = await summarizeDirty(db, runner, { now: 9000 });
    expect(res.failed).toBe(1);
    const row = db.prepare(`SELECT summary_dirty FROM chats WHERE session_id=?`).get('sess-abc') as any;
    expect(row.summary_dirty).toBe(1);
    db.close();
  });

  it('uses a heuristic title (no runner call) for tiny chats', async () => {
    const db = openDb(':memory:');
    await seed(db);
    db.prepare(`UPDATE chats SET message_count=1, summary_dirty=1 WHERE session_id=?`).run('sess-abc');
    let called = 0;
    const runner = async () => { called++; return `{}`; };
    const res = await summarizeDirty(db, runner, { now: 9000 });
    expect(called).toBe(0);
    expect(res.heuristic).toBe(1);
    const row = db.prepare(`SELECT title, summary_dirty FROM chats WHERE session_id=?`).get('sess-abc') as any;
    expect(row.title.length).toBeGreaterThan(0);
    expect(row.summary_dirty).toBe(0);
    db.close();
  });
});

describe('summaryDue', () => {
  const base = { summary_at: 1, summary_msgs: 20, message_count: 40, jsonl_mtime: 0, summary_model: 'claude-code' };
  const now = 10 * RESUMMARY_IDLE_MS;
  it('always summarizes a chat that has no summary yet', () => {
    expect(summaryDue({ ...base, summary_at: 0, jsonl_mtime: now }, now)).toBe(true);
  });
  it('skips a chat that is still active', () => {
    expect(summaryDue({ ...base, jsonl_mtime: now - 1000 }, now)).toBe(false);
  });
  it('skips an idle chat that has not grown enough', () => {
    expect(summaryDue({ ...base, message_count: 20 + RESUMMARY_MIN_NEW_MESSAGES - 1, jsonl_mtime: now - RESUMMARY_IDLE_MS }, now)).toBe(false);
  });
  it('gives a chat that settled for good its last few turns, but not one that did not grow', () => {
    expect(summaryDue({ ...base, message_count: 23, jsonl_mtime: now - RESUMMARY_SETTLED_MS }, now)).toBe(true);
    expect(summaryDue({ ...base, message_count: 20, jsonl_mtime: now - RESUMMARY_SETTLED_MS }, now)).toBe(false);
  });
  it('re-summarizes an idle chat that grew', () => {
    expect(summaryDue({ ...base, message_count: 20 + RESUMMARY_MIN_NEW_MESSAGES }, now)).toBe(true);
  });
  it('replaces a heuristic placeholder once the chat is big enough for the model', () => {
    expect(summaryDue({ ...base, summary_model: 'heuristic', summary_msgs: 2, message_count: 4, jsonl_mtime: now }, now)).toBe(true);
  });
  it('summarizeDirty leaves a recently active, already summarized chat dirty', async () => {
    const db = openDb(':memory:');
    await seed(db);
    await summarizeDirty(db, async () => validSummaryJson, { now: 9000 });
    db.prepare(`UPDATE chats SET summary_dirty=1, message_count=message_count+50, jsonl_mtime=?`).run(9000 - 1);
    const res = await summarizeDirty(db, async () => validSummaryJson, { now: 9000 });
    expect(res.attempted).toBe(0);
    expect(row(db, 'claude', 'sess-abc').summary_dirty).toBe(1);
    db.close();
  });
});
