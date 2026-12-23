import type Database from 'better-sqlite3';
import type { Agent } from './types.ts';
import { agentSessionKey, psTable, psTableAsync } from './placements.ts';
import { explainTmuxFailure, ptyRefusal, ptyUsage } from './ptys.ts';
import { CHAT_TERM_SESSION, tmux as runTmux, tmuxAsync } from './tmux.ts';

// Terminals attached to a chat: plain shells that open in the chat's directory, sit beside it as
// tabs, and live as long as it does.
//
// Each one is its own window in one hidden tmux session (CHAT_TERM_SESSION), never a split of the
// chat's pane, so the chat's own window is never resized or rearranged. That session carries no
// `loom-` prefix on purpose: pane naming, lane compaction and the layout snapshot all walk the
// prefixed sessions, and none of them should treat these shells as workers. What a crash would
// lose is kept here instead, in `chat_terminals`: which chat owns the terminal, its directory, and
// the last command it was seen running.
//
// A row is OPEN (pane_id set) or PARKED (pane_id ''). Parked terminals come back when their chat
// runs again: a shell in the same directory with the last command typed in but NOT run, so a
// resume never starts a server or repeats a migration by itself.

export type Tmux = (args: string[]) => string;

export interface TermRow {
  id: number;
  agent: Agent;
  session_id: string;
  pane_id: string; // '' = parked
  server_pid: string; // the tmux server pane_id belongs to; pane ids restart with each server
  chat_pane: string; // the chat's own pane when last seen running
  cwd: string;
  command: string; // the last thing it was seen running; kept once it is back at a prompt
  parked_at: number;
}

export interface TermPane {
  pane_id: string;
  term_id: number;
  cwd: string;
  running: boolean;
  command: string;
}

export interface ChatTerm {
  id: number;
  pane: string;
  name: string;
  running: boolean;
}

/** A chat gone this long outside Loom's own Close takes its idle terminals with it. */
export const GONE_GRACE_MS = 2 * 60_000;
/** A just-closed chat can read as live for a moment; its terminals must not bounce back. */
export const REOPEN_AFTER_MS = 15_000;

const SEP = '~|LOOM|~';
const PANE_FORMAT = ['#{pane_id}', '#{@loom_term}', '#{pane_pid}', '#{pane_current_command}', '#{b:default-shell}', '#{pane_current_path}'].join(SEP);
const LIST_ARGS = ['list-panes', '-s', '-t', `=${CHAT_TERM_SESSION}:`, '-F', PANE_FORMAT];
const SHELL = /^-?(zsh|bash|fish|sh)$/;
const base = (p: string): string => p.slice(p.lastIndexOf('/') + 1);

/* ------------------------------------------------------- what a pane is running */

/**
 * A `ps` command line as the person would have typed it: `node /opt/x/bin/yarn dev` -> `yarn dev`.
 * Only a script in a bin directory loses its path; `node scripts/seed.js` stays whole. Control
 * characters go, since this text is typed back into a shell, where a newline would run it.
 */
export function typedCommand(ps: string): string {
  // eslint-disable-next-line no-control-regex
  const words = ps.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().split(/ +/);
  if (/^(node|python[\d.]*|ruby|bash|zsh|sh)$/.test(base(words[0] ?? '')) && /\/\.?bin\/[^/]+$/.test(words[1] ?? '')) {
    words.shift();
    words[0] = base(words[0]).replace(/\.(c|m)?js$/, '');
  } else if (words[0]?.startsWith('/')) words[0] = base(words[0]);
  return words.join(' ').slice(0, 500);
}

/** The process under the pane's shell that tmux says is in front, as typed; else tmux's own name for it. */
export function foregroundOf(ps: string, panePid: string, current: string): string {
  const kids = new Map<string, { pid: string; cmd: string }[]>();
  for (const line of ps.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (m) (kids.get(m[2]) ?? kids.set(m[2], []).get(m[2])!).push({ pid: m[1], cmd: m[3] });
  }
  const queue = [...(kids.get(panePid) ?? [])];
  for (let p = queue.shift(); p; p = queue.shift()) {
    const exe = base(p.cmd.split(' ')[0]);
    // Claude Code's process title is its version number.
    if (exe === current || (/^\d+\.\d+\.\d+/.test(current) && exe === 'claude')) return typedCommand(p.cmd);
    queue.push(...(kids.get(p.pid) ?? []));
  }
  return current;
}

