import type Database from 'better-sqlite3';
import { insertWatcher, validateDraft, type ActionKind, type Params, type RunMode, type SourceKind, type WatcherDraft } from './model.ts';

// The 11 starting points (§9.2). Generic on purpose: no person, repo, channel
// or house skill is named. A skill comes from the review_skill / voice_skill
// settings through {{REVIEW_SKILL}} / {{VOICE_SKILL}} at render time. Every
// template is created Disabled and in Shadow, so nothing acts until the user
// has filled it in, watched what it would do, and switched it to Live.

export type TemplateNeed = 'slack_direct' | 'gh' | 'orchestrator' | null;

export interface WatcherTemplate {
  id: string;
  label: string;
  description: string;
  group: 'Slack' | 'Chats' | 'Pull requests' | 'Follow-ups';
  /** What must be set up for it to work (the editor shows it, the wizard filters by it). */
  needs: TemplateNeed;
  /** Fields the user must fill before it can be enabled. */
  fill: string[];
  draft: WatcherDraft;
}

const READ_ONLY_RULES = `## Read-only until the user says otherwise
- Slack: no reactions, replies, DMs or posts.
- GitHub: no reviews, comments, approvals, merges, pushes or reactions. Read with \`gh pr view\`, \`gh pr diff\`, \`gh pr checks\` and \`gh api\` GETs.
- Never switch branches or check out the PR in this working tree; other sessions may share it.
- No edits to the repo and no writes to any database.`;

export const PR_REVIEW_BRIEF = `A pull request was posted in Slack: {{TITLE}}
Message: {{PERMALINK}}

Prepare a review of the pull request(s) linked in that message. Read the message (and any thread under it) for the link and what the poster asked. Load the {{REVIEW_SKILL}} skill and run its analysis, but publish nothing: skip every step of it that posts, reacts, resolves or approves.

${READ_ONLY_RULES}

## When you have it
End your turn with, for each PR:
1. **What it does**: 2-3 lines, with author, size and base branch.
2. **Risk**: low / medium / high, and why.
3. **Look at**: the files or hunks worth a human's eyes, as \`path:line\`.
4. **Findings**: blocking concerns only, each as the draft comment you would post. "None" if there are none.
5. **Recommendation**: approve / request changes / comment, in one line.

Then ask once what to do, and wait in this pane.
`;

export const SLACK_ASK_BRIEF = `A Slack message needs a look: {{TITLE}}
Message: {{PERMALINK}}
From: {{AUTHOR}}

{{TEXT}}

Read the message and its thread, then work out what is being asked and what the answer or fix is. Investigate read-only: code, docs, logs.

## Slack is off-limits until the user approves
- No reactions, replies, DMs or posts. Draft any reply here instead{{VOICE_HINT}}.

## When you have it
End your turn with: the answer (2-5 lines with the evidence), the reply you would post (not sent), and at most one question. Then wait in this pane.
`;

export const PR_CHANGES_BRIEF = `The review on {{PR}} requested changes: {{PR_TITLE}}
{{URL}}

Read the review comments, then address each one that is right and draft a reply for each that is not. Follow the repo's own rules for commits and pushes. Do not merge.

End your turn with what you changed, what you replied, and anything that needs a human decision.
`;

export const RE_REVIEW_PROMPT = `{{WHO}} re-requested your review on {{PR_URL}} (your last review: {{LAST_REVIEW_STATE}} at {{LAST_REVIEW_SHA}}).

Re-review it: read what changed since that commit (\`gh api repos/<owner>/<repo>/compare/{{LAST_REVIEW_SHA}}...<head>\` or the PR's new commits), check that each of your earlier findings was addressed, and run the same review pass on the new code. Then brief the user again in the same format and queue the outbox draft as before. Same read-only rules as your original brief.
`;

export const SLACK_RE_REVIEW_PROMPT = `{{WHO}} asked you to re-review {{PR_URL}} in Slack: {{URL}}
> {{TEXT}}

Re-review it: find your last review on the PR, read what changed since the commit it was on, check each earlier finding was addressed, and run the same review pass on the new code. If they only need a fresh approval because the head moved, say what moved and whether it changes anything. Then brief the user again in the same format and queue the outbox draft as before. Same read-only rules as your original brief.
`;

