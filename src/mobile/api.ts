import type http from 'node:http';
import { buildInfo } from '../diagnostics.ts';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { TOOL_DIR } from '../paths.ts';
import type { RouteCtx, RouteDef } from '../routes/index.ts';
import type { Agent } from '../types.ts';
import type { LiveLoc } from '../dashboard.ts';
import type { Draft } from '../outbox.ts';
import type { FreshItem } from '../outboxfresh.ts';
import { readTranscript } from '../transcript.ts';
import { clearCookieHeader, deviceCookie, deviceStore, setCookieHeader, type Device } from './devices.ts';
import { applyServe, clearLeftoverServe, realTailscaleDeps, tailscaleStatus, type PhoneAccess, type TailscaleDeps } from './tailscale.ts';
import { portRange, preferredPort } from '../serverport.ts';
import { KEEPER_PORT } from './keeper.ts';
import { installWake, keeperLaunch, realWakeDeps, removeWake, wakeInstalled, type KeeperLaunch, type WakeDeps, type WakeResult } from './wake.ts';
import { loadVapidKeys, validSubscription } from './webpush.ts';
import { mobileFile } from './web.ts';
import { VOICE_ROUTES, setVoiceDeps } from './voice.ts';
import { paneLiveStatus } from './livestatus.ts';
import type Database from 'better-sqlite3';
import { openDb as realOpenDb } from '../db.ts';
import { listTestLinks } from '../testlinks.ts';
import { listItems, resolveItem, startOfDay, type OrchItem } from '../orchestrator.ts';
import { suggestReplies } from './suggest.ts';
import { launchCount, launchRepo, launchSessions, type LaunchRepo, type LaunchStart } from './launchview.ts';
import { newChallenge, passkeyOf, registerPasskey, rpIdOf, verifyAssertion } from './passkey.ts';
import type { ShipBoard } from '../ships.ts';
import type { ShipDetail } from '../shipview.ts';
import type { ShipStartResult } from '../shipdetail.ts';
import { userTurn, type InjectedSrc } from '../injected.ts';
import { currentUpdateHost, updateApplyReply, updateCheckReply, updateStateReply, type UpdateHost, type UpdateReply } from '../routes/update.ts';
import { searchArchive, type ArchiveResult } from '../findchat.ts';
import { defaultRunner as defaultClaudeRunner, type ClaudeRunner } from '../analyzer.ts';
import { getSetting } from '../settingsSchema.ts';
import { ensureUsers, getDirectory } from '../slackdir.ts';
import { EMOJI_MAP } from '../emojimap.ts';
import { STAY_AWAKE_CHOICES, restoreLidSleep, startStayAwake, stayAwakeStatus, stopStayAwake } from '../stayawake.ts';
import { ARCHIVE_KEY, boardRowsFrom, modelOpts, resolveArchived, runSearch } from './search.ts';
import { famFlatten, nestFamilies, type Families } from '../chattree.ts';
import { personaTags, listPersonas, renderAvatarSvg, type PersonaTag } from '../personas.ts';
import { listGroups, logChatGroupMove, reorderGroups, setChatGroup, type GroupResult } from '../chatgroups.ts';

// The phone's API (/m/api/*). The gate (src/routes/index.ts) has already checked
// Host, the same-origin Origin on writes, and (kind `device`) the device cookie
// before any handler here runs. What a phone may do is deliberately narrow:
// read sessions/transcripts/outbox, type a line into a live Claude pane, send Esc
// to one, close a live Claude or Codex chat the way the desktop's Close does, act on outbox drafts through the desktop's own send/discard/redraft, and
// manage its own notifications and pairing. No raw keys, no terminal, no settings.

/* ------------------------------------------------------------------ deps */

/** One live chat on the board (standing watcher chats and the orchestrator already left out). */
export interface MobileChat {
  agent: Agent;
  session_id: string;
  title: string;
  project: string;
  state: string;
  jsonl_path: string;
  last_active_at: number;
  last_turn_at: number;
  live: LiveLoc;
  /** Saved for later (a live saved chat is rare: saving one frees its pane). */
  saved?: boolean;
  /** Send & park: 'waiting' on someone, or 'replied' (someone answered). */
  parked?: '' | 'waiting' | 'replied';
  /** The sidebar group the chat was moved into (chatgroups.ts). */
  group?: { id: number; name: string } | null;
  /** '<agent>:<session id>' of the chat that started this one with `loom route new` (chat_parents). */
  parent?: string;
}

export interface SidebarGroup {
  id: number;
  name: string;
}

export interface LaunchInfo {
  id: string;
  pane_id: string;
  project: string;
  prompt: string;
  status?: 'starting' | 'started' | 'failed';
  lines?: string[];
}

export interface OutboxResult {
  status: number;
  body: Record<string, unknown>;
}

/** The orchestrator as the phone sees it: kept out of chats() (it is pinned, not sorted), but its chat is
 *  reachable by key so the detail screen, reply, interrupt and voice work on it. */
export interface MobileOrchestrator {
  enabled: boolean;
  /** Open needs_you rail items, and the newest one's title ('' when none). */
  needs_you: number;
  summary: string;
  /** Its live chat; null when it is not running. */
  chat: MobileChat | null;
}

/** The desktop's Ship feature as the phone reaches it (server.ts wires the real one). */
export interface MobileLaunch {
  boards(): ShipBoard[];
  detail(repo: string): Promise<ShipDetail>;
  start(detail: ShipDetail): ShipStartResult;
}

export interface MobileDeps {
  chats(): MobileChat[];
  launch: MobileLaunch;
  orchestrator(): MobileOrchestrator;
  /** The user's sidebar groups in display order (chatgroups.ts listGroups). */
  groups(): SidebarGroup[];
  /** Run f against Loom's db, for the group moves (chatgroups.ts). Tests pass an in-memory db. */
  withDb<T>(f: (db: Database.Database) => T): T;
  tail(c: MobileChat): string;
  /** tmux, for `display-message` and the interrupt's `send-keys`. Tests inject a fake: never a real pane. */
  tmux(args: string[]): string;
  /** Type a line into a pane and submit it (src/goto.ts sendToPane). */
  send(paneId: string, text: string, agent: Agent): { ok: boolean; detail: string };
  /** Reopen an ended chat on the Mac with the prompt as its first turn, or type it into the chat's pane if it is live after all (server.ts deliverToChat). */
  resume(sid: string, prompt: string, projectDir: string): Promise<{ ok: boolean; detail: string }>;
  /** End the agent in a pane, the desktop's Close (src/goto.ts closeSession). */
  close(paneId: string, agent: Agent): { ok: boolean; detail: string } | Promise<{ ok: boolean; detail: string }>;
  /** The folders a chat can start in (projects.ts), most recently used first, and the default one (null = the first). */
  projects(): { path: string; name: string }[];
  defaultProject(): string | null;
  /** Start a fresh Claude chat in a managed pane: the desktop's New thread (server.ts startNewThread). */
  start(input: { project: string; prompt: string; images: { type: string; data: string; name?: string }[] }): Promise<{ ok: boolean; detail: string; pane_id?: string }>;
  /** Launches the board has not yet seen a chat for (newthread.ts recentLaunches, as launchView). */
  launches(): LaunchInfo[];
  /** `@name text` in the new-chat box: the agents' send path (routes/personas.ts sendPersonaText). `unmatched` means the name is no agent and no running chat. */
  personaSend?(text: string, project: string): Promise<{ status: number; body: Record<string, unknown>; unmatched?: boolean }>;
  /** The desktop's Retry / Dismiss on a failed launch. status is the HTTP status to answer with. */
  retryLaunch(id: string): Promise<{ status: number; ok: boolean; detail: string }>;
  dismissLaunch(id: string): { status: number; ok: boolean; detail: string };
  drafts(): Draft[];
  /** Every draft, any status, read-only (the Outbox's Sent and Discarded lists). Rows carry `label` like drafts(). */
  allDrafts(): Draft[];
  fresh?(d: Draft): Promise<FreshItem[]>;
  outboxSend(body: Record<string, unknown>): Promise<OutboxResult>;
  outboxDiscard(id: string): Promise<OutboxResult>;
  outboxRedraft(id: string): Promise<OutboxResult>;
  /** The port Loom is serving on (tailscale serve proxies to it). */
  port(): number;
  /** Where phone photo uploads land (0700). Tests point it at a temp dir. */
  uploadsDir(): string;
  tailscale: TailscaleDeps;
  /** launchctl + the LaunchAgents folder + tailscale, for the phone_wake keeper (wake.ts). Tests inject a fake. */
  wake: WakeDeps;
  /** Where the packaged app's keeper is (app/main.ts sets it); null in a dev run, so the helper can't be installed. */
  keeper(): KeeperLaunch | null;
  /** The desktop updater (routes/update.ts UpdateHost); null outside the Loom app. Tests stub it: never a real restart. */
  update(): UpdateHost | null;
  /** find-chat over the whole archive (findchat.ts searchArchive). Tests inject a fake: never a real index. */
  archive(q: string): Promise<ArchiveResult>;
  /** Headless `claude -p` for smart search (analyzer.ts). Tests inject a fake: never a real model call. */
  claude: ClaudeRunner;
  /** Where archived transcripts live; tests point it at a temp folder. Undefined = ~/.claude/projects. */
  projectsRoot?: string;
}

const unwired = (): never => {
  throw new Error('mobile deps not wired');
};

let deps: MobileDeps = {
  chats: () => [],
  orchestrator: () => ({ enabled: false, needs_you: 0, summary: '', chat: null }),
  groups: () => [],
  withDb: (f) => {
    const db = realOpenDb();
    try {
      return f(db);
    } finally {
      db.close();
    }
  },
  tail: () => '',
  tmux: unwired,
  send: () => ({ ok: false, detail: 'not wired' }),
  resume: async () => ({ ok: false, detail: 'not wired' }),
  close: () => ({ ok: false, detail: 'not wired' }),
  projects: () => [],
  defaultProject: () => null,
  start: async () => ({ ok: false, detail: 'not wired' }),
  launches: () => [],
  retryLaunch: async () => ({ status: 503, ok: false, detail: 'not wired' }),
  dismissLaunch: () => ({ status: 503, ok: false, detail: 'not wired' }),
  drafts: () => [],
  allDrafts: () => [],
  outboxSend: async () => ({ status: 503, body: { ok: false, detail: 'not wired' } }),
  outboxDiscard: async () => ({ status: 503, body: { ok: false, detail: 'not wired' } }),
  outboxRedraft: async () => ({ status: 503, body: { ok: false, detail: 'not wired' } }),
  port: () => 4317,
  uploadsDir: () => path.join(TOOL_DIR, 'uploads', 'mobile'),
  tailscale: realTailscaleDeps,
  wake: realWakeDeps,
  keeper: keeperLaunch,
  update: () => null,
  archive: (q) => searchArchive(q),
  claude: defaultClaudeRunner,
  launch: { boards: () => [], detail: () => Promise.reject(new Error('launch is not available')), start: () => ({ ok: false, status: 503, detail: 'launch is not available' }) },
};