export function parseTermPanes(out: string, ps: string): TermPane[] {
  return out.split('\n').filter(Boolean).flatMap((l) => {
    const [pane_id, term = '', pid = '', current = '', shell = '', ...cwd] = l.split(SEP);
    const term_id = Number(term);
    if (!term_id) return []; // not one of ours: never listed, never killed
    const atPrompt = SHELL.test(current) && current.replace(/^-/, '') === (shell || current.replace(/^-/, ''));
    return [{ pane_id, term_id, cwd: cwd.join(SEP), running: !atPrompt, command: atPrompt ? '' : foregroundOf(ps, pid, current) }];
  });
}

const noSession = (e: unknown): boolean => /can't find|no server|error connecting/i.test(String((e as Error)?.message) + String((e as { stderr?: unknown })?.stderr ?? ''));

/** The terminals' panes now. An absent session is no panes; any other failure throws, so nothing is judged on a bad read. */
export function readTermPanes(tmux: Tmux, ps: () => string = psTable): TermPane[] {
  let out: string;
  try {
    out = tmux(LIST_ARGS);
  } catch (e) {
    if (noSession(e)) return [];
    throw e;
  }
  return out.trim() ? parseTermPanes(out, ps()) : [];
}

async function readTermPanesAsync(): Promise<TermPane[]> {
  let out: string;
  try {
    out = await tmuxAsync(LIST_ARGS);
  } catch (e) {
    if (noSession(e)) return [];
    throw e;
  }
  return out.trim() ? parseTermPanes(out, await psTableAsync()) : [];
}

/**
 * The running tmux server's pid, never from the shared memo (up to a minute old): right after a
 * crash the memo still names the dead server, and every terminal would read as closed by hand.
 */
const serverPid = (tmux: Tmux): string => {
  try {
    return tmux(['display-message', '-p', '#{pid}']).trim();
  } catch {
    return '';
  }
};

/* ------------------------------------------------------------------ rows */

export const termRows = (db: Database.Database): TermRow[] => db.prepare(`SELECT * FROM chat_terminals ORDER BY id`).all() as TermRow[];
const rowsOf = (db: Database.Database, agent: string, sid: string): TermRow[] =>
  db.prepare(`SELECT * FROM chat_terminals WHERE agent = ? AND session_id = ? ORDER BY id`).all(agent, sid) as TermRow[];
const setPane = (db: Database.Database, id: number, pane: string, server: string): void => {
  db.prepare(`UPDATE chat_terminals SET pane_id = ?, server_pid = ? WHERE id = ?`).run(pane, server, id);
};
const park = (db: Database.Database, id: number, now: number): void => {
  db.prepare(`UPDATE chat_terminals SET pane_id = '', server_pid = '', parked_at = ? WHERE id = ?`).run(now, id);
};
const drop = (db: Database.Database, id: number): void => {
  db.prepare(`DELETE FROM chat_terminals WHERE id = ?`).run(id);
};

/* ---------------------------------------------------------------- windows */

function newWindow(tmux: Tmux, id: number, cwd: string): string {
  const tail = ['-c', cwd, '-P', '-F', '#{pane_id}'];
  let pane: string;
  try {
    pane = tmux(['new-window', '-d', '-t', `=${CHAT_TERM_SESSION}:`, ...tail]).trim();
  } catch (e) {
    if (!noSession(e)) throw e;
    pane = tmux(['new-session', '-d', '-s', CHAT_TERM_SESSION, '-x', '200', '-y', '50', ...tail]).trim();
  }
  tmux(['set-option', '-p', '-t', pane, '@loom_term', String(id)]);
  try {
    tmux(['set-option', '-w', '-t', pane, 'pane-border-status', 'off']);
  } catch {
    /* cosmetic */
  }
  return pane;
}

/** Kill a terminal's pane, only while it still carries that terminal's mark. */
function killTerm(tmux: Tmux, panes: TermPane[], row: TermRow): void {
  const p = panes.find((x) => x.term_id === row.id && x.pane_id === row.pane_id);
  if (p) tmux(['kill-pane', '-t', p.pane_id]);
}

/* ---------------------------------------------------------------- actions */

export type OpenResult = { ok: true; id: number } | { ok: false; detail: string };

export function openChatTerm(
  db: Database.Database,
  chat: { agent: Agent; session_id: string; pane_id: string; cwd: string },
  deps: { tmux?: Tmux; server?: () => string; refusal?: () => string | null } = {},
): OpenResult {
  const tmux = deps.tmux ?? ((a) => runTmux(a));
  const short = (deps.refusal ?? (() => ptyRefusal(ptyUsage())))();
  if (short) return { ok: false, detail: short };
  const id = Number(
    db.prepare(`INSERT INTO chat_terminals (agent, session_id, chat_pane, cwd) VALUES (?, ?, ?, ?)`).run(chat.agent, chat.session_id, chat.pane_id, chat.cwd).lastInsertRowid,
  );
  try {
    setPane(db, id, newWindow(tmux, id, chat.cwd), (deps.server ?? (() => serverPid(tmux)))());
    return { ok: true, id };
  } catch (e) {
    drop(db, id);
    return { ok: false, detail: explainTmuxFailure((e as Error).message) };
  }
}