const T = (
  id: string,
  group: WatcherTemplate['group'],
  label: string,
  description: string,
  needs: TemplateNeed,
  fill: string[],
  source: [SourceKind, Params],
  trigger: [string, Params],
  action: [ActionKind, Params],
  safety: { max_per_hour?: number; cooldown_min?: number } = {},
): WatcherTemplate => ({
  id,
  group,
  label,
  description,
  needs,
  fill,
  draft: {
    label,
    enabled: false,
    run_mode: 'shadow',
    source: { kind: source[0], params: source[1] },
    trigger: { kind: trigger[0], params: trigger[1] },
    action: { kind: action[0], params: action[1] },
    template_id: id,
    ...safety,
  },
});

export const TEMPLATES: WatcherTemplate[] = [
  // Slack (needs the Direct connection)
  T('slack-pr-posts', 'Slack', 'PRs posted in a channel', 'Someone posts a pull request link in a channel: start a chat that prepares a review and publishes nothing.', 'slack_direct',
    ['source.params.channel', 'trigger.params.repos', 'action.params.project_dir'],
    ['slack', { channel: '' }], ['pr-link-post', { repos: [], exclude_user_ids: [] }],
    ['start_chat', { project_dir: '', target: 'managed', brief_template: PR_REVIEW_BRIEF, perm: 'inherit' }]),
  T('slack-mentions', 'Slack', 'Posts that mention me', 'A message in a channel @-mentions you: get a notification.', 'slack_direct',
    ['source.params.channel'],
    ['slack', { channel: '' }], ['mentions-me', {}],
    ['notify', { template: '{{AUTHOR}} mentioned you: {{TITLE}}' }]),
  T('slack-bot-phrase', 'Slack', 'Bot alerts containing a phrase', 'A bot posts a message containing a phrase: start a chat to look into it.', 'slack_direct',
    ['source.params.channel', 'trigger.params.bot_ids', 'trigger.params.needle', 'action.params.project_dir'],
    ['slack', { channel: '' }], ['bot-post-contains', { bot_ids: [], user_ids: [], needle: '' }],
    ['start_chat', { project_dir: '', target: 'managed', brief_template: SLACK_ASK_BRIEF, perm: 'inherit' }]),
  T('slack-re-review', 'Slack', 'Re-review asked in Slack', 'Someone asks you in a PR channel (usually in the thread under the PR post) to re-review or re-approve a pull request: the review chat for it is resumed with a re-review prompt, or you are notified when there is none.', 'slack_direct',
    ['source.params.channel', 'trigger.params.repos'],
    ['slack', { channel: '' }], ['re-review-ask', { repos: [], days: 14, names: [], model: 'sonnet', instructions: '' }],
    ['resume_chat', { template: SLACK_RE_REVIEW_PROMPT }], { max_per_hour: 0, cooldown_min: 0 }),
  // Chats
  T('chat-blocked-tool', 'Chats', 'Stuck waiting on a tool', 'A chat has waited 5 minutes on a tool call (often a permission prompt): get a notification.', null, [],
    ['chats', {}], ['blocked_on_tool', { min: 5 }],
    ['notify', { template: '{{CHAT_TITLE}} has been waiting on a tool for {{WAITING_MIN}} min' }]),
  T('chat-done', 'Chats', 'Finished, ready to wrap up', 'A chat finished its work and has sat idle for 10 minutes: get a notification.', null, [],
    ['chats', {}], ['done_idle', { min: 10 }],
    ['notify', { template: '{{CHAT_TITLE}} is done and ready to wrap up' }]),
  T('chat-context', 'Chats', 'Context nearly full', 'A chat has used 85% of its context window: tell it to write a handoff.', null, [],
    ['chats', {}], ['context_over', { fraction: 0.85 }],
    ['message_chat', { template: 'Your context is {{PERCENT}}% full. Write a short handoff brief now (goal, what is done with file names, what is left, decisions to keep) so a fresh session can continue.' }]),
  T('chat-silent', 'Chats', 'Silent mid-task', 'A chat is mid-turn but has written nothing for 10 minutes: tell the orchestrator.', 'orchestrator', [],
    ['chats', {}], ['silent_mid_turn', { min: 10 }],
    ['tell_orch', { template: '{{CHAT_TITLE}} is mid-turn but silent for {{SILENT_MIN}} min' }]),
  T('chat-your-turn', 'Chats', 'Flipped to Your turn', 'A chat finished its turn and is waiting for you: get a notification.', null, [],
    ['chats', {}], ['became_your_turn', {}],
    ['notify', { template: '{{CHAT_TITLE}}: your turn' }], { max_per_hour: 30, cooldown_min: 0 }),
  // Pull requests (needs gh)
  T('pr-checks-red', 'Pull requests', 'Checks went red', "A PR one of your chats owns fails its checks: tell that chat.", 'gh', [],
    ['prs', { repos: [], mine_only: true }], ['checks_red', {}],
    ['message_chat', { template: 'Checks failed on {{PR}}: {{CHECK}}. Look at the failure and fix it.' }]),
  T('pr-changes', 'Pull requests', 'Review requested changes', 'A review on one of your PRs requests changes: start a chat to address it.', 'gh', ['action.params.project_dir'],
    ['prs', { repos: [], mine_only: true }], ['changes_requested', {}],
    ['start_chat', { project_dir: '', target: 'managed', brief_template: PR_CHANGES_BRIEF, perm: 'inherit' }]),
  T('pr-green', 'Pull requests', 'Approved and green', 'One of your PRs is approved with green checks: get a notification.', 'gh', [],
    ['prs', { repos: [], mine_only: true }], ['approved_green', {}],
    ['notify', { template: '{{PR}} is approved and green' }]),
  // Follow-ups (GitHub through gh; Slack threads when Slack is connected)
  T('followups', 'Follow-ups', 'Follow-ups on closed chats', 'Someone re-requests your review, mentions you, or replies on the PR or Slack thread of a chat you closed: put that chat back on Your turn.', 'gh', [],
    ['activity', { github: true, slack: true, days: 14, max_threads: 40 }], ['aimed_at_me', { reasons: ['review_requested', 'mention', 'team_mention', 'comment', 'author'] }],
    ['reopen_chat', {}], { max_per_hour: 0, cooldown_min: 0 }),
  T('pr-re-review', 'Follow-ups', 'PR re-review requested', 'Your review is re-requested on a PR you already reviewed: the review chat for it is resumed (or typed into if it is live) with a re-review prompt.', 'gh', [],
    ['activity', { github: true, slack: false, days: 14, max_threads: 40 }], ['re_review_requested', { states: ['CHANGES_REQUESTED', 'COMMENTED'] }],
    ['resume_chat', { template: RE_REVIEW_PROMPT }], { max_per_hour: 0, cooldown_min: 0 }),
];