/** server.ts fills these in; tests pass fakes. Returns the previous set. */
export function setMobileDeps(over: Partial<MobileDeps>): MobileDeps {
  const prev = deps;
  deps = { ...deps, ...over };
  return prev;
}

/* ------------------------------------------------------------------ phone access */

// The wish (on/off + the tailnet name) is persisted in devices.json and re-applied
// at startup, since the port may have moved. The gate reads tailnetHostNow().

let lastAccess: PhoneAccess | null = null;
let lastCheckAt = 0;
/** The last error came from turning serve on or off, not from a status read: a good status read doesn't clear it. */
let lastApplyError = false;

/** The Host the gate lets through to /m/: the tailnet name, only while Phone access is on. */
export function tailnetHostNow(): string | null {
  const w = deviceStore().phoneAccess();
  return w.on && w.host ? w.host : null;
}

export async function setPhoneAccess(on: boolean): Promise<PhoneAccess> {
  const r = await applyServe(on, deps.port(), deps.tailscale);
  const prev = deviceStore().phoneAccess();
  deviceStore().setPhoneAccess({ on, host: r.host ?? prev.host });
  // Turning Phone access on ticks "Let my phone start Loom" (the default for anyone
  // who sets the phone up); an install that already had it on keeps its own choice.
  if (on && !prev.on) deviceStore().setPhoneWake(true);
  lastAccess = r.access;
  lastApplyError = r.access.state === 'error';
  lastCheckAt = Date.now();
  // Off removes the keeper and its serve path; on (and serving) installs them when wanted.
  if (!on) await syncWake(true);
  else if (r.access.state === 'on') await syncWake(false);
  return r.access;
}

/* ------------------------------------------------------------------ phone wake */

// The keeper (keeper.ts) that lets a paired phone start Loom: a LaunchAgent and
// its own /m/wake serve mapping (wake.ts). Wanted while Phone access and the
// phone_wake setting are both on.

let lastWake: WakeResult | null = null;

/** Install or remove the keeper to match the settings. `force` removes even when no plist is left (its serve path may be). */
async function syncWake(force: boolean): Promise<WakeResult | null> {
  const s = deviceStore();
  if (s.phoneAccess().on && s.phoneWake()) {
    const l = deps.keeper();
    lastWake = l ? await installWake(l, deps.wake) : { ok: false, detail: 'Only the installed Loom app can run the helper (this is a development run).' };
  } else if (force || wakeInstalled(deps.wake)) {
    lastWake = await removeWake(deps.wake);
  } else {
    lastWake = null;
  }
  return lastWake;
}

/** Settings › Devices' checkbox. Turning it on needs Phone access on. */
export async function setPhoneWake(on: boolean): Promise<WakeResult> {
  if (on && !deviceStore().phoneAccess().on) return { ok: false, detail: 'Turn Phone access on first.' };
  deviceStore().setPhoneWake(on);
  return (await syncWake(true)) ?? { ok: true };
}

export interface PhoneWakeView {
  on: boolean;
  /** False in a dev run: there is no app bundle for the LaunchAgent to run. */
  available: boolean;
  detail?: string;
  approveUrl?: string;
}

export function phoneWakeView(): PhoneWakeView {
  const w = lastWake && !lastWake.ok ? lastWake : null;
  return {
    on: deviceStore().phoneWake(),
    available: !!deps.keeper(),
    ...(w?.detail ? { detail: w.detail } : {}),
    ...(w?.approveUrl ? { approveUrl: w.approveUrl } : {}),
  };
}

/** Startup: re-apply serve for the port this run picked, when Phone access was left on. */
export async function reapplyPhoneAccess(): Promise<PhoneAccess | null> {
  if (!deviceStore().phoneAccess().on) {
    // Off: a serve on 443 that an earlier run left pointing at Loom (and its keeper) is turned off; anything else is left alone.
    const ports = [...new Set([...portRange(preferredPort()), deps.port()])];
    await clearLeftoverServe(ports, deps.tailscale, KEEPER_PORT);
    if (wakeInstalled(deps.wake)) await syncWake(true);
    return null;
  }
  return setPhoneAccess(true);
}

/** For Settings › Devices. Re-checks Tailscale at most every 30 s. */
export async function phoneAccessView(): Promise<PhoneAccess> {
  const w = deviceStore().phoneAccess();
  if (lastAccess && Date.now() - lastCheckAt < 30_000 && lastAccess.on === w.on) return lastAccess;
  const s = await tailscaleStatus(deps.tailscale);
  lastCheckAt = Date.now();
  if (!s.ok) lastAccess = { on: w.on, state: s.state, detail: s.detail };
  else {
    if (w.on && s.host !== w.host) deviceStore().setPhoneAccess({ on: true, host: s.host });
    lastAccess = w.on && lastApplyError && lastAccess?.state === 'error' ? { ...lastAccess, url: `https://${s.host}/m/` } : { on: w.on, state: w.on ? 'on' : 'off', url: `https://${s.host}/m/` };
  }
  return lastAccess;
}

/** Tests: forget the cached view. */
export function resetPhoneAccessCache(): void {
  lastAccess = null;
  lastCheckAt = 0;
  lastApplyError = false;
  lastWake = null;
}

/* ------------------------------------------------------------------ sessions */

// A chat's status, as the desktop sidebar's statusGroupOf (src/grouping.ts). The phone shows it
// per row (dot, tail prefix) and counts it for the badge; it no longer decides a section.
export type Status = 'working' | 'turn' | 'waiting' | 'saved' | 'recent';

/** statusGroupOf with the dashboard's predicates: parked first, then saved, working, your turn (live and waiting_on_user), else Recent. */
export function statusOf(c: Pick<MobileChat, 'state' | 'parked' | 'saved'> & { live: Pick<LiveLoc, 'working'> }): Status {
  if (c.parked === 'waiting') return 'waiting';
  if (c.parked === 'replied') return 'turn';
  if (c.saved) return 'saved';
  if (c.live.working) return 'working';
  if (c.state === 'waiting_on_user') return 'turn';
  return 'recent';
}

const fresh = (c: MobileChat): number => c.last_turn_at || c.last_active_at;
export const sessionKey = (c: Pick<MobileChat, 'agent' | 'session_id'>): string => `${c.agent}:${c.session_id}`;
const paneRef = (l: LiveLoc): string => `${l.tmux_session}:${l.window_index}.${l.pane_index}`;
const STAGES = new Set(['discovery', 'implementation', 'shipping', 'thread', 'blocked']);

/** Every pane's @topic, from ONE `tmux list-panes -a` call. Empty on any failure. */
export function paneTopics(tmux: (args: string[]) => string): Map<string, string> {
  const out = new Map<string, string>();
  let text = '';
  try {
    text = tmux(['list-panes', '-a', '-F', '#{pane_id}\t#{@topic}']);
  } catch {
    return out;
  }
  for (const line of text.split('\n')) {
    const i = line.indexOf('\t');
    if (i < 0) continue;
    const id = line.slice(0, i).trim();
    const topic = line.slice(i + 1).trim();
    if (/^%\d+$/.test(id) && topic) out.set(id, topic);
  }
  return out;
}

export function sessionRow(c: MobileChat, tail: string, topics: Map<string, string> = new Map(), drafts = 0, persona: PersonaTag | null = null) {
  const g = statusOf(c);
  return {
    key: sessionKey(c),
    name: c.live.name ?? '',
    topic: topics.get(c.live.pane_id) || c.title || 'Untitled',
    stage: STAGES.has(c.live.stage ?? '') ? c.live.stage! : 'implementation',
    group: g,
    project: c.project,
    last_active_at: fresh(c),
    tail: g === 'working' ? '' : tail,
    pane: paneRef(c.live),
    drafts,
    // The agent this chat belongs to (src/personas.ts), for the face on its row.
    persona,
  };
}

/** A row's place in a family (src/chattree.ts): its parent's key, nesting level (0-2) and, for a parent, how many chats sit under it and the most urgent of them. */
export interface FamilyInfo {
  parent: string;
  depth: number;
  kids: number;
  kid_status: '' | 'turn' | 'working' | 'idle';
}
export type SessionRow = ReturnType<typeof sessionRow> & { stale?: boolean } & Partial<FamilyInfo>;
export interface SessionSection {
  key: string;
  name: string;
  kind: 'group' | 'list';
  /** The user group's id (kind 'group'), for the phone's drag and drop. */
  group_id?: number;
  sessions: SessionRow[];
}

/** Pending drafts per session id. */
export function draftCounts(drafts: Pick<Draft, 'session_id'>[]): Map<string, number> {
  const n = new Map<string, number>();
  for (const d of drafts) if (d.session_id) n.set(d.session_id, (n.get(d.session_id) ?? 0) + 1);
  return n;
}

/** THE stale rule, as the desktop sidebar's isStaleAge (src/sidesort.ts): last activity before the
 *  start of yesterday (wall-clock day, not a rolling 24 h), and over an hour ago. No time is never stale. */
export function isStaleAge(t: number, now: number): boolean {
  if (!t) return false;
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - 1);
  return t < d.getTime() && now - t >= 3_600_000;
}

/**
 * The phone's list, laid out like the desktop sidebar's default view (Recent activity,
 * sidebarRows in src/dashboard.ts): the user's groups first, in their saved order and empty ones
 * too (a drop target), each holding its chats however old; then Recent, every ungrouped chat
 * active since the start of yesterday; then Stale, the older ungrouped ones. No status sections:
 * a row's status shows on the row. Every section is most recently active first, ties on key.
 * counts are by status over every chat, so the badge still counts every chat whose turn it is.
 */