export type CloseResult = { ok: true } | { ok: false; code: 404 | 409; detail: string; running?: string[] };

/** Close one terminal for good. One with something running needs `stop`. */
export function closeChatTerm(db: Database.Database, id: number, stop: boolean, deps: { tmux?: Tmux; panes?: () => TermPane[] } = {}): CloseResult {
  const tmux = deps.tmux ?? ((a) => runTmux(a));
  const row = db.prepare(`SELECT * FROM chat_terminals WHERE id = ?`).get(id) as TermRow | undefined;
  if (!row) return { ok: false, code: 404, detail: 'That terminal is already gone.' };
  const panes = (deps.panes ?? (() => readTermPanes(tmux)))();
  const p = panes.find((x) => x.term_id === id && x.pane_id === row.pane_id);
  if (p?.running && !stop) return { ok: false, code: 409, detail: `${p.command} is still running.`, running: [p.command] };
  killTerm(tmux, panes, row);
  drop(db, id);
  return { ok: true };
}

/* ------------------------------------------------ for the chat's own agent */

// What an agent may do from `loom term` (src/routes/chatterms.ts). It names its own chat, and an
// id outside that chat is not found, so one chat never types into another's terminals.

export type ActResult = { ok: true; screen?: string; running?: boolean } | { ok: false; code: 400 | 404 | 409; detail: string };
type ActDeps = { tmux?: Tmux; panes?: () => TermPane[] };

const KEY = /^(C-[a-z]|Enter|Escape|Tab|BTab|Space|BSpace|Up|Down|Left|Right|PageUp|PageDown|[!-~])$/;
export const MAX_COMMAND = 4000;

/** Why this text cannot go on a command line, or null. A newline would run whatever came before it. */
export function commandRefusal(text: unknown): string | null {
  if (typeof text !== 'string' || !text.trim()) return 'Give a command.';
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(text)) return 'The command must be a single line, with no tabs or control characters.';
  return text.length > MAX_COMMAND ? `The command is longer than ${MAX_COMMAND} characters.` : null;
}

function ownPane(db: Database.Database, chat: { agent: string; session_id: string }, id: number, deps: ActDeps): { pane: TermPane; tmux: Tmux } | Extract<ActResult, { ok: false }> {
  const tmux = deps.tmux ?? ((a) => runTmux(a));
  const row = rowsOf(db, chat.agent, chat.session_id).find((r) => r.id === id);
  if (!row) return { ok: false, code: 404, detail: `This chat has no terminal ${id}. See: loom term list` };
  const pane = row.pane_id ? (deps.panes ?? (() => readTermPanes(tmux)))().find((p) => p.term_id === id && p.pane_id === row.pane_id) : undefined;
  return pane ? { pane, tmux } : { ok: false, code: 409, detail: `Terminal ${id} is not open right now.` };
}

/** Put a command on the prompt, and press Enter when `run`. Refused while something runs: the text would go to that program. */
export function typeCommand(db: Database.Database, chat: { agent: string; session_id: string }, id: number, text: unknown, run: boolean, deps: ActDeps = {}): ActResult {
  const bad = commandRefusal(text);
  if (bad) return { ok: false, code: 400, detail: bad };
  const t = ownPane(db, chat, id, deps);
  if ('ok' in t) return t;
  if (t.pane.running) return { ok: false, code: 409, detail: `Terminal ${id} is running ${t.pane.command}. Stop it (loom term keys ${id} C-c) or open another.` };
  const send = (...a: string[]) => t.tmux(['send-keys', '-t', t.pane.pane_id, ...a]);
  // A resumed terminal has its last command sitting on the prompt: replace it rather than add to it.
  send('C-e', 'C-u');
  send('-l', '--', text as string);
  if (run) send('Enter');
  return { ok: true };
}

/** Type into a terminal opened a moment ago. The shell reads it once it is up, so there is no prompt to check or clear. */
export function typeIntoNew(db: Database.Database, id: number, text: string, run: boolean, tmux: Tmux = (a) => runTmux(a)): void {
  const row = db.prepare(`SELECT * FROM chat_terminals WHERE id = ?`).get(id) as TermRow;
  tmux(['send-keys', '-t', row.pane_id, '-l', '--', text]);
  if (run) tmux(['send-keys', '-t', row.pane_id, 'Enter']);
}