export function getTemplate(id: string): WatcherTemplate | null {
  return TEMPLATES.find((t) => t.id === id) ?? null;
}

/** The list the editor and the wizard show. */
export function templateList(): Omit<WatcherTemplate, 'draft'>[] & { trigger: string; action: string; source: string }[] {
  return TEMPLATES.map(({ draft, ...t }) => ({ ...t, source: draft.source.kind, trigger: draft.trigger.kind, action: draft.action.kind }));
}

export interface FromTemplateOverrides {
  label?: string;
  enabled?: boolean;
  run_mode?: RunMode;
  source_params?: Params;
  trigger_params?: Params;
  action_params?: Params;
}

/**
 * Create a watcher from a template. Overrides are merged over the template's
 * params. It is saved Disabled and in Shadow unless the caller says otherwise,
 * and enabling is refused while a required field is empty.
 */
export function createFromTemplate(db: Database.Database, templateId: string, o: FromTemplateOverrides = {}, now: number = Date.now()): { ok: true; id: string } | { ok: false; detail: string } {
  const t = getTemplate(templateId);
  if (!t) return { ok: false, detail: 'unknown template' };
  const draft: WatcherDraft = {
    ...t.draft,
    label: o.label ?? t.draft.label,
    enabled: o.enabled ?? false,
    run_mode: o.run_mode ?? 'shadow',
    source: { kind: t.draft.source.kind, params: { ...t.draft.source.params, ...(o.source_params ?? {}) } },
    trigger: { kind: t.draft.trigger.kind, params: { ...t.draft.trigger.params, ...(o.trigger_params ?? {}) } },
    action: { kind: t.draft.action.kind, params: { ...t.draft.action.params, ...(o.action_params ?? {}) } },
  };
  const v = validateDraft(draft, { forEnable: !!draft.enabled });
  if (!v.ok) return v;
  return { ok: true, id: insertWatcher(db, v.draft, now) };
}