export function sessionsPayload(
  chats: MobileChat[],
  tail: (c: MobileChat) => string,
  drafts: Pick<Draft, 'session_id'>[],
  topics: Map<string, string> = new Map(),
  groups: SidebarGroup[] = [],
  now: number = Date.now(),
  personas: Map<string, PersonaTag> = new Map(),
) {
  const nDrafts = draftCounts(drafts);
  const rows = chats.map((c) => ({ c, st: statusOf(c), key: sessionKey(c) }));
  rows.sort((a, b) => fresh(b.c) - fresh(a.c) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const counts: Record<Status, number> = { working: 0, turn: 0, waiting: 0, saved: 0, recent: 0 };
  for (const r of rows) counts[r.st]++;
  const byGroup = new Map<number, SessionRow[]>(groups.map((g) => [g.id, []]));
  const recent: SessionRow[] = [];
  const stale: SessionRow[] = [];
  type Item = { c: MobileChat; st: Status; key: string; row: SessionRow };
  const items: Item[] = rows.map((r) => ({ ...r, row: { ...sessionRow(r.c, r.st === 'working' ? '' : tail(r.c), topics, nDrafts.get(r.c.session_id) ?? 0, personas.get(`${r.c.agent}:${r.c.session_id}`) ?? null), stale: isStaleAge(fresh(r.c), now) } }));
  // Chats a chat started nest under it, within one section (a user group is the user's own choice, so a
  // family can span them); an ungrouped family goes to Recent unless every member is stale.
  const nest = (list: Item[]): { out: Item[]; fam: Families<Item> } => {
    const fam = nestFamilies(list, {
      key: (i) => i.key, parent: (i) => i.c.parent ?? '', live: () => true,
      status: (i) => (i.st === 'turn' ? 'turn' : i.st === 'working' ? 'working' : 'idle'), urgency: () => 0,
      cmp: (a, b) => fresh(a.c) - fresh(b.c) || (a.key < b.key ? -1 : 1),
    });
    const out: Item[] = [];
    for (const root of fam.roots) {
      for (const i of famFlatten(fam, root, (x: Item) => x.key)) {
        const k = i.key;
        i.row = { ...i.row, parent: fam.depth[k] ? i.c.parent ?? '' : '', depth: fam.depth[k] ?? 0, kids: fam.count[k] ?? 0, kid_status: fam.status[k] ?? '' };
        out.push(i);
      }
    }
    return { out, fam };
  };
  const grouped = new Map<number, Item[]>(groups.map((g) => [g.id, []]));
  const free: Item[] = [];
  for (const i of items) {
    const g = i.c.group?.id ? grouped.get(i.c.group.id) : undefined;
    (g ?? free).push(i);
  }
  for (const [gid, list] of grouped) byGroup.set(gid, nest(list).out.map((i) => i.row));
  const { out: freeOut, fam } = nest(free);
  const famAge = new Map<string, boolean>(); // root key -> every member stale
  for (const root of fam.roots) famAge.set(root.key, famFlatten(fam, root, (x: Item) => x.key).every((i) => i.row.stale));
  let cur = '';
  for (const i of freeOut) {
    if (!fam.depth[i.key]) cur = i.key;
    (famAge.get(cur) ? stale : recent).push(i.row);
  }
  const sections: SessionSection[] = groups.map((g) => ({ key: `g:${g.id}`, name: g.name, kind: 'group', group_id: g.id, sessions: byGroup.get(g.id)! }));
  if (recent.length) sections.push({ key: 'recent', name: 'Recent', kind: 'list', sessions: recent });
  if (stale.length) sections.push({ key: 'stale', name: 'Stale', kind: 'list', sessions: stale });
  return { sections, groups: groups.map((g) => ({ id: g.id, name: g.name })), counts, outbox_pending: drafts.length };
}

/** Claude Code shows in tmux as its version string (2.1.233), `claude`, or `claude.exe` — the
 *  npm bin's real name (claude -> bin/claude.exe), which the kernel's comm reports whenever the
 *  process hasn't rewritten its title to the version. Older builds set the title; newer ones don't. */
export const isClaudeCommand = (cmd: string): boolean => { const c = cmd.trim(); return /^\d+\.\d+\.\d+$/.test(c) || c === 'claude' || c === 'claude.exe'; };
/** The pane is running the chat's own agent right now. Codex shows as `codex` (native install) or `node` (the npm launcher). */
export const isAgentCommand = (agent: Agent, cmd: string): boolean => (agent === 'codex' ? /^(codex|node)$/.test(cmd.trim()) : isClaudeCommand(cmd));

function paneCommand(paneId: string): string {
  if (!/^%\d+$/.test(paneId)) return '';
  try {
    return deps.tmux(['display-message', '-p', '-t', paneId, '#{pane_current_command}']).trim();
  } catch {
    return '';
  }
}

/** The board's live chats plus the orchestrator's, for lookups by key (never for the sorted list). */
const lookupChats = (): MobileChat[] => {
  const o = deps.orchestrator().chat;
  return o ? [...deps.chats(), o] : deps.chats();
};
const findChat = (key: unknown): MobileChat | undefined => (typeof key === 'string' ? lookupChats().find((c) => sessionKey(c) === key) : undefined);

/** The pinned Orchestrator card: live, its key/pane for the detail screen, and the needs-you summary. */
export function orchestratorCard(o: MobileOrchestrator) {
  return { enabled: o.enabled, live: !!o.chat, key: o.chat ? sessionKey(o.chat) : '', pane: o.chat ? paneRef(o.chat.live) : '', needs_you: o.needs_you, summary: o.summary };
}

/** One line for a tool call: its name and the input that says what it did. */
export function toolLine(name: string, input: unknown): string {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const pick = ['description', 'command', 'file_path', 'path', 'pattern', 'url', 'query', 'prompt', 'skill'].map((k) => i[k]).find((v) => typeof v === 'string' && v.trim()) as string | undefined;
  const what = (pick ?? '').replace(/\s+/g, ' ').trim();
  return what ? `${name}: ${what.length > 100 ? what.slice(0, 100) + '…' : what}` : name;
}

export interface MobileMsg {
  /** 'thinking': a thinking block that carries text (most are signature-only and dropped).
   *  'event': a marker between messages (a compaction boundary), shown as a small centered divider. */
  role: 'user' | 'assistant' | 'tool' | 'thinking' | 'event';
  text: string;
  /** A user turn Will did not type (another agent, Loom, Claude Code): the phone shows it centered with a label. */
  src?: InjectedSrc;
}

/** One transcript record as phone messages. A compaction is a divider; its summary (a long
 *  user turn Claude Code writes for itself) is left out. */
function claudeRecord(line: string, out: MobileMsg[]): void {
  let o: { type?: string; subtype?: string; isMeta?: boolean; isCompactSummary?: boolean; message?: { role?: string; content?: unknown }; attachment?: { type?: string; commandMode?: string; prompt?: unknown } };
  try {
    o = JSON.parse(line);
  } catch {
    return;
  }
  if (o.type === 'system' && o.subtype === 'compact_boundary') {
    out.push({ role: 'event', text: 'Context compacted' });
    return;
  }
  // A message typed while the agent was mid-turn never becomes a user record: Claude Code
  // writes it as a queued_command attachment (task notifications use the same record with
  // another commandMode, and are left out as before).
  const queued = o.type === 'attachment' && o.attachment?.type === 'queued_command' && o.attachment.commandMode === 'prompt';
  const content = queued ? o.attachment!.prompt : o.message?.content;
  if (queued || (o.type === 'user' && o.message?.role === 'user' && !o.isMeta && !o.isCompactSummary)) {
    const t = typeof content === 'string' ? content.trim() : Array.isArray(content) ? content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text.trim()).join('\n').trim() : '';
    if (t) out.push({ role: 'user', ...userTurn(t) });
  } else if (o.type === 'assistant' && o.message?.role === 'assistant') {
    if (typeof content === 'string') {
      if (content.trim()) out.push({ role: 'assistant', text: content.trim() });
      return;
    }
    if (!Array.isArray(content)) return;
    for (const b of content) {
      if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) out.push({ role: 'assistant', text: b.text.trim() });
      else if (b?.type === 'tool_use' && typeof b.name === 'string') out.push({ role: 'tool', text: toolLine(b.name, b.input) });
      else if (b?.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) out.push({ role: 'thinking', text: b.thinking.trim() });
    }
  }
}

// Every message of a Claude transcript, parsed once and then only the bytes appended since (the
// phone polls every few seconds; a long chat is many MB). Keyed by path; a file that shrank or was
// replaced is parsed again. Indexes into msgs are stable while the file only grows, which is what
// lets the phone page back through history.
interface Parsed { size: number; ino: number; offset: number; msgs: MobileMsg[] }
const parsedCache = new Map<string, Parsed>();
const PARSED_MAX = 12;

function claudeMessages(jsonlPath: string): MobileMsg[] {
  let st: fs.Stats;
  try {
    st = fs.statSync(jsonlPath);
  } catch {
    parsedCache.delete(jsonlPath);
    return [];
  }
  let p = parsedCache.get(jsonlPath);
  if (!p || st.size < p.size || st.ino !== p.ino) p = { size: 0, ino: st.ino, offset: 0, msgs: [] };
  if (st.size > p.offset) {
    let fd = -1;
    try {
      fd = fs.openSync(jsonlPath, 'r');
      const buf = Buffer.alloc(st.size - p.offset);
      fs.readSync(fd, buf, 0, buf.length, p.offset);
      // Only whole lines: a record still being written is read on the next poll.
      const end = buf.lastIndexOf(0x0a);
      if (end >= 0) {
        for (const line of buf.subarray(0, end).toString('utf8').split('\n')) if (line.trim()) claudeRecord(line, p.msgs);
        p.offset += end + 1;
      }
    } catch {
      return p.msgs;
    } finally {
      if (fd >= 0) fs.closeSync(fd);
    }
  }
  p.size = st.size;
  parsedCache.delete(jsonlPath);
  parsedCache.set(jsonlPath, p);
  while (parsedCache.size > PARSED_MAX) parsedCache.delete(parsedCache.keys().next().value!);
  return p.msgs;
}

/** Tests: forget parsed transcripts. */
export function resetTranscriptCache(): void {
  parsedCache.clear();
}

/** The last `limit` messages, tool calls as one-liners. Claude transcripts only carry tool calls; Codex uses the shared reader. */
export function mobileTranscript(agent: Agent, jsonlPath: string, limit = 100): MobileMsg[] {
  return transcriptPage(agent, jsonlPath, { limit }).messages;
}

