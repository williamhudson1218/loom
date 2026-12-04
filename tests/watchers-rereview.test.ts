import { beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { applySchema } from '../src/schema.ts';
import type { SlackMessage } from '../src/slack.ts';
import { getWatcher, insertWatcher, validateDraft, type WatcherDraft } from '../src/watchers/model.ts';
import { newEngineState, resumeChatAction, tickWatchers, type EngineDeps } from '../src/watchers/engine.ts';
import { askPrompt, parseYesNo, prRefsIn, testReReviewAsk, type AskInput } from '../src/watchers/sources/rereview.ts';
import { getTemplate } from '../src/watchers/templates.ts';

const NOW = 1_800_000_000_000;
const NOW_S = NOW / 1000;
const CH = 'C0TESTCHAN';
const REPO = 'acme/app';
const ME = 'USELF';
const pr = (n: number, frag = '') => `https://github.com/acme/app/pull/${n}${frag}`;
const ts = (offsetS: number) => (NOW_S + offsetS).toFixed(6);

let db: Database.Database;
beforeEach(() => {
  db = new Database(':memory:');
  applySchema(db);
});

const draft = (over: Partial<WatcherDraft> = {}): WatcherDraft => ({
  label: 'Re-review asks',
  enabled: true,
  run_mode: 'live',
  source: { kind: 'slack', params: { channel: CH, workspace: 'acme' } },
  trigger: { kind: 're-review-ask', params: { repos: [REPO], days: 14, names: ['Pat'] } },
  action: { kind: 'resume_chat', params: { template: '{{WHO}} asked about {{PR_URL}} {{URL}} {{TEXT}}' } },
  max_per_hour: 0,
  cooldown_min: 0,
  ...over,
});

function add(d: WatcherDraft = draft()): string {
  const v = validateDraft(d);
  if (!v.ok) throw new Error(v.detail);
  return insertWatcher(db, v.draft, NOW, 'w');
}

/** A review chat the PR belongs to: a chat row plus the event that started it. */
function reviewChat(sid: string, prNum: number): void {
  db.prepare(
    `INSERT INTO chats (agent, session_id, project_dir, jsonl_path, started_at, ended_at, last_active_at, message_count, jsonl_mtime, last_indexed_at, pr_url)
     VALUES ('claude', ?, '/p', '/p/x.jsonl', ?, ?, ?, 1, ?, ?, '')`,
  ).run(sid, NOW - 1000, NOW - 1000, NOW - 1000, NOW - 1000, NOW - 1000);
  db.prepare(`INSERT INTO watcher_events (watcher_id, event_key, detected_at, decision, result, session_id, vars_json, acted_at) VALUES ('other', ?, ?, 'fired', 'started', ?, ?, ?)`).run(
    `k${sid}`, NOW - 1000, sid, JSON.stringify({ PR_URLS: pr(prNum) }), NOW - 1000,
  );
}

interface Rig {
  history: SlackMessage[];
  threads: Record<string, SlackMessage[]>;
  open: Record<string, boolean | null>;
  /** The classifier: the default says yes. */
  verdict: (i: AskInput) => boolean | Error;
  asked: AskInput[];
  sent: { sid: string; prompt: string }[];
  notes: string[];
  replyCalls: string[];
  prCalls: string[];
  clock: number;
}

function rig(over: Partial<Rig> = {}): Rig {
  return { history: [], threads: {}, open: {}, verdict: () => true, asked: [], sent: [], notes: [], replyCalls: [], prCalls: [], clock: NOW, ...over };
}

function deps(r: Rig): EngineDeps {
  return {
    now: () => r.clock,
    history: async () => r.history,
    slackOn: () => true,
    slackSelf: () => ME,
    threadOwner: () => null,
    chats: () => [],
    prs: () => [],
    work: async () => [],
    world: () => ({ panes: [], focused: null }),
    launch: async () => {},
    acquireManaged: () => ({ ok: false, detail: 'no' }),
    launchSettings: () => ({}) as never,
    relay: () => ({ status: 'sent', detail: 'sent' }),
    notify: (t, b) => { r.notes.push(`${t}: ${b}`); return true; },
    tellOrch: () => true,
    dryRun: false,
    briefsDir: '/nonexistent',
    reReview: {
      replies: async (_c, t) => { r.replyCalls.push(t); return r.threads[t] ?? []; },
      selfNames: () => [],
      userName: (id) => ({ UANA: 'Ana', UBOT2: 'Bo' })[id] ?? id,
      classify: async (i) => {
        r.asked.push(i);
        const v = r.verdict(i);
        if (v instanceof Error) throw v;
        return v;
      },
      prOpen: async (repo, n) => {
        const k = `${repo}#${n}`;
        r.prCalls.push(k);
        return k in r.open ? r.open[k] : true;
      },
    },
    activity: {
      ghNotifications: async () => ({ items: [], pollAfterMs: 0 }),
      ghDetail: async () => { throw new Error('unused'); },
      slackReplies: async () => [],
      isLive: () => false,
      reopenChat: () => ({ ok: true, detail: '' }),
      resumeChat: async (_a, sid, prompt) => { r.sent.push({ sid, prompt }); return { ok: true, detail: 'sent', how: 'sent' }; },
    },
  };
}

const state = newEngineState();
/** Tick at `clock` (the watcher is always due: next_poll_at is moved back). */
async function tick(r: Rig, clock = r.clock): Promise<void> {
  r.clock = clock;
  db.prepare(`UPDATE watchers SET next_poll_at = 0 WHERE id = 'w'`).run();
  await tickWatchers(db, deps(r), state);
}
const events = () => db.prepare(`SELECT event_key, subject, decision, result, detail FROM watcher_events WHERE watcher_id = 'w' ORDER BY id`).all() as { event_key: string; subject: string; decision: string; result: string; detail: string }[];

const post = (t: string, text: string, over: Partial<SlackMessage> = {}): SlackMessage => ({ ts: t, user: 'UANA', text, ...over });
const parentPost = (t: string, n: number, latest?: string): SlackMessage => ({ ts: t, user: 'UANA', text: `<${pr(n)}|PR ${n}> ready for review`, reply_count: latest ? 1 : 0, ...(latest ? { latest_reply: latest, thread_ts: t } : {}) });

describe('prRefsIn', () => {
  it('reads links with any fragment, bare numbers against the first repo, and drops other repos', () => {
    expect(prRefsIn(`see <${pr(4970, '#discussion_r12')}|here> and #4759`, [REPO])).toEqual([{ repo: REPO, n: 4970 }, { repo: REPO, n: 4759 }]);
    expect(prRefsIn('<https://github.com/other/thing/pull/5|x> #7', [REPO])).toEqual([]);
    expect(prRefsIn('#4770 and #4774, plus #4770 again', [REPO]).map((p) => p.n)).toEqual([4770, 4774]);
  });
  it('ignores channel tokens, entities and single digits', () => {
    expect(prRefsIn('<#C123|general> &#39;ok&#39; step #3', [REPO])).toEqual([]);
  });
});

describe('classifier plumbing', () => {
  it('parses yes and no and refuses anything else', () => {
    expect(parseYesNo('Yes')).toBe(true);
    expect(parseYesNo('no.')).toBe(false);
    expect(() => parseYesNo('maybe')).toThrow();
    expect(askPrompt({ text: 'm', parent: '', name: 'Pat' })).toContain('top-level');
    // A first review request for a new PR belongs to the PR-post watcher, not this one.
    expect(askPrompt({ text: 'm', parent: '', name: 'Pat' })).toContain('first time the pull request is put up for review');
    // "needs your re-approval" is an ask, not a status report.
    expect(askPrompt({ text: 'm', parent: '', name: 'Pat' })).toContain('"needs your re-approval" counts as asking');
    expect(askPrompt({ text: 'm', parent: '', name: 'Pat', author: 'Sam' })).toContain('Written by: Sam');
  });
});

describe('re-review-ask validation and template', () => {
  it('validates the trigger params, needs a repo to enable, and allows resume_chat on slack for it only', () => {
    expect(validateDraft(draft()).ok).toBe(true);
    expect(validateDraft(draft({ trigger: { kind: 're-review-ask', params: { repos: [] } } }), { forEnable: true })).toMatchObject({ ok: false });
    expect(validateDraft(draft({ trigger: { kind: 're-review-ask', params: { repos: ['nope'] } } }))).toMatchObject({ ok: false });
    expect(validateDraft(draft({ trigger: { kind: 're-review-ask', params: { repos: [REPO], days: 0 } } }))).toMatchObject({ ok: false });
    expect(validateDraft(draft({ trigger: { kind: 'mentions-me', params: {} } }))).toMatchObject({ ok: false });
  });
  it('the template is generic and fills in a channel and repo', () => {
    const t = getTemplate('slack-re-review')!;
    expect(t.fill).toEqual(['source.params.channel', 'trigger.params.repos']);
    expect(validateDraft(t.draft).ok).toBe(true);
    expect(t.draft.action.params).toMatchObject({ template: expect.stringContaining('{{PR_URL}}') });
  });
});

describe('re-review-ask sweep', () => {
  beforeEach(() => {
    add();
    reviewChat('chat-12', 12);
  });

  it('the first poll baselines: old asks never fire and no model call is made', async () => {
    const r = rig({ history: [post(ts(-60), `<@${ME}> ${pr(12)} needs your re-approval`)] });
    await tick(r);
    expect(getWatcher(db, 'w')!.poll.baselined).toBe(true);
    expect(r.asked).toEqual([]);
    await tick(r, NOW + 60_000);
    expect(events()).toEqual([]);
  });

  async function baselined(r: Rig): Promise<void> {
    await tick(r);
  }

  it('a top-level ask fires and resumes the PR chat', async () => {
    const r = rig();
    await baselined(r);
    r.history = [post(ts(30), `<@${ME}> ${pr(12)} needs your re-approval, head moved`)];
    await tick(r, NOW + 60_000);
    expect(events()).toMatchObject([{ event_key: `rra:${CH}/${ts(30)}:${REPO}#12`, subject: 'claude:chat-12', decision: 'fired', result: 'sent' }]);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0].sid).toBe('chat-12');
    expect(r.sent[0].prompt).toContain('Ana asked about https://github.com/acme/app/pull/12');
    expect(r.sent[0].prompt).toContain(`https://acme.slack.com/archives/${CH}/p`);
  });

  it('a thread reply with a bare #NNNN resolves against the repo, and carries the thread', async () => {
    const r = rig();
    await baselined(r);
    r.history = [parentPost(ts(-3000), 99, ts(40))];
    r.threads[ts(-3000)] = [parentPost(ts(-3000), 99), post(ts(40), `<@${ME}> #12 needs your re-approval`)];
    await tick(r, NOW + 60_000);
    expect(r.replyCalls).toEqual([ts(-3000)]);
    expect(events().map((e) => e.event_key)).toEqual([`rra:${CH}/${ts(40)}:${REPO}#12`]);
    expect(r.sent[0].prompt).toContain(`thread_ts=${ts(-3000)}`);
  });

  it('a reply naming several PRs fires one event per PR, each to its own chat', async () => {
    reviewChat('chat-13', 13);
    const r = rig();
    await baselined(r);
    r.history = [post(ts(30), `<@${ME}> following up on #12 and #13, plus #14`)];
    await tick(r, NOW + 60_000);
    expect(events().map((e) => [e.subject, e.result])).toEqual([['claude:chat-12', 'sent'], ['claude:chat-13', 'sent'], [`pr:${REPO}#14`, 'notified']]);
    expect(r.prCalls.sort()).toEqual([`${REPO}#12`, `${REPO}#13`, `${REPO}#14`]);
  });

  it('a link with a #discussion fragment resolves, and a no-@ reply naming the user fires', async () => {
    const r = rig();
    await baselined(r);
    r.history = [post(ts(30), `Pat, done as you suggested. Ready for another look: <${pr(12, '#discussion_r999')}>`)];
    await tick(r, NOW + 60_000);
    expect(events()).toHaveLength(1);
    expect(r.sent[0].sid).toBe('chat-12');
  });

  it('a no-mention reply in a PR post thread is classified and fires when the model says yes', async () => {
    const r = rig();
    await baselined(r);
    r.history = [parentPost(ts(-3000), 12, ts(40))];
    r.threads[ts(-3000)] = [parentPost(ts(-3000), 12), post(ts(40), 'rebased, can you take another look?')];
    await tick(r, NOW + 60_000);
    expect(r.asked).toHaveLength(1);
    expect(r.asked[0].parent).toContain('ready for review');
    expect(events()).toHaveLength(1);
  });

  it('skips the user own message, bots, and subtypes without asking the model', async () => {
    const r = rig();
    await baselined(r);
    r.history = [
      post(ts(30), `<@${ME}> ${pr(12)} approved, good to merge`, { user: ME }),
      { ts: ts(31), bot_id: 'BBOT', text: `<@${ME}> ${pr(12)} please re-review` },
      post(ts(32), `<@${ME}> ${pr(12)} please re-review`, { subtype: 'channel_join' }),
    ];
    await tick(r, NOW + 60_000);
    expect(r.asked).toEqual([]);
    expect(events()).toEqual([]);
  });

  it('a classifier no, or an ask to someone else, does not fire; the message is not asked again', async () => {
    const r = rig({ verdict: () => false });
    await baselined(r);
    r.history = [post(ts(30), `<@UMICHAEL> ${pr(12)} needs your approval. Pat saw it`)];
    await tick(r, NOW + 60_000);
    await tick(r, NOW + 120_000);
    expect(r.asked).toHaveLength(1);
    expect(events()).toEqual([]);
  });

  it('a message that neither names the user nor sits in a PR thread is not sent to the model', async () => {
    const r = rig();
    await baselined(r);
    r.history = [post(ts(30), `${pr(12)} is ready for eyes`)];
    await tick(r, NOW + 60_000);
    expect(r.asked).toEqual([]);
    expect(events()).toEqual([]);
  });

  it('merged or closed PRs, and numbers that are not PRs, are dropped', async () => {
    const r = rig({ open: { [`${REPO}#12`]: false, [`${REPO}#13`]: null } });
    await baselined(r);
    r.history = [post(ts(30), `<@${ME}> #12 and #13 need another look`)];
    await tick(r, NOW + 60_000);
    expect(events()).toEqual([]);
  });

  it('each message is considered once across polls', async () => {
    const r = rig();
    await baselined(r);
    r.history = [post(ts(30), `<@${ME}> ${pr(12)} needs a fresh approval`)];
    await tick(r, NOW + 60_000);
    await tick(r, NOW + 120_000);
    await tick(r, NOW + 180_000);
    expect(events()).toHaveLength(1);
    expect(r.asked).toHaveLength(1);
    expect(r.sent).toHaveLength(1);
  });

  it('a classifier error leaves the message unseen and retries it on the next poll', async () => {
    const r = rig({ verdict: () => new Error('model down') });
    await baselined(r);
    r.history = [post(ts(30), `<@${ME}> ${pr(12)} needs a fresh approval`)];
    await tick(r, NOW + 60_000);
    expect(events()).toEqual([]);
    expect(getWatcher(db, 'w')!.poll.last_error).toContain('model down');
    r.verdict = () => true;
    await tick(r, NOW + 20 * 60_000);
    expect(events()).toHaveLength(1);
    expect(getWatcher(db, 'w')!.poll.last_error).toBe('');
  });

  it('only threads with activity since the watermark cost a replies call', async () => {
    const r = rig();
    await baselined(r);
    r.history = [parentPost(ts(-9000), 12, ts(-8000)), parentPost(ts(-5000), 12)];
    await tick(r, NOW + 60_000);
    expect(r.replyCalls).toEqual([]);
  });

  it('with no chat for the PR, the user is notified instead', async () => {
    const r = rig();
    await baselined(r);
    r.history = [post(ts(30), `<@${ME}> #77 needs your re-approval`)];
    await tick(r, NOW + 60_000);
    expect(events()).toMatchObject([{ subject: `pr:${REPO}#77`, result: 'notified' }]);
    expect(r.notes).toEqual([`Re-review asks: Ana asked you to re-review ${REPO}#77 - no review chat found`]);
    expect(r.sent).toEqual([]);
  });

  it('resumeChatAction notifies when the match has no chat', async () => {
    const w = getWatcher(db, 'w')!;
    const r = rig();
    const id = db.prepare(`INSERT INTO watcher_events (watcher_id, event_key, detected_at, decision) VALUES ('w', 'x', 1, 'fired')`).run().lastInsertRowid as number;
    const res = await resumeChatAction(db, w, id, { key: 'x', subject: 'pr:a/b#1', title: 't', permalink: '', vars: { WHO: 'Ana', PR: 'a/b#1' }, chat: null }, deps(r));
    expect(res).toBe('notified');
  });
});

