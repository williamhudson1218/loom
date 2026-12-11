import fs from 'node:fs';
import path from 'node:path';
import { TOOL_DIR } from './paths.ts';
import { channelLabels } from './slack.ts';
import { authTest, emojiList, slackToken, userLabel, usersInfo, usersList } from './slackapi.ts';

// What the draft renderer needs to read a Slack message the way Slack shows it:
// user names for <@U…>, channel names for <#C…>, the workspace's custom emoji, and
// who "me" is (the sender header). Channels come from the label cache (slack.ts);
// the rest is read-only Slack API calls (users.list, emoji.list, auth.test, via
// slackapi.ts) made with the same user token the watchers use, cached on disk and refreshed in the
// background. Every part degrades on its own: no token, no scope (emoji:read) or
// no network just leaves that map empty, and the renderer falls back to raw ids
// and a styled :name: pill.

export const DIRECTORY_PATH = path.join(TOOL_DIR, 'slack-directory.json');
const TTL_MS = 6 * 3_600_000;

export interface SlackDirectory {
  fetchedAt: number;
  users: Record<string, string>;
  /** Users `users.list` never returns (Slack Connect / external), resolved one by one via `users.info`. Survives list refreshes; merged into `users` on read. */
  extra: Record<string, string>;
  custom: Record<string, string>;
  channels: Record<string, string>;
  me: { id: string; name: string; avatar: string };
}

const empty = (): SlackDirectory => ({ fetchedAt: 0, users: {}, extra: {}, custom: {}, channels: {}, me: { id: '', name: '', avatar: '' } });

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as T;
  } catch {
    return fallback;
  }
}

function channelNames(labelsFile?: string): Record<string, string> {
  const out: Record<string, string> = {};
  const labels = labelsFile ? readJson<Record<string, string>>(labelsFile, {}) : channelLabels();
  for (const [id, label] of Object.entries(labels)) out[id] = String(label).replace(/^[#@]/, '');
  return out;
}

/** `labelsFile` reads one labels file only (tests); by default the label cache with its legacy fallback. */
export function readDirectory(file: string = DIRECTORY_PATH, labelsFile?: string): SlackDirectory {
  const d = { ...empty(), ...readJson<Partial<SlackDirectory>>(file, {}) };
  return { ...d, users: { ...d.extra, ...d.users }, channels: channelNames(labelsFile) };
}

interface ApiOpts {
  token?: string;
  fetchImpl?: typeof fetch;
  file?: string;
  labelsFile?: string;
}

function writeDirectory(file: string, d: SlackDirectory): void {
  const { channels: _c, ...persist } = d;
  // `users` on a fresh read already has `extra` folded in; keep the two apart on disk.
  const users = { ...persist.users };
  for (const id of Object.keys(persist.extra)) if (users[id] === persist.extra[id]) delete users[id];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...persist, users }));
}

/** Fetch what it can, keep what it already had for whatever fails, write the cache. */
export async function refreshDirectory(opts: ApiOpts = {}): Promise<SlackDirectory> {
  const file = opts.file ?? DIRECTORY_PATH;
  const prev = readDirectory(file, opts.labelsFile);
  const token = opts.token || slackToken();
  if (!token) return prev;
  const api = { token, fetchImpl: opts.fetchImpl };
  const next: SlackDirectory = { ...prev, fetchedAt: Date.now() };

  try {
    const users: Record<string, string> = {};
    const avatars: Record<string, string> = {};
    for (const m of await usersList({}, api)) {
      if (m.deleted) continue;
      users[m.id] = userLabel(m);
      if (m.profile?.image_48) avatars[m.id] = m.profile.image_48;
    }
    next.users = users;
    for (const id of Object.keys(users)) delete next.extra[id];
    try {
      const { identity } = await authTest(api);
      next.me = { id: identity.user_id, name: users[identity.user_id] || identity.user, avatar: avatars[identity.user_id] ?? '' };
    } catch {
      /* the sender header falls back to "You" */
    }
  } catch {
    /* keep the previous users */
  }
  try {
    next.custom = await emojiList(api);
  } catch {
    /* keep the previous emoji (no emoji:read scope lands here) */
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeDirectory(file, next);
  } catch {
    /* a cache that cannot be written is only slower */
  }
  return next;
}

let inflight: Promise<unknown> | null = null;

/** The cached directory now; a stale or missing one also starts a background refresh. */
export function getDirectory(opts: ApiOpts = {}): SlackDirectory {
  const d = readDirectory(opts.file, opts.labelsFile);
  if (Date.now() - d.fetchedAt > TTL_MS && !inflight) {
    inflight = refreshDirectory(opts)
      .catch(() => undefined)
      .finally(() => {
        inflight = null;
      });
  }
  return d;
}

const resolving = new Set<string>();
const failedAt = new Map<string, number>();
const FAIL_MS = 10 * 60_000;
const MENTION_RE = /<@([UW][A-Z0-9]+)/g;

/**
 * Mention ids in `texts` the directory cannot name, resolved in the background via
 * `users.info` (which, unlike `users.list`, knows Slack Connect users) and cached in
 * `extra`. Never blocks and never throws: the first render keeps the raw id, the next
 * read shows the name. In-flight ids are not re-requested and a failed id is left alone
 * for a few minutes.
 */
export function ensureUsers(texts: string[], opts: ApiOpts = {}): void {
  try {
    const file = opts.file ?? DIRECTORY_PATH;
    const known = readDirectory(file, opts.labelsFile).users;
    const now = Date.now();
    const want = new Set<string>();
    for (const t of texts) for (const m of t.matchAll(MENTION_RE)) {
      const id = m[1];
      if (known[id] || resolving.has(id) || now - (failedAt.get(id) ?? 0) < FAIL_MS) continue;
      want.add(id);
    }
    if (!want.size) return;
    const token = opts.token || slackToken();
    if (!token) return;
    const api = { token, fetchImpl: opts.fetchImpl };
    for (const id of want) {
      resolving.add(id);
      void usersInfo(id, api)
        .then((u) => {
          const label = userLabel(u);
          if (!label || label === id) throw new Error('unresolved');
          const d = readDirectory(file, opts.labelsFile);
          d.extra = { ...d.extra, [id]: label };
          writeDirectory(file, d);
        })
        .catch(() => failedAt.set(id, Date.now()))
        .finally(() => resolving.delete(id));
    }
  } catch {
    /* raw ids */
  }
}

/** Tests: forget in-flight and failed lookups. */
export function resetEnsureUsersForTests(): void {
  resolving.clear();
  failedAt.clear();
}