export const PAGE_MAX = 3000;

/**
 * A window of the transcript for the phone. Without `from`, the last `limit` messages. With
 * `from` (an index from an earlier page's start), every message from there to the end, capped
 * at PAGE_MAX: the phone asks for this once it has paged back, so its polls keep the older
 * pages it already shows. start is the first returned message's index; start > 0 means more.
 */
export function transcriptPage(agent: Agent, jsonlPath: string, o: { limit?: number; from?: number } = {}): { messages: MobileMsg[]; start: number; total: number } {
  const all: MobileMsg[] = agent === 'claude' ? claudeMessages(jsonlPath) : readTranscript(agent, jsonlPath, { limit: PAGE_MAX }).map((m) => ({ role: m.role, text: m.text, ...(m.src ? { src: m.src } : {}) }));
  const total = all.length;
  const limit = Math.max(1, Math.min(PAGE_MAX, o.limit ?? 100));
  let start = Math.max(0, total - limit);
  if (o.from !== undefined && Number.isInteger(o.from) && o.from >= 0) start = Math.max(total - PAGE_MAX, Math.min(o.from, start), 0);
  return { messages: all.slice(start), start, total };
}

/* ------------------------------------------------------------------ outbox */

/** Where a draft's conversation lives, for the phone's Open link: the Slack thread, the PR, or
 *  the channel (slack.com/app_redirect opens it in the Slack app). Email drafts have none. */
