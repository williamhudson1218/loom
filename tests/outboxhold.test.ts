import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, it, expect, beforeEach } from 'vitest';
import { applySchema } from '../src/schema.ts';
import { applyEvent } from '../src/events.ts';
import { addDraft, cleanHoldReason, readOutbox, setHold, HOLD_REASON_MAX } from '../src/outbox.ts';
import { parseThen } from '../src/actions.ts';
import { evaluateChain, type ActionFacts } from '../src/actioneval.ts';
import type { ActionItem } from '../src/actions.ts';
import { OUTBOX_PURE_JS, OUTBOX_VIEW_JS } from '../src/outboxview.ts';

const SID = '11111111-2222-3333-4444-555555555555';
let file: string;
const o = () => ({ file, legacy: '' });
beforeEach(() => {
  file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'loom-hold-')), 'outbox.json');
});
const add = (id: string, x: Record<string, unknown> = {}, at = 1_000_000) =>
  addDraft({ id, session_id: SID, channel: 'C0TESTCHAN1', thread_ts: '1793839555.348489', messages: ['hi ' + id], at, ...x }, o());

describe('outbox hold (staged, not ready)', () => {
  it('records a hold on add, and ready clears it', () => {
    expect(add('d1', { hold: '  after PR #412\n ships ' }).ok).toBe(true);
    expect(readOutbox(o()).d1.hold).toMatchObject({ reason: 'after PR #412 ships' });
    expect(setHold('d1', null, o())).toEqual({ ok: true, detail: 'ready' });
    expect(readOutbox(o()).d1.hold).toBeUndefined();
    expect(setHold('d1', null, o())).toEqual({ ok: true, detail: 'already ready' });
  });

  it('holds a pending draft later, refuses an empty reason and a closed draft', () => {
    add('d1');
    expect(setHold('d1', '   ', o()).ok).toBe(false);
    expect(setHold('d1', 'after the deploy', o())).toEqual({ ok: true, detail: 'held' });
    expect(setHold('d1', 'after the deploy', o())).toEqual({ ok: true, detail: 'unchanged' });
    expect(setHold('nope', 'x', o()).detail).toBe('no such draft');
  });

  it('caps a long reason', () => {
    expect(cleanHoldReason('x'.repeat(500)).length).toBe(HOLD_REASON_MAX);
    expect(cleanHoldReason(42)).toBe('');
  });

  it('a newer draft that is not held does not supersede a held one to the same place; a newer held one does', () => {
    add('d1', { hold: 'after ship' }, 1_000_000);
    add('d2', {}, 2_000_000);
    let d = readOutbox(o());
    expect(d.d1.status).toBe('pending');
    expect(d.d2.status).toBe('pending');
    add('d3', { hold: 'after ship, v2' }, 3_000_000);
    d = readOutbox(o());
    expect(d.d1.status).toBe('superseded');
    expect(d.d2.status).toBe('superseded');
    expect(d.d3.status).toBe('pending');
  });
});

describe('outbox events: discard, hold, ready', () => {
  it('applies them to the draft', () => {
    const db = new Database(':memory:');
    applySchema(db);
    const opts = { outbox: o() };
    applyEvent(db, { v: 1, kind: 'outbox.add', at: 1_000, id: 'd1', session: SID, channel: '#ops', messages: ['a'], hold: 'after ship' } as never, opts);
    expect(readOutbox(o()).d1.hold?.reason).toBe('after ship');
    applyEvent(db, { v: 1, kind: 'outbox.ready', at: 2_000, id: 'd1', session: SID } as never, opts);
    expect(readOutbox(o()).d1.hold).toBeUndefined();
    applyEvent(db, { v: 1, kind: 'outbox.hold', at: 3_000, id: 'd1', session: SID, reason: 'after merge' } as never, opts);
    expect(readOutbox(o()).d1.hold?.reason).toBe('after merge');
    expect(applyEvent(db, { v: 1, kind: 'outbox.discard', at: 4_000, id: 'd1', session: SID } as never, opts).ok).toBe(true);
    expect(readOutbox(o()).d1.status).toBe('discarded');
    // Again, or a hold on a closed draft: done, not bad (the event file is not retried forever).
    expect(applyEvent(db, { v: 1, kind: 'outbox.discard', at: 5_000, id: 'd1', session: SID } as never, opts).ok).toBe(true);
    expect(applyEvent(db, { v: 1, kind: 'outbox.ready', at: 5_000, id: 'd1', session: SID } as never, opts).ok).toBe(true);
  });
});

describe('ready-draft action', () => {
  it('parses', () => {
    expect(parseThen('ready-draft:d0123456789ab')).toEqual({ type: 'ready_draft', params: { draft_id: 'd0123456789ab' } });
    expect(parseThen('ready-draft:nope')).toHaveProperty('error');
  });

  it('finishes with a ready effect when its trigger fires, and waits for Run when ask-first', () => {
    const base: ActionItem = {
      id: 'a000000000001', session_id: 's1', position: 1, title: 'T', trigger_type: 'now', trigger_params: {},
      action_type: 'ready_draft', action_params: { draft_id: 'd0123456789ab' }, ask_first: false, status: 'waiting', status_why: '',
      created_by: 'chat', created_at: 1, current_at: 1, fired_at: 0, done_at: 0, attempts: 0, held_rev: '', held_at: 0, approved_rev: '', removed_from: '',
    };
    const facts = { pr: () => null, draft: () => null, preSend: () => ({ decision: 'pending' }), redraftMark: () => undefined, sendInFlight: () => false, slackOff: () => '', replies: () => 'pending', answers: () => 'pending' } as unknown as ActionFacts;
    const d = evaluateChain([base], facts, 5_000);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ effect: 'ready', patch: { status: 'done' } });
    const asked = evaluateChain([{ ...base, ask_first: true }], facts, 5_000);
    expect(asked[0].effect).toBeUndefined();
    expect(asked[0].patch.status).toBe('due');
  });
});

describe('send all skips a held draft', () => {
  const lib = new Function(`${OUTBOX_PURE_JS}; return { draftSendable };`)() as { draftSendable: (d: unknown, t: string[]) => boolean };
  it('is not sendable in a batch while held', () => {
    const d = { id: 'a', session_id: 'S', status: 'pending', channel: 'C1', created_at: '2026-11-05T10:00:00', messages: ['hi'] };
    expect(lib.draftSendable(d, ['hi'])).toBe(true);
    expect(lib.draftSendable({ ...d, hold: { reason: 'after ship', at: '' } }, ['hi'])).toBe(false);
  });
});

describe('the card\'s Ready button', () => {
  it('posts with the page token (the route refuses a POST without it)', () => {
    expect(OUTBOX_VIEW_JS).toMatch(/fetch\('\/api\/outbox\/ready',\{method:'POST',headers:\{[^}]*'x-loom-term-token'/);
  });
});