describe('classifier model and instructions', () => {
  const withParams = (extra: Record<string, unknown>) => draft({ trigger: { kind: 're-review-ask', params: { repos: [REPO], days: 14, names: ['Pat'], ...extra } } });

  it('defaults to sonnet and no custom instructions', () => {
    const w = getWatcher(db, add())!;
    expect(w.trigger.params).toMatchObject({ model: 'sonnet', instructions: '' });
  });

  it('rejects an empty or non-string model', () => {
    expect(validateDraft(withParams({ model: '' }))).toMatchObject({ ok: false });
    expect(validateDraft(withParams({ model: 42 }))).toMatchObject({ ok: false });
    expect(validateDraft(withParams({ instructions: 7 }))).toMatchObject({ ok: false });
    expect(validateDraft(withParams({ model: 'haiku', instructions: 'x' })).ok).toBe(true);
  });

  it('instructions replace the question, keep the message block, and fill {{NAME}}', () => {
    const p = askPrompt({ text: 'please look again', parent: '', name: 'Pat', author: 'Sam', instructions: 'Is this for {{NAME}}? Be strict, {{NAME}}.' });
    expect(p).toContain('Is this for Pat? Be strict, Pat.');
    expect(p).not.toContain('ALREADY reviewed');
    expect(p).toContain('Written by: Sam');
    expect(p).toContain('please look again');
    expect(p.trimEnd().endsWith('Answer yes or no.')).toBe(true);
    expect(askPrompt({ text: 'm', parent: '', name: 'Pat', instructions: '   ' })).toContain('ALREADY reviewed');
  });

  it('the watcher model and instructions reach classify on the next poll, with no restart', async () => {
    add(withParams({ model: 'haiku', instructions: 'Custom for {{NAME}}' }));
    reviewChat('chat-12', 12);
    const r = rig();
    await tick(r);
    r.history = [post(ts(30), `<@${ME}> ${pr(12)} needs your re-approval`)];
    await tick(r, NOW + 60_000);
    expect(r.asked).toHaveLength(1);
    expect(r.asked[0]).toMatchObject({ model: 'haiku', instructions: 'Custom for {{NAME}}', name: 'Pat' });
    // An edit takes effect on the next poll.
    const w = getWatcher(db, 'w')!;
    db.prepare(`UPDATE watchers SET trigger_params = ? WHERE id = 'w'`).run(JSON.stringify({ ...w.trigger.params, model: 'opus' }));
    r.history = [post(ts(90), `<@${ME}> ${pr(12)} needs your re-approval again`)];
    await tick(r, NOW + 120_000);
    expect(r.asked[1].model).toBe('opus');
  });
});