export function draftUrl(d: Draft): string | undefined {
  if (d.review && !d.messages?.length) return /^[\w.-]+\/[\w.-]+$/.test(d.review.repo) && Number.isInteger(Number(d.review.pr)) ? `https://github.com/${d.review.repo}/pull/${d.review.pr}` : undefined;
  if (d.kind === 'email' || d.email) return d.email?.threadId && /^[0-9a-f]+$/i.test(d.email.threadId) ? `https://mail.google.com/mail/#all/${d.email.threadId}` : undefined;
  if (d.thread_url && /^https:\/\/[\w-]+\.slack\.com\//.test(d.thread_url)) return d.thread_url;
  if (d.channel && /^[CDG][A-Z0-9]+$/.test(d.channel)) return `https://slack.com/app_redirect?channel=${d.channel}`;
  return undefined;
}

/** One place a chat points at, as the phone's More menu lists it. */
export interface ChatLink {
  app: 'slack' | 'gmail' | 'github' | 'link';
  label: string;
  url: string;
  home?: boolean;
}

const shortUrl = (u: string): string => {
  try {
    const x = new URL(u);
    const p = x.pathname + x.search;
    return x.host + (p === '/' ? '' : p);
  } catch {
    return u;
  }
};

/**
 * Everywhere a chat leads: the page it came from, its pull request, the Slack threads it owns, what
 * its drafts answer (thread, email, PR) and the pages it registered for testing. In that order,
 * each URL once, http(s) only.
 */
export function chatLinks(o: { pr?: string; threads?: string[]; drafts?: { app?: string; where?: string; url?: string }[]; tests?: { url: string; label: string; kind: string }[] }): ChatLink[] {
  const out: ChatLink[] = [];
  const seen = new Set<string>();
  const add = (l: ChatLink): void => {
    if (!/^https?:\/\//i.test(l.url) || seen.has(l.url)) return;
    seen.add(l.url);
    out.push(l);
  };
  const tests = o.tests ?? [];
  for (const t of tests) if (t.kind === 'home') add({ app: 'link', label: t.label || shortUrl(t.url), url: t.url, home: true });
  if (o.pr) {
    const m = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/.exec(o.pr);
    add({ app: 'github', label: m ? `${m[1]}#${m[2]}` : 'Pull request', url: o.pr });
  }
  const where = new Map<string, string>();
  for (const d of o.drafts ?? []) if (d.url && d.where && !where.has(d.url)) where.set(d.url, d.where);
  for (const u of o.threads ?? []) add({ app: 'slack', label: where.get(u) ? `Thread in ${where.get(u)}` : 'Slack thread', url: u });
  for (const d of o.drafts ?? []) {
    if (!d.url) continue;
    const app = d.app === 'gmail' || d.app === 'github' ? d.app : 'slack';
    add({ app, label: d.where || (app === 'gmail' ? 'Email' : app === 'github' ? 'Pull request' : 'Slack'), url: d.url });
  }
  for (const t of tests) if (t.kind !== 'home') add({ app: 'link', label: t.label || shortUrl(t.url), url: t.url });
  return out;
}

export function draftKind(d: Draft): 'thread' | 'dm' | 'channel' | 'email' | 'review' {
  if (d.review && !d.messages?.length) return 'review';
  if (d.kind === 'email' || d.email) return 'email';
  if (d.thread_ts || d.thread_url) return 'thread';
  if ((d.label ?? '').startsWith('@') || /^D[A-Z0-9]+$/.test(d.channel)) return 'dm';
  return 'channel';
}

function draftWhere(d: Draft): { where: string; ctx: string } {
  if (d.review && !d.messages?.length) return { where: `${d.review.repo}#${d.review.pr}`, ctx: d.review.title ?? '' };
  if (d.email) return { where: d.email.to.join(', '), ctx: d.email.subject };
  return { where: d.label || d.channel, ctx: d.thread_url ?? '' };
}

/** Which app a draft goes out through: the phone shows its icon. */
export const draftApp = (d: Draft): 'slack' | 'gmail' | 'github' => (d.review && !d.messages?.length ? 'github' : d.kind === 'email' || d.email ? 'gmail' : 'slack');

/**
 * What the phone needs to draw Slack text the way Slack will (src/slackmd.ts): the names
 * behind the user and channel ids, and the characters behind the emoji shortcodes, that
 * these messages mention. Only those, so the whole workspace directory never leaves the Mac.
 */
export function slackCtxFor(texts: string[], dir: { users: Record<string, string>; channels: Record<string, string> } = getDirectory(), emoji: Record<string, string> = EMOJI_MAP) {
  ensureUsers(texts);
  const out = { users: {} as Record<string, string>, channels: {} as Record<string, string>, emoji: {} as Record<string, string> };
  for (const t of texts) {
    for (const m of t.matchAll(/<@([UW][A-Z0-9]+)/g)) if (dir.users[m[1]]) out.users[m[1]] = dir.users[m[1]];
    for (const m of t.matchAll(/<#([CG][A-Z0-9]+)/g)) if (dir.channels[m[1]]) out.channels[m[1]] = dir.channels[m[1]];
    for (const m of t.matchAll(/:([a-z0-9_+-]+):/g)) if (emoji[m[1]]) out.emoji[m[1]] = emoji[m[1]];
  }
  return out;
}

function draftMessages(d: Draft): string[] {
  if (d.messages?.length) return d.messages;
  if (d.email) return [d.email.html ? d.email.body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : d.email.body];
  if (d.review) return [d.review.body, ...d.review.comments.map((c) => `${c.path}: ${c.body}`)].filter(Boolean);
  return [];
}

/** Tests: the Slack directory the outbox reads names from. */
let slackDir: () => { users: Record<string, string>; channels: Record<string, string> } = () => getDirectory();
export function setSlackDirForTests(f: typeof slackDir | null): void {
  slackDir = f ?? (() => getDirectory());
}

export async function outboxPayload(drafts: Draft[], chats: MobileChat[], freshFor?: (d: Draft) => Promise<FreshItem[]>) {
  const names = new Map(chats.map((c) => [c.session_id, c.live.name ?? '']));
  const keys = new Map(chats.map((c) => [c.session_id, `${c.agent}:${c.session_id}`]));
  const rows = await Promise.all(
    drafts.map(async (d) => {
      let items: FreshItem[] = [];
      if (freshFor) {
        try {
          items = await Promise.race([freshFor(d), new Promise<FreshItem[]>((r) => setTimeout(() => r([]), 3000).unref?.())]);
        } catch {
          items = [];
        }
      }
      const { where, ctx } = draftWhere(d);
      const stale = !!d.stale || items.length > 0;
      return {
        id: d.id,
        kind: draftKind(d),
        app: draftApp(d),
        ...(d.email ? { email: { from: d.email.from || (d.email.account ? `${d.email.account} account` : ''), to: d.email.to, cc: d.email.cc ?? [], subject: d.email.subject } } : {}),
        where,
        ctx,
        from: names.get(d.session_id) ?? '',
        from_key: keys.get(d.session_id) ?? '',
        url: draftUrl(d),
        created_at: d.created_at,
        messages: draftMessages(d),
        stale,
        ...(d.hold ? { hold: d.hold.reason } : {}),
        ...(d.stale_reason ? { stale_note: d.stale_reason } : items.length ? { stale_note: `${items.length} new message${items.length === 1 ? '' : 's'} since this was drafted` } : {}),
        ...(items.length ? { new_messages: items.map((i) => ({ who: i.author, text: i.snippet })) } : {}),
      };
    }),
  );
  // Newest first. created_at is local 'YYYY-MM-DDTHH:MM:SS', so string order is time order.
  rows.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
  return { drafts: rows, slack: slackCtxFor(rows.filter((r) => r.app === 'slack').flatMap((r) => r.messages), slackDir()) };
}

/** Outbox list sizes: a closed list returns the newest this many by closed_at. */
export const OUTBOX_HISTORY_MAX = 50;
export type OutboxStatus = 'pending' | 'sent' | 'discarded';
/** The `status` query: absent or unknown-empty is pending; null is a value we do not serve (400). */
export function parseOutboxStatus(v: string | null): OutboxStatus | null {
  if (v === null || v === '' || v === 'pending') return 'pending';
  return v === 'sent' || v === 'discarded' ? v : null;
}

/** Sent or discarded drafts (superseded folds into discarded, labelled), newest closed first, capped. Read-only. */
export function closedPayload(all: Draft[], status: 'sent' | 'discarded', chats: MobileChat[], max = OUTBOX_HISTORY_MAX) {
  const names = new Map(chats.map((c) => [c.session_id, c.live.name ?? '']));
  const keys = new Map(chats.map((c) => [c.session_id, `${c.agent}:${c.session_id}`]));
  const closedAt = (d: Draft): string => d.closed_at || d.sent_at || d.revised_at || d.created_at || '';
  const rows = all
    .filter((d) => (status === 'sent' ? d.status === 'sent' : d.status === 'discarded' || d.status === 'superseded'))
    .sort((a, b) => closedAt(b).localeCompare(closedAt(a)) || b.id.localeCompare(a.id))
    .slice(0, max)
    .map((d) => {
      const { where } = draftWhere(d);
      const text = draftMessages(d).join('\n\n').slice(0, 400);
      return {
        id: d.id,
        kind: draftKind(d),
        app: draftApp(d),
        where,
        text,
        from: names.get(d.session_id) ?? '',
        from_key: keys.get(d.session_id) ?? '',
        created_at: d.created_at,
        closed_at: closedAt(d),
        ...(d.sent_at ? { sent_at: d.sent_at } : {}),
        ...(d.sent_by ? { sent_by: d.sent_by } : {}),
        ...(d.status === 'superseded' ? { label: 'Superseded' } : {}),
        ...(d.permalink && /^https:\/\//.test(d.permalink) ? { permalink: d.permalink } : {}),
      };
    });
  return { status, drafts: rows };
}

/* ------------------------------------------------------------------ handlers */

/** The device the gate already verified; touches last_seen. */
function me(ctx: RouteCtx): Device {
  const d = deviceStore().verify(deviceCookie(ctx.req.headers.cookie));
  if (!d) throw new Error('not paired'); // unreachable: the gate refused it
  deviceStore().touch(d.id);
  return d;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

// A burst limit on POST /m/api/pair across all callers, on top of the code's own 5 tries.
let pairHits: number[] = [];
export const PAIR_RATE = { max: 10, windowMs: 60_000 };
export function resetPairRate(): void {
  pairHits = [];
}

async function pair(ctx: RouteCtx): Promise<void> {
  const now = Date.now();
  pairHits = pairHits.filter((t) => now - t < PAIR_RATE.windowMs);
  if (pairHits.length >= PAIR_RATE.max) return ctx.json(429, { ok: false, detail: 'too many pairing attempts; wait a minute' });
  pairHits.push(now);
  const b = await ctx.body();
  if (!b) return ctx.json(400, { ok: false, detail: 'invalid body' });
  const r = deviceStore().requestPairing(b.code, b.name);
  if (!r.ok) return ctx.json(r.status, { ok: false, detail: r.detail });
  ctx.json(200, { ok: true, pending_id: r.pending_id, claim: r.claim });
}

function pairStatus(ctx: RouteCtx): void {
  const r = deviceStore().pairStatus(ctx.url.searchParams.get('id'), ctx.url.searchParams.get('claim'));
  if (r.state === 'approved' && r.cookie) ctx.res.setHeader('set-cookie', setCookieHeader(r.cookie));
  ctx.json(200, { state: r.state });
}

function getMe(ctx: RouteCtx): void {
  const d = me(ctx);
  ctx.json(200, { device: { id: d.id, name: d.name }, prefs: d.prefs, tailnetHost: tailnetHostNow(), version: buildInfo().version });
}

function sendReply(ctx: RouteCtx, r: UpdateReply): void {
  ctx.json(r.status, r.body);
}
const updateGet = (ctx: RouteCtx): void => { me(ctx); sendReply(ctx, updateStateReply(deps.update())); };
const updateCheck = (ctx: RouteCtx): void => { me(ctx); sendReply(ctx, updateCheckReply(deps.update())); };
const updateApply = (ctx: RouteCtx): void => {
  me(ctx);
  const r = updateApplyReply(deps.update());
  // The restart quits the app a moment after this answer: the phone then polls for the new version.
  sendReply(ctx, r);
};

// Stay awake from the phone (src/stayawake.ts): the same run the Mac's menu bar item starts.
// Nothing here can raise the Mac's password dialog; until the one-time setup has been done
// there, a start answers with what to do.
let awake = { status: () => stayAwakeStatus(), start: (minutes: number) => startStayAwake(minutes, false), stop: () => stopStayAwake(), restore: () => restoreLidSleep(false) };
/** Tests: stand-ins for the stay-awake calls. Returns the previous set. */
export function setAwakeFns(over: Partial<typeof awake>): typeof awake {
  const prev = awake;
  awake = { ...awake, ...over };
  return prev;
}
async function awakeReply(ctx: RouteCtx, extra: Record<string, unknown> = {}): Promise<void> {
  const s = await awake.status();
  ctx.json(200, { ok: true, until: s.run?.until ?? null, now: Date.now(), ready: s.ready, leftover: s.leftover, choices: STAY_AWAKE_CHOICES, ...extra });
}
async function awakeGet(ctx: RouteCtx): Promise<void> {
  me(ctx);
  await awakeReply(ctx);
}
async function awakePost(ctx: RouteCtx): Promise<void> {
  me(ctx);
  const b = await ctx.body();
  if (b?.stop === true) awake.stop();
  else if (b?.restore === true) {
    if (!(await awake.restore())) return ctx.json(409, { ok: false, detail: 'Restore it from the Loom menu bar icon on your Mac.' });
  } else {
    const minutes = Number(b?.minutes);
    if (!STAY_AWAKE_CHOICES.some((c) => c.minutes === minutes)) return ctx.json(400, { ok: false, detail: 'Pick one of the listed times' });
    const r = await awake.start(minutes);
    if (!r.ok) return ctx.json(409, { ok: false, detail: r.detail ?? 'Could not start' });
  }
  await awakeReply(ctx);
}

/** The agents' faces by `agent:session`; an empty map when the table cannot be read. */
function personaTagsSafe(): Map<string, PersonaTag> {
  try {
    return deps.withDb((db) => personaTags(db));
  } catch {
    return new Map();
  }
}

function getSessions(ctx: RouteCtx): void {
  me(ctx);
  // version: the running Loom, so a phone page loaded before an update can offer a reload.
  const chats = deps.chats();
  applyPendingGroups(chats);
  ctx.json(200, { ...sessionsPayload(chats, deps.tail, deps.drafts(), paneTopics(deps.tmux), deps.groups(), Date.now(), personaTagsSafe()), launches: launchRows(chats), launch_pending: launchCount(deps.launch.boards()), orchestrator: orchestratorCard(deps.orchestrator()), version: buildInfo().version });
}

/* ------------------------------------------------------------------ new chat */

/** A group chosen for a chat that has no session id yet, by the pane it launched in. Applied once the chat is live and indexed. */
const pendingGroups = new Map<string, { group: number; until: number }>();
const PENDING_GROUP_MS = 10 * 60_000;

function applyPendingGroups(chats: MobileChat[], now: number = Date.now()): void {
  for (const [pane, p] of pendingGroups) {
    if (now > p.until) { pendingGroups.delete(pane); continue; }
    const c = chats.find((x) => x.live.pane_id === pane && x.session_id);
    if (!c) continue;
    try {
      const r = deps.withDb((db) => setChatGroup(db, c.agent, c.session_id, p.group));
      if (r.ok) logChatGroupMove('phone-launch', c.agent, c.session_id, r);
      // 'unknown session' means the index has not caught up: try again on the next poll.
      if (r.ok) pendingGroups.delete(pane);
    } catch {
      /* try again */
    }
  }
}

/** The launches the phone shows as pending rows. `key` is set once their chat is live, so the phone can open it. */
function launchRows(chats: MobileChat[]) {
  return deps.launches().map((l) => {
    const c = chats.find((x) => x.live.pane_id === l.pane_id && x.session_id);
    return { id: l.id, pane_id: l.pane_id, project: l.project, prompt: l.prompt, status: l.status ?? 'starting', lines: l.status === 'failed' ? (l.lines ?? []).slice(-8) : [], key: c ? sessionKey(c) : '' };
  });
}

/** GET /m/api/new: what the New chat sheet offers. */
function newOptions(ctx: RouteCtx): void {
  me(ctx);
  const projects = deps.projects();
  const def = deps.defaultProject();
  ctx.json(200, { projects, default: def && projects.some((p) => p.path === def) ? def : (projects[0]?.path ?? ''), groups: deps.groups() });
}

/** GET /m/api/personas: the agents the new-chat box can address with `@handle`. */
function getPersonas(ctx: RouteCtx): void {
  me(ctx);
  try {
    ctx.json(200, deps.withDb((db) => listPersonas(db).map((p) => ({ handle: p.handle, name: p.name, area: p.area, avatar_svg: renderAvatarSvg(p.avatar) }))));
  } catch {
    ctx.json(200, []);
  }
}

/** POST /m/api/new {project, prompt, images?, group_id?}: the desktop's New thread. The project must be one Loom lists. */
async function newChat(ctx: RouteCtx): Promise<void> {
  me(ctx);
  const b = (await ctx.body()) ?? {};
  const project = str(b.project);
  if (!deps.projects().some((p) => p.path === project)) return ctx.json(400, { ok: false, detail: 'unknown project' });
  const prompt = str(b.prompt).trim();
  const ids = b.images === undefined ? [] : b.images;
  if (!Array.isArray(ids) || ids.length > 10) return ctx.json(400, { ok: false, detail: 'images must be a list of up to 10 ids' });
  if (prompt.length > 20000) return ctx.json(400, { ok: false, detail: 'prompt is too long' });
  // `@kit ...` or `@blue-vanilla ...` goes through the agents' send path; a name that is neither falls through to an ordinary chat.
  if (prompt.startsWith('@') && !ids.length && deps.personaSend) {
    const r = await deps.personaSend(prompt, project);
    if (!r.unmatched) return ctx.json(r.status, r.body);
  }
  const images: { type: string; data: string; name?: string }[] = [];
  for (const id of ids) {
    const fp = uploadPath(id);
    if (!fp) return ctx.json(400, { ok: false, detail: 'unknown image' });
    const ext = path.extname(fp).slice(1);
    images.push({ type: ext === 'jpg' ? 'image/jpeg' : 'image/' + ext, data: fs.readFileSync(fp).toString('base64'), name: path.basename(fp) });
  }
  if (!prompt && !images.length) return ctx.json(400, { ok: false, detail: 'a prompt is required' });
  let group: number | null = null;
  if (b.group_id !== undefined && b.group_id !== null) {
    if (!Number.isInteger(b.group_id) || !deps.groups().some((g) => g.id === b.group_id)) return ctx.json(400, { ok: false, detail: 'unknown group' });
    group = b.group_id as number;
  }
  let r;
  try {
    r = await deps.start({ project, prompt: prompt ? tagFromPhone(prompt) : prompt, images });
  } catch (e) {
    return ctx.json(500, { ok: false, detail: (e as Error).message });
  }
  if (r.ok && group !== null && r.pane_id) pendingGroups.set(r.pane_id, { group, until: Date.now() + PENDING_GROUP_MS });
  ctx.json(r.ok ? 200 : 409, { ok: r.ok, detail: r.detail, pane_id: r.pane_id ?? '' });
}

/** POST /m/api/new/retry and /dismiss {id}: the desktop's buttons on a launch that never started. */
async function launchAction(ctx: RouteCtx, retry: boolean): Promise<void> {
  me(ctx);
  const id = str((await ctx.body())?.id);
  if (!id) return ctx.json(400, { ok: false, detail: 'id is required' });
  const r = retry ? await deps.retryLaunch(id) : deps.dismissLaunch(id);
  ctx.json(r.status, { ok: r.ok, detail: r.detail });
}

/** One chat: its row, transcript, and its pending drafts (the outbox cards, so the chat screen docks them without a second poll).
 *  live_status is Claude Code's spinner line off the pane (one read-only capture whenever the pane runs
 *  Claude). A spinner on screen is the truest "busy" signal, so it makes the row's group 'working'
 *  even before the board's state catches up (a reply just sent, a chat busy but marked your turn). */
async function getSession(ctx: RouteCtx): Promise<void> {
  me(ctx);
  const key = ctx.url.searchParams.get('key');
  if (typeof key === 'string' && key.startsWith(ARCHIVE_KEY)) return getArchived(ctx, key.slice(ARCHIVE_KEY.length));
  const c = findChat(key);
  if (!c) return ctx.json(404, { ok: false, detail: 'no such live chat' });
  const can = c.agent === 'claude' && isClaudeCommand(paneCommand(c.live.pane_id));
  const mine = deps.drafts().filter((d) => d.session_id === c.session_id);
  const { drafts, slack } = await outboxPayload(mine, deps.chats(), deps.fresh);
  let links: ChatLink[] = [];
  try {
    links = deps.withDb((db) =>
      chatLinks({
        pr: (db.prepare(`SELECT pr_url FROM chats WHERE agent = ? AND session_id = ?`).get(c.agent, c.session_id) as { pr_url?: string } | undefined)?.pr_url ?? '',
        threads: (db.prepare(`SELECT url FROM slack_threads WHERE session_id = ? ORDER BY created_at`).all(c.session_id) as { url: string }[]).map((r) => r.url),
        drafts,
        tests: listTestLinks(db, c.session_id),
      }),
    );
  } catch {
    links = chatLinks({ drafts }); // no database: what the drafts answer is still known
  }
  const live_status = can ? paneLiveStatus(deps.tmux, c.live.pane_id) : null;
  const row = sessionRow(c, deps.tail(c), paneTopics(deps.tmux), mine.length, personaTagsSafe().get(`${c.agent}:${c.session_id}`) ?? null);
  const session = live_status && row.group !== 'working' && !c.parked && !c.saved ? { ...row, group: 'working' as const, tail: '' } : row;
  const fromQ = ctx.url.searchParams.get('from');
  const page = transcriptPage(c.agent, c.jsonl_path, fromQ !== null && /^\d+$/.test(fromQ) ? { from: Number(fromQ) } : {});
  ctx.json(200, { session, messages: page.messages, start: page.start, total: page.total, can_reply: can, drafts, slack, links, live_status });
}

// What this Loom's phones asked to launch, by repo, until the launch is done (launchview.ts launchSessions). In memory: a Loom restart forgets the bundle, and the page falls back to the ship PR's own members.
const launchStarts = new Map<string, LaunchStart>();

/** GET /m/api/launch: what the next launch of each ship repo carries (launchview.ts). A repo whose detail fails is left out. */
async function getLaunch(ctx: RouteCtx): Promise<void> {
  me(ctx);
  const titles: Record<string, string> = {};
  for (const c of deps.chats()) titles[`${c.agent}:${c.session_id}`] = c.title;
  const now = Date.now();
  const repos = await Promise.all(
    deps.launch.boards().map((b) =>
      deps.launch
        .detail(b.repo)
        .then((d): LaunchRepo => {
          const start = launchStarts.get(b.repo) ?? null;
          // The lock comes from the detail (read just now); the ship PRs from the board (refreshed every 15 s).
          const s = launchSessions({ lock: d.lock ? { ...d.lock, batch: new Array(d.lock.batch).fill('') } : null, shipped: b.shipped }, start, titles, now);
          if (start && !s.keep) launchStarts.delete(b.repo);
          return launchRepo(d, s.sessions, s.keep ? start : null);
        })
        .catch(() => null),
    ),
  );
  ctx.json(200, { ok: true, repos: repos.filter((r) => r !== null) });
}

/** POST /m/api/passkey/options {purpose}: a fresh challenge for this phone to register its key ('register') or sign a launch ('launch'), and the key it has, if any. */
async function passkeyOptions(ctx: RouteCtx): Promise<void> {
  const d = me(ctx);
  const b = (await ctx.body()) ?? {};
  const purpose = b.purpose === 'register' ? 'register' : 'launch';
  const rpId = rpIdOf(ctx.req.headers.host);
  const k = passkeyOf(d.id);
  ctx.json(200, { ok: true, challenge: newChallenge(d.id, purpose), rpId, id: k && k.rpId === rpId ? k.id : null });
}

/** POST /m/api/passkey/register: keep the key this phone just made (passkey.ts). */
async function passkeyRegister(ctx: RouteCtx): Promise<void> {
  const d = me(ctx);
  const r = registerPasskey(d.id, rpIdOf(ctx.req.headers.host), (await ctx.body()) ?? {});
  ctx.json(r.ok ? 200 : 400, r);
}

/**
 * POST /m/api/launch/start {repo, assertion}: start the launch session, as the desktop's Ship button
 * does. Always behind Face ID: the assertion must be this phone's key signing a fresh challenge
 * with the user verified. The gate is re-checked against fresh state.
 */
async function postLaunch(ctx: RouteCtx): Promise<void> {
  const dev = me(ctx);
  const b = (await ctx.body()) ?? {};
  const repo = typeof b.repo === 'string' ? b.repo : '';
  if (!deps.launch.boards().some((b) => b.repo === repo)) return ctx.json(404, { ok: false, detail: 'unknown repo' });
  const face = verifyAssertion(dev.id, rpIdOf(ctx.req.headers.host), b.assertion && typeof b.assertion === 'object' ? (b.assertion as Record<string, unknown>) : {});
  if (!face.ok) return ctx.json(403, { ok: false, detail: face.detail });
  try {
    const detail = await deps.launch.detail(repo);
    if (launchStarts.has(repo) && launchRepo(detail, launchSessions({ lock: null, shipped: deps.launch.boards().find((x) => x.repo === repo)?.shipped ?? [] }, launchStarts.get(repo)!, {}, Date.now()).sessions).can === false) {
      return ctx.json(409, { ok: false, detail: 'A launch is already in progress.' });
    }
    const r = deps.launch.start(detail);
    if (!r.ok) return ctx.json(r.status, { ok: false, detail: r.detail });
    const view = launchRepo(detail);
    launchStarts.set(repo, { startedAt: Date.now(), where: r.where, features: view.features.map((f) => ({ key: f.key, name: f.name, files: f.files.length })), files: view.features.flatMap((f) => f.files.map((x) => x.path)) });
    ctx.json(200, { ok: true, where: r.where });
  } catch (e) {
    ctx.json(500, { ok: false, detail: (e as Error).message });
  }
}

/** Three replies written for a chat's last message (suggest.ts); none when the last word is the person's or the chat is not Claude's. */
async function suggestFor(c: MobileChat | undefined): Promise<string[]> {
  if (!c || c.agent !== 'claude') return [];
  const last = transcriptPage(c.agent, c.jsonl_path, { limit: 1 }).messages.at(-1);
  if (!last || last.role !== 'assistant') return [];
  let bin = '';
  try {
    bin = deps.withDb((db) => getSetting(db, 'claude_bin'));
  } catch {
    /* default claude */
  }
  return suggestReplies(last.text, c.title, (p, o) => deps.claude(p, o), modelOpts(bin));
}

/** GET /m/api/suggest?key=: three replies written for the chat's last message; none while it is working or when the last word is the person's. */
async function getSuggest(ctx: RouteCtx): Promise<void> {
  me(ctx);
  ctx.json(200, { ok: true, replies: await suggestFor(findChat(ctx.url.searchParams.get('key'))) });
}

/** The same three replies for the chat in a pane: the desktop's row under its embedded terminal (GET /api/term/suggest). */
export function suggestForPane(paneId: string): Promise<string[]> {
  return suggestFor(lookupChats().find((c) => c.live?.pane_id === paneId));
}

/** A chat that is not on the board, opened from its transcript (found by session id, never by a path from the phone).
 *  A reply resumes it on the Mac (POST /m/api/resume). live_key: the chat is live after all (a search hit
 *  always carries an archive key, and a resumed chat becomes live), so the phone opens that one instead. */
function getArchived(ctx: RouteCtx, sid: string): void {
  let rows: ReturnType<typeof boardRowsFrom> = [];
  try {
    rows = deps.withDb(boardRowsFrom);
  } catch {
    /* no db: the transcript's own first line titles it */
  }
  const a = resolveArchived(sid, rows, deps.projectsRoot);
  if (!a) return ctx.json(404, { ok: false, detail: 'no such archived chat' });
  const fromQ = ctx.url.searchParams.get('from');
  const page = transcriptPage('claude', a.jsonl_path, fromQ !== null && /^\d+$/.test(fromQ) ? { from: Number(fromQ) } : {});
  const session = { key: ARCHIVE_KEY + sid, name: '', topic: a.title, stage: 'implementation', group: 'recent', project: a.project, last_active_at: a.last_active_at, tail: '', pane: '', drafts: 0 };
  const liveChat = lookupChats().find((c) => c.session_id === sid);
  ctx.json(200, { session, messages: page.messages, start: page.start, total: page.total, can_reply: false, can_resume: true, archived: true, drafts: [], live_status: null, ...(liveChat ? { live_key: sessionKey(liveChat) } : {}) });
}

/** GET /m/api/search?q=&smart=0|1: board chats and the find-chat archive; smart asks Haiku which one the words describe. Never fails: a broken step degrades to plain results with a note. */
async function searchChats(ctx: RouteCtx): Promise<void> {
  me(ctx);
  const q = (ctx.url.searchParams.get('q') ?? '').trim().slice(0, 500);
  const smart = ctx.url.searchParams.get('smart') === '1';
  let bin = '';
  try {
    bin = deps.withDb((db) => getSetting(db, 'claude_bin'));
  } catch {
    /* default claude */
  }
  const r = await runSearch(q, smart, {
    boardRows: () => deps.withDb(boardRowsFrom),
    archive: (x) => deps.archive(x),
    claude: (p, o) => deps.claude(p, o),
    claudeOpts: modelOpts(bin),
  });
  ctx.json(200, r);
}

/** Reply and interrupt: the chat must be live and its pane running Claude right now. */
function claudePane(ctx: RouteCtx, key: unknown): MobileChat | null {
  const c = findChat(key);
  if (!c) {
    ctx.json(409, { ok: false, detail: 'chat is not live' });
    return null;
  }
  if (c.agent !== 'claude' || !isClaudeCommand(paneCommand(c.live.pane_id))) {
    ctx.json(403, { ok: false, detail: 'that pane is not running Claude' });
    return null;
  }
  return c;
}

/* ------------------------------------------------------------------ photo uploads */

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const UPLOAD_TTL_MS = 7 * 24 * 3600 * 1000;
const IMAGE_ID = /^[0-9a-f]{32}$/;

/** The image type by its first bytes, never by the header; null when it is not one we take. */
export function sniffImage(b: Buffer): string | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString('latin1'))) return 'gif';
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (b.length >= 12 && b.subarray(4, 8).toString('latin1') === 'ftyp' && /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(b.subarray(8, 12).toString('latin1'))) return 'heic';
  return null;
}

/** Same escaping as the terminal drop (src/termdrop.ts): backslash everything outside a safe set; quote if it has a control char. */
export function shellEscapePath(p: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(p)) return "'" + p.replace(/'/g, "'\\''") + "'";
  return p.replace(/[^A-Za-z0-9_\-.,:+@%/=~]/g, '\\$&');
}

function pruneUploads(dir: string): void {
  try {
    const cutoff = Date.now() - UPLOAD_TTL_MS;
    for (const f of fs.readdirSync(dir)) {
      const fp = path.join(dir, f);
      try {
        if (fs.statSync(fp).mtimeMs < cutoff) fs.unlinkSync(fp);
      } catch {
        /* raced with another prune */
      }
    }
  } catch {
    /* no dir yet */
  }
}

/** The saved file for an upload id, or null when the id is malformed or the file is gone. */
function uploadPath(id: unknown): string | null {
  if (typeof id !== 'string' || !IMAGE_ID.test(id)) return null;
  const dir = deps.uploadsDir();
  for (const ext of ['jpg', 'png', 'gif', 'webp', 'heic']) {
    const fp = path.join(dir, id + '.' + ext);
    if (fs.existsSync(fp)) return fp;
  }
  return null;
}

/** POST /m/api/image: the raw image bytes as the body. Saved under the uploads dir; the reply names it by id. */
async function uploadImage(ctx: RouteCtx): Promise<void> {
  me(ctx);
  const chunks: Buffer[] = [];
  let size = 0;
  let over = false;
  await new Promise<void>((resolve) => {
    ctx.req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_IMAGE_BYTES) over = true;
      else chunks.push(c);
    });
    ctx.req.on('end', () => resolve());
    ctx.req.on('error', () => resolve());
  });
  if (over) return ctx.json(413, { ok: false, detail: 'image is too large (12 MB max)' });
  const buf = Buffer.concat(chunks);
  const ext = sniffImage(buf);
  if (!ext) return ctx.json(415, { ok: false, detail: 'not a supported image (jpeg, png, heic, webp, gif)' });
  const dir = deps.uploadsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  pruneUploads(dir);
  const id = randomBytes(16).toString('hex');
  fs.writeFileSync(path.join(dir, id + '.' + ext), buf, { mode: 0o600 });
  ctx.json(200, { ok: true, id });
}

