import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.ts';
import { parseJsonlFile } from '../src/parser.ts';
import { upsertChat } from '../src/indexer.ts';
import { toChatViews } from '../src/dashboard.ts';
import { chatParentMap, parentEnv, parseParent, recordParent, recordParents, resetFiledParents } from '../src/chatparents.ts';
import { readPlacements } from '../src/placements.ts';

const c = (sid: string) => ({ agent: 'claude' as const, session_id: sid });

beforeEach(() => resetFiledParents());

describe('parent validation', () => {
  it('accepts agent:id with a safe id and nothing else', () => {
    expect(parseParent('claude:5e1f3c2a-0000-4000-8000-123456789abc')).toEqual({ agent: 'claude', session_id: '5e1f3c2a-0000-4000-8000-123456789abc' });
    expect(parseParent('codex:abc_1-2')).toEqual({ agent: 'codex', session_id: 'abc_1-2' });
    for (const bad of ['', 'claude', 'claude:', 'gpt:abc', 'claude:a b', 'claude:a;b', 'claude:$(x)', "claude:a'b", 'claude:a"b', 'claude:a`b', 'claude:a\nb', 'claude:-rf', 'claude:../x', 'claude:' + 'a'.repeat(65), 'CLAUDE:abc', ' claude:abc', 'claude:abc ', 5, null, undefined, {}]) {
      expect(parseParent(bad)).toBeNull();
      expect(parentEnv(bad)).toBe('');
    }
  });
});

describe('chat_parents', () => {
  it('first parent wins and is never overwritten', () => {
    const db = openDb(':memory:');
    expect(recordParent(db, c('kid'), c('p1'), 10)).toBe(true);
    expect(recordParent(db, c('kid'), c('p2'), 20)).toBe(false);
    expect(chatParentMap(db).get('claude:kid')).toBe('claude:p1');
    expect(db.prepare(`SELECT created_at FROM chat_parents`).get()).toEqual({ created_at: 10 });
  });

  it('ignores self-parenting and edges that would close a cycle', () => {
    const db = openDb(':memory:');
    expect(recordParent(db, c('a'), c('a'))).toBe(false);
    expect(recordParent(db, c('b'), c('a'))).toBe(true);
    expect(recordParent(db, c('c'), c('b'))).toBe(true);
    expect(recordParent(db, c('a'), c('c'))).toBe(false); // a -> c -> b -> a
    expect(recordParent(db, c('a'), c('b'))).toBe(false);
    expect([...chatParentMap(db).keys()].sort()).toEqual(['claude:b', 'claude:c']);
  });

  it('keys by agent, so the same id under another agent is another chat', () => {
    const db = openDb(':memory:');
    expect(recordParent(db, c('x'), c('p'))).toBe(true);
    expect(recordParent(db, { agent: 'codex', session_id: 'x' }, c('q'))).toBe(true);
    expect(chatParentMap(db).size).toBe(2);
  });
});

describe('placements to chat_parents to the chat view', () => {
  it('carries parent through placements.jsonl, files it once, and exposes it on the view', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-par-'));
    const file = path.join(dir, 'placements.jsonl');
    const base = { agent: 'claude', pane_id: '%1', tmux_session: 's', window_index: '1', pane_index: '0', cwd: '/', ts: 1 };
    fs.writeFileSync(file, [
      { ...base, session_id: 'kid', parent: 'claude:par' },
      { ...base, session_id: 'kid', parent: 'claude:other', ts: 2 }, // a later line (a re-fire) must not re-parent
      { ...base, session_id: 'evil', parent: 'claude:a;b' },
      { ...base, session_id: 'plain' },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');
    const map = readPlacements(file);
    expect(map.get('claude:plain')?.parent).toBeUndefined();

    const db = openDb(':memory:');
    const chat = await parseJsonlFile(path.join(__dirname, 'fixtures', 'sample-chat.jsonl'));
    upsertChat(db, chat, 1000, 5000);
    fs.appendFileSync(file, JSON.stringify({ ...base, session_id: chat.session_id, parent: 'claude:par' }) + '\n');
    expect(recordParents(db, readPlacements(file))).toBe(2); // kid (last line wins: other) + the real chat
    expect(chatParentMap(db).has('claude:evil')).toBe(false);
    expect(recordParents(db, readPlacements(file))).toBe(0);
    expect(toChatViews(db).find((v) => v.session_id === chat.session_id)?.parent).toBe('claude:par');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
