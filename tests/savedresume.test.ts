import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { openDb } from '../src/db.ts';
import { parseJsonlFile } from '../src/parser.ts';
import { upsertChat } from '../src/indexer.ts';
import { unsaveResumed } from '../src/savedresume.ts';

const key = (a: string, s: string) => `${a}:${s}`;
async function seeded() {
  const db = openDb(':memory:');
  const chat = await parseJsonlFile(path.join(__dirname, 'fixtures', 'sample-chat.jsonl'));
  upsertChat(db, chat, 1000, 5000);
  db.prepare(`UPDATE chats SET saved = 1, saved_at = 7 WHERE agent = ? AND session_id = ?`).run(chat.agent, chat.session_id);
  return { db, agent: chat.agent, sid: chat.session_id };
}
const row = (db: ReturnType<typeof openDb>, a: string, s: string) => db.prepare(`SELECT saved, saved_at FROM chats WHERE agent = ? AND session_id = ?`).get(a, s);

describe('unsaveResumed', () => {
  it('clears saved when a saved chat becomes live', async () => {
    const { db, agent, sid } = await seeded();
    expect(unsaveResumed(db, [{ agent, session_id: sid }], new Set(), key)).toEqual([{ agent, session_id: sid }]);
    expect(row(db, agent, sid)).toEqual({ saved: 0, saved_at: 0 });
  });
  it('leaves a saved chat that is not running', async () => {
    const { db, agent, sid } = await seeded();
    expect(unsaveResumed(db, [], new Set(), key)).toEqual([]);
    expect(row(db, agent, sid)).toEqual({ saved: 1, saved_at: 7 });
  });
  it('does not undo a save while its pane is still open (live in the last snapshot too)', async () => {
    const { db, agent, sid } = await seeded();
    expect(unsaveResumed(db, [{ agent, session_id: sid }], new Set([key(agent, sid)]), key)).toEqual([]);
    expect(row(db, agent, sid)).toEqual({ saved: 1, saved_at: 7 });
  });
});