/**
 * Everything typed on the phone reaches the agent tagged, so it knows Will is
 * away from the Mac: nothing it opens there (an AWS sign-in tab, a browser)
 * reaches him, and replies should be short with tappable links. The agent's own
 * rules say what to do with it. A slash command or `!` shell escape is passed
 * through untouched, because a prefix would stop it being one.
 */
export const MOBILE_TAG = '[mobile]';
export const VOICE_TAG = '[voice]';
export function tagFromPhone(text: string, voice = false): string {
  if (text.startsWith('/') || text.startsWith('!')) return text;
  const tag = voice ? `${MOBILE_TAG} ${VOICE_TAG}` : MOBILE_TAG;
  return text ? `${tag} ${text}` : tag;
}

/** The text and photos of a reply from the phone, as the one line typed into Claude; null once a 400 has been sent. */
async function replyText(ctx: RouteCtx): Promise<{ key: unknown; text: string } | null> {
  const b = await ctx.body();
  let text = str(b?.text).trim();
  const ids = b?.images === undefined ? [] : b.images;
  const bad = (detail: string): null => {
    ctx.json(400, { ok: false, detail });
    return null;
  };
  if (!Array.isArray(ids) || ids.length > 10) return bad('images must be a list of up to 10 ids');
  const paths: string[] = [];
  for (const id of ids) {
    const fp = uploadPath(id);
    if (!fp) return bad('unknown image');
    paths.push(fp);
  }
  if (!text && !paths.length) return bad('text is required');
  if (text.length > 8000) return bad('text is too long');
  const command = text.startsWith('/') || text.startsWith('!');
  if (paths.length) text = (paths.map(shellEscapePath).join(' ') + ' ' + text).trim();
  if (!command) text = tagFromPhone(text, b?.voice === true);
  return { key: b?.key, text };
}

