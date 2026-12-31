import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { applySchema } from '../src/schema.ts';
import { addStep, getStep, parseWhen, stepSummary } from '../src/actions.ts';
import { applyEvent } from '../src/events.ts';
import { _resetReplies, actionFacts, actionTick } from '../src/actionserver.ts';
import { postsQuery, postsSince } from '../src/outboxfresh.ts';
import { scheduledList } from '../src/routes/actions.ts';
import type { Snap } from '../src/orchserver.ts';

// slack-from: a person's posts anywhere. With until= the step is a watch: it repeats, beside the chain.

const MIN = 60_000;
const T0 = new Date(2026, 10, 17, 9, 0).getTime();
const WATCH = 'slack-from:U0123456789,name=Pat,until=2026-11-20T22:00';
const W = 'a0000000000a';

describe('parseWhen: slack-from', () => {
  it('reads the user, name and end time', () => {
    expect(parseWhen(WATCH, T0)).toEqual({
      type: 'slack_from',
      params: { user: 'U0123456789', name: 'Pat', until: new Date(2026, 10, 20, 22, 0).getTime(), until_label: '10:00pm Fri Nov 20' },
    });
  });
  it('refuses a name for a user, an unknown option and a past end time', () => {
    for (const s of ['slack-from:pat', 'slack-from:U0123456789,foo=1', 'slack-from:U0123456789,until=2026-11-01T07:00']) expect(parseWhen(s, T0)).toHaveProperty('error');
  });
});

describe('postsSince', () => {
  it('keeps only that person after the time, oldest first, with links', () => {
    const m = (ts: string, user = 'U1') => ({ ts, user, text: 't', permalink: 'https://x/' + ts });
    expect(postsSince([m('30.5'), m('20.5'), m('10.5'), m('40.5', 'U2')], 'U1', 10_500, { U1: 'Pat' }).map((i) => [i.author, i.at, i.url])).toEqual([
      ['Pat', 20_500, 'https://x/20.5'],
      ['Pat', 30_500, 'https://x/30.5'],
    ]);
  });
  it('searches from two days back', () => {
    expect(postsQuery('U1', Date.UTC(2026, 10, 17, 1))).toBe('from:<@U1> after:2026-11-15');
  });
});

describe('a watch', () => {
  let db: Database.Database;
  let posts: { at: number; url: string }[];
  let woken: string[];
  const snap: Snap = { views: [], live: {} };
  const tick = async (at: number) => {
    // Twice: the first tick starts the search, the second reads it.
    for (const n of [at, at + 1]) {
      await actionTick(snap, n, {
        withDb: (fn) => fn(db),
        facts: (s, t) =>
          actionFacts(s, t, {
            slackOff: () => '',
            posts: async (_u, since) => ({ ok: true, items: posts.filter((p) => p.at > since).map((p) => ({ id: String(p.at), kind: 'slack', author: 'Pat', at: p.at, snippet: '', url: p.url })) }),
          }),
        deliver: async (_sid, prompt) => (woken.push(prompt), { ok: true, detail: 'typed' }),
      });
      await new Promise((r) => setTimeout(r, 0));
    }
  };
  const add = (id: string, when: string, then: string) => addStep(db, { id, session_id: 's1', title: id, when, then, ask_first: false, created_by: 'chat', at: T0 });
  const done = (at: number) => applyEvent(db, { kind: 'action.done', id: W, session: 's1', at } as never, { now: () => at } as never);

  beforeEach(() => {
    _resetReplies();
    db = new Database(':memory:');
    applySchema(db);
    posts = [];
    woken = [];
  });

  it('wakes per message, re-arms on done, and catches one posted while the chat was working', async () => {
    add(W, WATCH, 'wake:"read it"');
    posts.push({ at: T0 - MIN, url: 'old' });
    await tick(T0);
    expect(woken).toHaveLength(0);
    posts.push({ at: T0 + MIN, url: 'one' });
    await tick(T0 + 2 * MIN);
    expect(woken).toHaveLength(1);
    expect(woken[0]).toContain('Pat posted: one');
    expect(woken[0]).toContain('until 10:00pm Fri Nov 20');
    posts.push({ at: T0 + 2 * MIN + 500, url: 'two' });
    await tick(T0 + 4 * MIN);
    expect(woken).toHaveLength(1); // still running
    done(T0 + 5 * MIN);
    expect(getStep(db, W)).toMatchObject({ status: 'waiting', fired_at: 0 });
    await tick(T0 + 6 * MIN);
    expect(woken).toHaveLength(2);
    expect(woken[1]).toContain('Pat posted: two');
    done(T0 + 7 * MIN);
    await tick(T0 + 9 * MIN);
    expect(woken).toHaveLength(2);
  });

  it('ends at its time', async () => {
    add(W, WATCH, 'wake:"read it"');
    await tick(T0);
    await tick(new Date(2026, 10, 20, 22, 0).getTime());
    expect(getStep(db, W)).toMatchObject({ status: 'done', status_why: 'the watch ended' });
  });

  it('runs beside the chain: neither blocks the other', async () => {
    add('a0000000000b', 'manual', 'none');
    add(W, WATCH, 'wake:"read it"');
    add('a0000000000c', 'now', 'none');
    await tick(T0);
    expect(scheduledList(db).steps.map((s) => [s.id, s.current])).toEqual([['a0000000000b', true], [W, true], ['a0000000000c', false]]);
    db.prepare(`UPDATE action_items SET status = 'done' WHERE id = 'a0000000000b'`).run();
    await tick(T0 + MIN);
    expect(getStep(db, 'a0000000000c')?.status).toBe('done');
    expect(getStep(db, W)?.status).toBe('waiting');
  });

  it('needs a wake, and says so', () => {
    add(W, WATCH, 'none');
    expect(getStep(db, W)).toMatchObject({ status: 'failed' });
    expect(getStep(db, W)?.status_why).toContain('needs --then wake');
  });

  it('without until= fires once', async () => {
    add(W, 'slack-from:U0123456789', 'wake:"read it"');
    await tick(T0);
    posts.push({ at: T0 + MIN, url: 'one' });
    await tick(T0 + 2 * MIN);
    done(T0 + 3 * MIN);
    expect(getStep(db, W)?.status).toBe('done');
    expect(stepSummary(getStep(db, W)!)).toBe('When U0123456789 posts in Slack → wake the chat');
  });
});