describe('testReReviewAsk', () => {
  const link = (t: string, thread?: string) => `https://acme.slack.com/archives/${CH}/p${t.replace('.', '')}${thread ? `?thread_ts=${thread}&cid=${CH}` : ''}`;

  function io(r: Rig, threads: Record<string, SlackMessage[]>) {
    const d = deps(r).reReview!;
    return { ...d, slackSelf: () => ME, replies: async (_c: string, t: string) => threads[t] ?? [] };
  }

  it('traces a reply ask through to a chat match, and records nothing', async () => {
    const w = getWatcher(db, add())!;
    reviewChat('chat-12', 12);
    const parent = parentPost(ts(-100), 12, ts(-50));
    const reply = post(ts(-50), 'could you re-approve when you can?');
    const r = rig();
    const before = db.prepare(`SELECT COUNT(*) AS n FROM watcher_events`).get();
    const res = await testReReviewAsk(db, w, io(r, { [ts(-100)]: [parent, reply] }), link(ts(-50), ts(-100)));
    expect(res.ok).toBe(true);
    const names = res.steps.map((s) => s.step);
    expect(names).toEqual(['message', 'eligible', 'prs', 'prefilter', 'classifier', 'pr_open', 'chat', 'match']);
    expect(res.steps.find((s) => s.step === 'prs')).toMatchObject({ found: [`${REPO}#12`], from: 'thread parent' });
    expect(res.steps.find((s) => s.step === 'classifier')).toMatchObject({ model: 'sonnet', answer: 'yes' });
    expect(res.steps.find((s) => s.step === 'chat')).toMatchObject({ chat: 'claude:chat-12' });
    expect(res.matches).toMatchObject([{ pr: `${REPO}#12`, subject: 'claude:chat-12' }]);
    expect(res.matches[0].vars.WHO).toBe('Ana');
    // Nothing recorded.
    expect(db.prepare(`SELECT COUNT(*) AS n FROM watcher_seen`).get()).toEqual({ n: 0 });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM watcher_events`).get()).toEqual(before);
    expect(getWatcher(db, 'w')!.poll).toMatchObject({ baselined: false, watermark: '' });
  });

  it('stops at the prefilter and says why, with no model call', async () => {
    const w = getWatcher(db, add())!;
    const msg = post(ts(-50), `${pr(12)} is merged`);
    const r = rig();
    const res = await testReReviewAsk(db, w, io(r, { [ts(-50)]: [msg] }), link(ts(-50)));
    expect(res.ok).toBe(true);
    expect(res.matches).toEqual([]);
    expect(res.steps.at(-1)).toMatchObject({ step: 'prefilter', ok: false });
    expect(r.asked).toEqual([]);
  });

  it('refuses a link from another channel or a non-link', async () => {
    const w = getWatcher(db, add())!;
    const r = rig();
    expect(await testReReviewAsk(db, w, io(r, {}), 'hello')).toMatchObject({ ok: false });
    const other = `https://acme.slack.com/archives/C0OTHER/p${ts(-5).replace('.', '')}`;
    expect(await testReReviewAsk(db, w, io(r, {}), other)).toMatchObject({ ok: false, detail: expect.stringContaining('C0OTHER') });
  });
});