async function reply(ctx: RouteCtx): Promise<void> {
  me(ctx);
  const m = await replyText(ctx);
  if (!m) return;
  const c = claudePane(ctx, m.key);
  if (!c) return;
  const r = deps.send(c.live.pane_id, m.text, c.agent);
  ctx.json(r.ok ? 200 : 500, r);
}

/** POST /m/api/resume: a reply to a chat opened from search. The Mac resumes it with the reply as its first turn. */
async function resumeChat(ctx: RouteCtx): Promise<void> {
  me(ctx);
  const m = await replyText(ctx);
  if (!m) return;
  const sid = typeof m.key === 'string' && m.key.startsWith(ARCHIVE_KEY) ? m.key.slice(ARCHIVE_KEY.length) : '';
  const a = sid ? resolveArchived(sid, [], deps.projectsRoot) : null;
  if (!a) return ctx.json(404, { ok: false, detail: 'no such archived chat' });
  const r = await deps.resume(sid, m.text, a.project_dir);
  ctx.json(r.ok ? 200 : 409, r);
}

/** POST /m/api/close: end the chat's agent like the desktop's Close. The session stays resumable. */
async function closeChat(ctx: RouteCtx): Promise<void> {
  me(ctx);
  const b = await ctx.body();
  const c = findChat(b?.key);
  if (!c) return ctx.json(409, { ok: false, detail: 'chat is not live' });
  if (!isAgentCommand(c.agent, paneCommand(c.live.pane_id))) return ctx.json(403, { ok: false, detail: 'that pane is not running Claude or Codex' });
  const r = await deps.close(c.live.pane_id, c.agent);
  ctx.json(r.ok ? 200 : 500, r);
}

async function interrupt(ctx: RouteCtx): Promise<void> {
  me(ctx);
  const b = await ctx.body();
  const c = claudePane(ctx, b?.key);
  if (!c) return;
  try {
    deps.tmux(['send-keys', '-t', c.live.pane_id, 'Escape']);
    ctx.json(200, { ok: true, detail: 'interrupted' });
  } catch (e) {
    ctx.json(500, { ok: false, detail: 'send-keys failed: ' + (e as Error).message });
  }
}


/* ------------------------------------------------------------------ orchestrator items */

export interface ItemRow {
  id: number;
  kind: OrchItem['kind'];
  title: string;
  why: string;
  who: string;
  /** What the row jumps to: a chat on the board (key), a link (url), or nothing. */
  jump: { type: 'chat'; key: string } | { type: 'link'; url: string; label: string } | null;
  updated_at: number;
}