export function closeOwnTerm(db: Database.Database, chat: { agent: string; session_id: string }, id: number, stop: boolean, deps: ActDeps = {}): CloseResult {
  if (!rowsOf(db, chat.agent, chat.session_id).some((r) => r.id === id)) return { ok: false, code: 404, detail: `This chat has no terminal ${id}. See: loom term list` };
  return closeChatTerm(db, id, stop, deps);
}

/** Keys for whatever is in front: C-c to stop it, `y Enter` to answer it. */
export function sendTermKeys(db: Database.Database, chat: { agent: string; session_id: string }, id: number, keys: unknown, deps: ActDeps = {}): ActResult {
  if (!Array.isArray(keys) || !keys.length || keys.length > 50) return { ok: false, code: 400, detail: 'Give 1 to 50 keys.' };
  const bad = keys.find((k) => typeof k !== 'string' || !KEY.test(k));
  if (bad !== undefined) return { ok: false, code: 400, detail: `Not a key: ${String(bad)}. Use single characters, Enter, Escape, Tab, Space, arrows or C-c style keys.` };
  const t = ownPane(db, chat, id, deps);
  if ('ok' in t) return t;
  for (const k of keys as string[]) t.tmux(['send-keys', '-t', t.pane.pane_id, ...(k.length === 1 ? ['-l', '--', k] : [k])]);
  return { ok: true };
}

/** The last `lines` lines of a terminal, scrollback included. */
export function readTerm(db: Database.Database, chat: { agent: string; session_id: string }, id: number, lines: number, deps: ActDeps = {}): ActResult {
  const t = ownPane(db, chat, id, deps);
  if ('ok' in t) return t;
  const n = Math.min(2000, Math.max(1, Math.floor(lines) || 60));
  const all = t.tmux(['capture-pane', '-p', '-J', '-S', `-${n}`, '-t', t.pane.pane_id]).split('\n').map((l) => l.trimEnd());
  while (all.length && !all[all.length - 1]) all.pop();
  return { ok: true, screen: all.slice(-n).join('\n'), running: t.pane.running };
}

/** What a chat's terminals are running right now: Close and Save ask about these first. */
export function runningTerms(db: Database.Database, agent: string, sid: string, panes?: TermPane[]): string[] {
  const rows = rowsOf(db, agent, sid).filter((r) => r.pane_id);
  if (!rows.length) return [];
  const live = panes ?? readTermPanes((a) => runTmux(a));
  return rows.flatMap((r) => live.filter((p) => p.term_id === r.id && p.running).map((p) => p.command));
}

/** The chat was closed or saved from Loom: stop its terminals and keep them for its next resume. */
export function parkChatTerms(db: Database.Database, agent: string, sid: string, deps: { tmux?: Tmux; panes?: () => TermPane[]; now?: number } = {}): void {
  const tmux = deps.tmux ?? ((a) => runTmux(a));
  const rows = rowsOf(db, agent, sid).filter((r) => r.pane_id);
  if (!rows.length) return;
  const panes = (deps.panes ?? (() => readTermPanes(tmux)))();
  for (const r of rows) {
    const p = panes.find((x) => x.term_id === r.id && x.pane_id === r.pane_id);
    if (p) db.prepare(`UPDATE chat_terminals SET cwd = ?, command = ? WHERE id = ?`).run(p.cwd || r.cwd, p.command || r.command, r.id);
    killTerm(tmux, panes, r);
    park(db, r.id, deps.now ?? Date.now());
  }
}

/* -------------------------------------------------------------------- tick */

export interface LiveChat {
  agent: string;
  session_id: string;
  pane_id: string;
}

const goneSince = new Map<string, number>();

/**
 * Keep terminals in step with their chats:
 *  - the tmux server restarted: open rows are parked, so the chat's return brings them back;
 *  - the shell exited (`exit`, Ctrl-D): the person closed it, so the row goes;
 *  - /clear gave the chat's pane a new session id: its terminals follow the pane;
 *  - the chat ended outside Loom: idle terminals are parked after a grace period, and one that is
 *    still running something is left alone, because nobody was asked;
 *  - the chat runs again: parked terminals reopen.
 */