/** The orchestrator's rail as the phone lists it: open needs_you, blocked and moving, then what closed today. */
export function itemsPayload(items: OrchItem[], chats: MobileChat[]) {
  const jumpOf = (i: OrchItem): ItemRow['jump'] => {
    if (!i.ref_id) return null;
    if (i.ref_type === 'chat') {
      const c = chats.find((x) => sessionKey(x) === i.ref_id || x.session_id === i.ref_id);
      return c ? { type: 'chat', key: sessionKey(c) } : null;
    }
    if ((i.ref_type === 'pr' || i.ref_type === 'slack') && /^https:\/\//.test(i.ref_id)) return { type: 'link', url: i.ref_id, label: i.ref_type === 'pr' ? 'PR' : 'Slack' };
    return null;
  };
  const row = (i: OrchItem): ItemRow => ({ id: i.id, kind: i.kind, title: i.title, why: i.why, who: i.who, jump: jumpOf(i), updated_at: i.updated_at });
  const open = items.filter((i) => !i.resolved_at && i.kind !== 'done');
  const by = (k: OrchItem['kind']) => open.filter((i) => i.kind === k).map(row);
  const done = items.filter((i) => i.resolved_at || i.kind === 'done').sort((a, b) => b.updated_at - a.updated_at).map(row);
  return { needs_you: by('needs_you'), blocked: by('blocked'), moving: by('moving'), done };
}

async function getItems(ctx: RouteCtx): Promise<void> {
  me(ctx);
  const items = deps.withDb((db) => listItems(db, startOfDay(Date.now())));
  ctx.json(200, { ok: true, ...itemsPayload(items, lookupChats()) });
}

async function resolveItemRoute(ctx: RouteCtx): Promise<void> {
  me(ctx);
  const id = Number((await ctx.body())?.id);
  if (!Number.isInteger(id)) return ctx.json(400, { ok: false, detail: 'id is required' });
  const item = deps.withDb((db) => resolveItem(db, id, Date.now()));
  ctx.json(item ? 200 : 404, item ? { ok: true } : { ok: false, detail: 'no open item' });
}

/** `?session=<agent>:<session id>` narrows the outbox to one chat's drafts. */
export const SESSION_KEY_RE = /^[a-z][a-z0-9-]{0,31}:[A-Za-z0-9._-]{1,128}$/;

async function getOutbox(ctx: RouteCtx): Promise<void> {
  me(ctx);
  const want = ctx.url.searchParams.get('session');
  if (want !== null && !SESSION_KEY_RE.test(want)) return ctx.json(400, { ok: false, detail: 'bad session key' });
  const status = parseOutboxStatus(ctx.url.searchParams.get('status'));
  if (status === null) return ctx.json(400, { ok: false, detail: 'bad status' });
  if (status !== 'pending') return ctx.json(200, closedPayload(deps.allDrafts(), status, deps.chats()));
  const sid = want === null ? null : want.slice(want.indexOf(':') + 1);
  const drafts = deps.drafts().filter((d) => sid === null || d.session_id === sid);
  ctx.json(200, await outboxPayload(drafts, deps.chats(), deps.fresh));
}

async function outboxSend(ctx: RouteCtx): Promise<void> {
  me(ctx);
  const b = await ctx.body();
  if (!b) return ctx.json(400, { ok: false, detail: 'invalid body' });
  // The phone's ack_stale is the desktop's "Post anyway": it acknowledges every new message the sheet showed.
  const body: Record<string, unknown> = { id: b.id, messages: b.messages, after: b.after ?? 'none' };
  if (b.ack_stale === true) Object.assign(body, { ack_stale: true, ack_fresh: true });
  const r = await deps.outboxSend(body);
  ctx.json(r.status, r.body);
}

async function outboxDiscard(ctx: RouteCtx): Promise<void> {
  me(ctx);
  const id = str((await ctx.body())?.id);
  if (!id) return ctx.json(400, { ok: false, detail: 'id is required' });
  const r = await deps.outboxDiscard(id);
  ctx.json(r.status, r.body);
}

async function outboxRedraft(ctx: RouteCtx): Promise<void> {
  me(ctx);
  const id = str((await ctx.body())?.id);
  if (!id) return ctx.json(400, { ok: false, detail: 'id is required' });
  const r = await deps.outboxRedraft(id);
  ctx.json(r.status, r.body);
}

/* ------------------------------------------------------------------ groups */

// The desktop sidebar's group moves (src/routes/groups.ts), through the same chatgroups.ts
// calls. The reply carries the group list, like the desktop's.
function groupReply(ctx: RouteCtx, db: Database.Database, r: GroupResult<object>): void {
  if (!r.ok) return ctx.json(r.code, { ok: false, detail: r.detail });
  ctx.json(200, { ...r, groups: listGroups(db).map((g) => ({ id: g.id, name: g.name })) });
}

/** POST /m/api/groups/move {key: '<agent>:<session>', group_id: number | null}. */
async function moveToGroup(ctx: RouteCtx): Promise<void> {
  me(ctx);
  const b = (await ctx.body()) ?? {};
  const key = str(b.key);
  if (!SESSION_KEY_RE.test(key)) return ctx.json(400, { ok: false, detail: 'bad session key' });
  const agent = key.slice(0, key.indexOf(':'));
  if (agent !== 'claude' && agent !== 'codex') return ctx.json(400, { ok: false, detail: 'unknown agent' });
  const gid = b.group_id ?? null;
  if (gid !== null && !Number.isInteger(gid)) return ctx.json(400, { ok: false, detail: 'group_id must be a group id or null' });
  const sid = key.slice(key.indexOf(':') + 1);
  // A chat started a moment ago is live on the phone's list before it is indexed: file it anyway,
  // as the desktop does (membership is keyed by id alone).
  deps.withDb((db) => {
    const r = setChatGroup(db, agent, sid, gid, { allowUnindexed: true });
    logChatGroupMove('phone', agent, sid, r);
    groupReply(ctx, db, r);
  });
}

/** POST /m/api/groups/order {ids}: every group id once, in the new order. */
async function orderGroups(ctx: RouteCtx): Promise<void> {
  me(ctx);
  const b = (await ctx.body()) ?? {};
  deps.withDb((db) => groupReply(ctx, db, reorderGroups(db, b.ids)));
}

function getPrefs(ctx: RouteCtx): void {
  ctx.json(200, { prefs: me(ctx).prefs });
}

async function putPrefs(ctx: RouteCtx): Promise<void> {
  const d = me(ctx);
  const b = await ctx.body();
  if (!b) return ctx.json(400, { ok: false, detail: 'invalid body' });
  ctx.json(200, { prefs: deviceStore().setPrefs(d.id, b) });
}

function getDevices(ctx: RouteCtx): void {
  const d = me(ctx);
  ctx.json(200, { devices: deviceStore().devices().map((x) => ({ id: x.id, name: x.name, created_at: x.created_at, last_seen_at: x.last_seen_at, this: x.id === d.id })) });
}

async function revokeDevice(ctx: RouteCtx): Promise<void> {
  const d = me(ctx);
  const id = str((await ctx.body())?.id);
  if (!deviceStore().revoke(id)) return ctx.json(404, { ok: false, detail: 'no such device' });
  if (id === d.id) ctx.res.setHeader('set-cookie', clearCookieHeader());
  ctx.json(200, { ok: true });
}

function pushKey(ctx: RouteCtx): void {
  me(ctx);
  ctx.json(200, { publicKey: loadVapidKeys().publicKey });
}

async function pushSubscribe(ctx: RouteCtx): Promise<void> {
  const d = me(ctx);
  const sub = validSubscription((await ctx.body())?.subscription);
  if (!sub) return ctx.json(400, { ok: false, detail: 'not a push subscription from a known push service' });
  deviceStore().setPush(d.id, sub);
  ctx.json(200, { ok: true });
}

async function pushUnsubscribe(ctx: RouteCtx): Promise<void> {
  const d = me(ctx);
  await ctx.body();
  deviceStore().setPush(d.id, null);
  ctx.json(200, { ok: true });
}

// Conversation mode (src/mobile/voice.ts) reads the same live chats and panes. Closures, so
// server.ts's later setMobileDeps reaches it too.
setVoiceDeps({
  chats: () => lookupChats(),
  tmux: (args) => deps.tmux(args),
  messages: (c) => mobileTranscript(c.agent, c.jsonl_path, 200).filter((m) => m.role !== 'thinking' && m.role !== 'event'),
  canReply: (c) => c.agent === 'claude' && isClaudeCommand(paneCommand(c.live.pane_id)),
});

const dv = (method: RouteDef['method'], path: string, handler: RouteDef['handler']): RouteDef => ({ method, path, kind: 'device', handler });

/** Every /m/api route. Kept out of ROUTES: the gate judges these with requireDevice, never requireWrite. */
export const MOBILE_ROUTES: RouteDef[] = [
  { method: 'POST', path: '/m/api/pair', kind: 'device-open', handler: pair },
  { method: 'GET', path: '/m/api/pair/status', kind: 'device-open', handler: pairStatus },
  dv('GET', '/m/api/me', getMe),
  dv('GET', '/m/api/sessions', getSessions),
  dv('GET', '/m/api/session', getSession),
  dv('GET', '/m/api/suggest', getSuggest),
  dv('GET', '/m/api/launch', getLaunch),
  dv('POST', '/m/api/launch/start', postLaunch),
  dv('POST', '/m/api/passkey/options', passkeyOptions),
  dv('POST', '/m/api/passkey/register', passkeyRegister),
  dv('GET', '/m/api/search', searchChats),
  dv('POST', '/m/api/reply', reply),
  dv('POST', '/m/api/resume', resumeChat),
  dv('POST', '/m/api/image', uploadImage),
  dv('POST', '/m/api/interrupt', interrupt),
  dv('POST', '/m/api/close', closeChat),
  dv('GET', '/m/api/new', newOptions),
  dv('GET', '/m/api/personas', getPersonas),
  dv('POST', '/m/api/new', newChat),
  dv('POST', '/m/api/new/retry', (ctx) => launchAction(ctx, true)),
  dv('POST', '/m/api/new/dismiss', (ctx) => launchAction(ctx, false)),
  dv('GET', '/m/api/outbox', getOutbox),
  dv('GET', '/m/api/items', getItems),
  dv('POST', '/m/api/items/resolve', resolveItemRoute),
  dv('POST', '/m/api/outbox/send', outboxSend),
  dv('POST', '/m/api/outbox/discard', outboxDiscard),
  dv('POST', '/m/api/outbox/redraft', outboxRedraft),
  dv('POST', '/m/api/groups/move', moveToGroup),
  dv('POST', '/m/api/groups/order', orderGroups),
  dv('GET', '/m/api/update', updateGet),
  dv('POST', '/m/api/update/check', updateCheck),
  dv('POST', '/m/api/update/apply', updateApply),
  dv('GET', '/m/api/awake', awakeGet),
  dv('POST', '/m/api/awake', awakePost),
  dv('GET', '/m/api/prefs', getPrefs),
  dv('PUT', '/m/api/prefs', putPrefs),
  dv('GET', '/m/api/devices', getDevices),
  dv('POST', '/m/api/devices/revoke', revokeDevice),
  dv('GET', '/m/api/push/key', pushKey),
  dv('POST', '/m/api/push/subscribe', pushSubscribe),
  dv('POST', '/m/api/push/unsubscribe', pushUnsubscribe),
  ...VOICE_ROUTES,
];

/* ------------------------------------------------------------------ static + headers */

export const MOBILE_CSP = "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'";

/** Every /m/ response: no framing, no referrer, no sniffing, the CSP. */
export function setMobileHeaders(res: http.ServerResponse): void {
  res.setHeader('content-security-policy', MOBILE_CSP);
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('x-content-type-options', 'nosniff');
}

/** GET /m/...: the PWA's files (src/mobile/web.ts), or a 404. */
export function serveMobileStatic(req: http.IncomingMessage, res: http.ServerResponse, url: URL): void {
  req.resume();
  if (url.pathname === '/m') {
    res.writeHead(301, { location: '/m/' });
    return void res.end();
  }
  if (url.pathname.startsWith('/m/api/')) {
    res.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return void res.end(JSON.stringify({ ok: false, detail: 'not found' }));
  }
  const f = mobileFile(url.pathname);
  if (!f) {
    res.writeHead(404, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
    return void res.end('not found');
  }
  const headers: Record<string, string> = { 'content-type': f.type };
  headers['cache-control'] = /^image\//.test(f.type) ? 'max-age=86400' : 'no-store';
  if (url.pathname === '/m/sw.js') headers['service-worker-allowed'] = '/m/';
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : f.body);
}