export function syncChatTerms(
  db: Database.Database,
  live: Record<string, LiveChat>,
  panes: TermPane[],
  deps: { tmux?: Tmux; server: string; now?: number; gone?: Map<string, number>; refusal?: () => string | null },
): void {
  const tmux = deps.tmux ?? ((a) => runTmux(a));
  const now = deps.now ?? Date.now();
  const gone = deps.gone ?? goneSince;
  const byPane = new Map(Object.values(live).map((l) => [l.pane_id, l]));
  for (const r of termRows(db)) {
    let key = agentSessionKey(r.agent, r.session_id);
    if (r.pane_id) {
      if (r.server_pid !== deps.server) {
        park(db, r.id, 0);
        continue;
      }
      const p = panes.find((x) => x.term_id === r.id && x.pane_id === r.pane_id);
      if (!p) {
        drop(db, r.id);
        continue;
      }
      if (p.cwd !== r.cwd || (p.command && p.command !== r.command)) db.prepare(`UPDATE chat_terminals SET cwd = ?, command = ? WHERE id = ?`).run(p.cwd || r.cwd, p.command || r.command, r.id);
      const heir = live[key] ? undefined : byPane.get(r.chat_pane);
      if (heir) {
        db.prepare(`UPDATE chat_terminals SET agent = ?, session_id = ? WHERE id = ?`).run(heir.agent, heir.session_id, r.id);
        key = agentSessionKey(heir.agent as Agent, heir.session_id);
      }
      const chat = live[key];
      if (chat) {
        gone.delete(key);
        if (chat.pane_id !== r.chat_pane) db.prepare(`UPDATE chat_terminals SET chat_pane = ? WHERE id = ?`).run(chat.pane_id, r.id);
        continue;
      }
      if (!gone.has(key)) gone.set(key, now);
      if (now - gone.get(key)! < GONE_GRACE_MS || p.running) continue;
      killTerm(tmux, panes, r);
      park(db, r.id, now);
    } else if (live[key] && now - r.parked_at >= REOPEN_AFTER_MS) {
      if ((deps.refusal ?? (() => ptyRefusal(ptyUsage())))()) continue; // no pseudo-terminals free: try again later
      try {
        const pane = newWindow(tmux, r.id, r.cwd);
        setPane(db, r.id, pane, deps.server);
        db.prepare(`UPDATE chat_terminals SET chat_pane = ? WHERE id = ?`).run(live[key].pane_id, r.id);
        if (r.command) tmux(['send-keys', '-t', pane, '-l', r.command]); // typed, never entered
      } catch {
        /* still parked: the next tick tries again */
      }
    }
  }
}

/* ------------------------------------------------------------- for the page */

const label = (command: string): string => (command.length > 28 ? command.slice(0, 27) + '…' : command) || 'zsh';

export function chatTermsView(rows: TermRow[], panes: TermPane[], shell = base(process.env.SHELL || 'zsh')): Record<string, ChatTerm[]> {
  const out: Record<string, ChatTerm[]> = {};
  for (const r of rows) {
    const p = r.pane_id ? panes.find((x) => x.term_id === r.id && x.pane_id === r.pane_id) : undefined;
    const command = p ? p.command : r.command;
    (out[agentSessionKey(r.agent, r.session_id)] ??= []).push({ id: r.id, pane: p?.pane_id ?? '', name: command ? label(command) : shell, running: !!p?.running });
  }
  return out;
}

let view: Record<string, ChatTerm[]> = {};
/** Every chat's terminals as of the last tick or change, for the board poll. */
export const chatTermsNow = (): Record<string, ChatTerm[]> => view;

/** Re-read after a change, so the reply and the next poll both carry it. */
export function refreshChatTerms(db: Database.Database): Record<string, ChatTerm[]> {
  const rows = termRows(db);
  view = rows.length ? chatTermsView(rows, readTermPanes((a) => runTmux(a))) : {};
  return view;
}

export async function chatTermsTick(open: () => Database.Database, live: Record<string, LiveChat>): Promise<void> {
  const count = (): number => {
    const db = open();
    try {
      return termRows(db).length;
    } finally {
      db.close();
    }
  };
  if (!count()) {
    view = {};
    return;
  }
  const before = await readTermPanesAsync();
  const db = open();
  try {
    // A terminal opened while that read was in flight is not in it, and must not read as exited.
    const fresh = termRows(db).some((r) => r.pane_id && !before.some((p) => p.term_id === r.id));
    const panes = fresh ? readTermPanes((a) => runTmux(a)) : before;
    // Read after the panes: a server replaced in between then parks the rows instead of dropping them.
    const server = serverPid((a) => runTmux(a));
    if (!server) return; // tmux is down or not answering: judge nothing
    syncChatTerms(db, live, panes, { server });
    const rows = termRows(db);
    const changed = rows.some((r) => r.pane_id && !panes.some((p) => p.term_id === r.id));
    view = chatTermsView(rows, changed ? readTermPanes((a) => runTmux(a)) : panes);
  } finally {
    db.close();
  }
}
