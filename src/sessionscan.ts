import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { TOOL_DIR } from './paths.ts';

// What the detail panel needs out of a transcript, gathered in one incremental
// pass: the files this session edited, its latest todo list, the background
// tasks it started and has not heard back from, and its last assistant message.
//
// Transcripts run to tens of MB, so the scan keeps a byte offset per file and
// only ever reads what was appended since the last selection. The parser is pure
// (`scanLines`) so the rules can be tested against literal JSONL.

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
// A background launch answers with one of these; its completion arrives later as
// a <task-notification> naming the launching tool_use id.
const BACKGROUND_ACK = /running in background|Async agent launched|working in the background|Spawned successfully/i;
const NOTIFY_RE = /<task-notification>[\s\S]*?<tool-use-id>([^<\\]+)<\/tool-use-id>/g;
const SHIP_CMD = /<command-name>\/?(ship|release|launch)<\/command-name>/;
const BG_TTL_MS = 6 * 3_600_000; // a task that never reported back is not still running

export interface Todo {
  content: string;
  status: string;
  activeForm?: string;
}

export interface BackgroundTask {
  id: string; // the launching tool_use id
  kind: 'bash' | 'agent';
  desc: string;
  startedAt: number;
  taskId?: string; // the id TaskStop names, read off the launch acknowledgement
}

export interface ScanState {
  editedFiles: Record<string, number>; // absolute path -> last edit time (ms)
  editedFirst: Record<string, number>; // absolute path -> first edit time (ms)
  shipCmds: number[]; // when this session ran /ship
  todos: Todo[];
  launches: Record<string, BackgroundTask>; // candidate launches, not yet acknowledged
  background: Record<string, BackgroundTask>; // acknowledged as backgrounded, not yet finished
  lastAssistant: { text: string; at: number } | null;
  firstAt: number;
  cwd?: string; // the session's working directory, for Bash paths given relative
}

export function emptyScan(): ScanState {
  return { editedFiles: {}, editedFirst: {}, shipCmds: [], todos: [], launches: {}, background: {}, lastAssistant: null, firstAt: 0 };
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b: any) => (b?.type === 'text' && typeof b.text === 'string' ? b.text : b?.type === 'tool_result' ? contentText(b.content) : ''))
    .join('\n');
}

/** The lines (or NUL-separated entries) of a path-list file, [] when it is gone, huge or unreadable. */
function pathListFile(file: string): string[] {
  try {
    if (fs.statSync(file).size > 2_000_000) return [];
    return fs
      .readFileSync(file, 'utf8')
      .split(/\0|\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
      .slice(0, 20_000);
  } catch {
    return [];
  }
}

/**
 * Files a Bash command writes or stages, as absolute paths. Agents often edit with
 * a shell (python heredocs, sed -i, cat > f) instead of Edit/Write, and finish with
 * `git add <paths>`; both say this chat owns those files. Best effort: a path is
 * only taken from a recognised write or `git add`, never from a mere read.
 */
export function bashWrittenFiles(cmd: string, cwd: string): string[] {
  const out = new Set<string>();
  const home = process.env.HOME ?? '~';
  const clean = (t: string) => t.replace(/^['"]|['"]$/g, '').replace(/^~(?=\/)/, home);
  const usable = (t: string) => !!t && !t.startsWith('-') && !/[$`*?{}<>|;&()=]/.test(t) && t !== '.' && t !== '/dev/null' && /[/.]/.test(t);
  // Heredoc bodies are data (python, file contents), not shell: lift them out so a `>`
  // in code is never read as a redirect, and scan them for python writes on their own.
  const bodies: string[] = [];
  const shell = cmd.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n([\s\S]*?)\n\s*\2\s*(?=\n|$)/g, (_m, _q, _tag, rest: string, body: string) => {
    bodies.push(body);
    return `<<__BODY${bodies.length - 1}__${rest}`;
  });
  let base = cwd;
  // A quoted token is a literal path, so Next.js segments like (auth) or [id] are fine;
  // only expansion ($, backtick) still disqualifies it.
  const add = (t: string) => {
    const quoted = /^(['"]).*\1$/.test(t);
    const v = clean(t);
    if (quoted ? !!v && !/[$`]/.test(v) && !v.startsWith('-') && /[/.]/.test(v) : usable(v)) out.add(path.resolve(base, v));
  };
  const pyWrites = (code: string) => {
    // A variable may be reassigned between writes (p = 'a' … write … p = 'b' … write),
    // so each write takes the variable's last assignment before it.
    const assigns = [...code.matchAll(/\b([A-Za-z_]\w*)\s*=\s*(['"])([^'"\n]+)\2/g)].map((m) => ({ name: m[1], val: m[3], at: m.index ?? 0 }));
    const TERM = `(?:'[^'\\n]*'|"[^"\\n]*"|[A-Za-z_]\\w*)`;
    const EXPR = `${TERM}(?:\\s*\\+\\s*${TERM})*`;
    // A literal, a variable, or a `+` join of them (d + 'types.ts'); undefined when any part is unknown.
    const lit = (t: string, at: number) => {
      let out = '';
      for (const part of t.match(new RegExp(TERM, 'g')) ?? []) {
        if (/^['"]/.test(part)) {
          out += part.slice(1, -1);
          continue;
        }
        let v: string | undefined;
        for (const a of assigns) if (a.name === part && a.at < at) v = a.val;
        if (v === undefined) return undefined;
        out += v;
      }
      return out || undefined;
    };
    // Paths built by joining (d = 'dir/'; p = d + 'file.ts') become assignments too, in source order.
    for (const m of code.matchAll(new RegExp(`\\b([A-Za-z_]\\w*)\\s*=\\s*(${TERM}(?:\\s*\\+\\s*${TERM})+)(?=\\s*(?:#|;|\\n|$))`, 'g'))) {
      const at = m.index ?? 0;
      const v = lit(m[2], at);
      if (v) assigns.push({ name: m[1], val: v, at });
      assigns.sort((a, b) => a.at - b.at);
    }
    for (const m of code.matchAll(new RegExp(`\\bopen\\(\\s*(${EXPR})\\s*,\\s*['"][wa]b?\\+?['"]`, 'g'))) {
      const v = lit(m[1], m.index ?? 0);
      if (v) add(v);
    }
    for (const m of code.matchAll(/\bPath\(\s*('[^']+'|"[^"]+"|[A-Za-z_]\w*)\s*\)\.write_(?:text|bytes)\(/g)) {
      const v = lit(m[1], m.index ?? 0);
      if (v) add(v);
    }
  };
  // Walk the command step by step so each `cd` moves the base for what follows it.
  // Join backslash-newline continuations first: `git add -- \⏎ "a" "b"` is one step.
  // Shell variables set earlier in the same command (D=apps/x && cat > $D/a.ts): a path
  // through one is as literal as the assignment. Unknown variables still disqualify it.
  const vars = new Map<string, string>();
  for (const raw of shell.replace(/\\\n/g, ' ').split(/&&|\|\||;|\n/)) {
    const asg = raw.match(/^\s*(?:export\s+)?([A-Za-z_]\w*)=("[^"]*"|'[^']*'|\S+)\s*$/);
    if (asg) {
      const v = clean(asg[2]);
      if (v && !/[$`*?{}<>|&()]/.test(v)) vars.set(asg[1], v);
      else vars.delete(asg[1]);
      continue;
    }
    const seg = raw.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (m0, a: string | undefined, b: string | undefined) => vars.get(a ?? b ?? '') ?? m0);
    const cd = seg.match(/^\s*cd\s+("[^"]+"|'[^']+'|\S+)\s*$/);
    if (cd) {
      base = path.resolve(base, clean(cd[1]));
      continue;
    }
    // git add <paths>. -A / -u / . stage everything: no owner signal.
    const ga = seg.match(/\bgit\s+(?:-C\s+\S+\s+)?add\s+(.+)$/);
    if (ga) {
      // Redirects, pipes and --pathspec-from-file belong to the shell, not the path list.
      const args = ga[1].split('|')[0].replace(/<\s*("[^"]+"|'[^']+'|\S+)/g, '').replace(/--pathspec-from-file(?:=|\s+)("[^"]+"|'[^']+'|\S+)/g, '');
      for (const t of args.match(/'[^']*'|"[^"]*"|\S+/g) ?? []) if (t !== '--' && !t.startsWith('--pathspec-')) add(t);
    }
    // A path list kept in a file: `xargs git add < f`, `cat f | xargs git add`, `xargs -a f git add`,
    // `git add --pathspec-from-file f`. Read it now if it still exists; a missing file is no signal.
    const listFiles: string[] = [];
    for (const m of seg.matchAll(/--pathspec-from-file(?:=|\s+)("[^"]+"|'[^']+'|\S+)/g)) if (/\bgit\b/.test(seg)) listFiles.push(m[1]);
    if (/\bxargs\b[^|<]*\bgit\s+(?:-C\s+\S+\s+)?add\b/.test(seg) || /\bxargs\b[^|<]*-a\s+\S+[^|<]*\bgit\s+(?:-C\s+\S+\s+)?add\b/.test(seg)) {
      for (const m of seg.matchAll(/<\s*("[^"]+"|'[^']+'|[^\s;&|<>]+)/g)) listFiles.push(m[1]);
      const cat = seg.match(/\bcat\s+("[^"]+"|'[^']+'|[^\s;&|<>]+)\s*\|\s*xargs\b/);
      if (cat) listFiles.push(cat[1]);
      const xa = seg.match(/\bxargs\b[^|<]*?\s-a\s*("[^"]+"|'[^']+'|\S+)/);
      if (xa) listFiles.push(xa[1]);
    }
    for (const lf of listFiles) for (const line of pathListFile(path.resolve(base, clean(lf)))) add(`"${line}"`);
    // sed -i / perl -pi: the file arguments after the script.
    const sd = seg.match(/\b(?:sed\s+-i(?:\s*''|\s*""|\.\w+)?|perl\s+-p?i\S*)\s+(.+)$/);
    if (sd) for (const t of (sd[1].match(/'[^']*'|"[^"]*"|\S+/g) ?? []).slice(1)) if (!t.startsWith('-')) add(t);
    // Redirects and tee: > f, >> f, tee [-a] f. Skips fd redirects (2>, &>).
    for (const m of seg.matchAll(/(?:^|[^0-9&>])>>?\s*("[^"]+"|'[^']+'|[^\s;&|<>]+)/g)) add(m[1]);
    for (const m of seg.matchAll(/\btee\s+(?:-a\s+)?("[^"]+"|'[^']+'|[^\s;&|<>]+)/g)) add(m[1]);
    // python -c "..." inline, and any heredoc fed to this step.
    if (/\bpython3?\b/.test(seg)) pyWrites(seg);
    for (const m of seg.matchAll(/__BODY(\d+)__/g)) if (/\bpython3?\b|\bnode\b/.test(seg)) pyWrites(bodies[Number(m[1])]);
  }
  return [...out];
}

export interface ScanOpts {
  /** A subagent's own transcript: every line is a sidechain, and its edits are what we want. */
  sidechain?: boolean;
}

export function scanLines(lines: string[], s: ScanState, opts: ScanOpts = {}): ScanState {
  for (const line of lines) {
    if (!line.trim()) continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o?.isSidechain && !opts.sidechain) continue;
    const at = Date.parse(o?.timestamp ?? '') || 0;
    if (typeof o?.cwd === 'string' && o.cwd) s.cwd = o.cwd;
    if (at && !s.firstAt) s.firstAt = at;
    const content = o?.message?.content;
    if (o?.type === 'assistant' && Array.isArray(content)) {
      const text = content.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text).join('\n').trim();
      if (text) s.lastAssistant = { text, at };
      for (const b of content) {
        if (b?.type !== 'tool_use') continue;
        const input = b.input ?? {};
        if (EDIT_TOOLS.has(b.name)) {
          const fp = input.file_path ?? input.notebook_path;
          if (typeof fp === 'string' && fp) {
            s.editedFiles[fp] = at;
            if (!(fp in s.editedFirst)) s.editedFirst[fp] = at;
          }
        } else if (b.name === 'Bash' && typeof input.command === 'string' && s.cwd) {
          for (const fp of bashWrittenFiles(input.command, s.cwd)) {
            s.editedFiles[fp] = at;
            if (!(fp in s.editedFirst)) s.editedFirst[fp] = at;
          }
          if (input.run_in_background) {
            const desc = String(input.description ?? input.command ?? '').split('\n')[0].slice(0, 120);
            s.launches[b.id] = { id: b.id, kind: 'bash', desc, startedAt: at };
          }
        } else if (b.name === 'TodoWrite' && Array.isArray(input.todos)) {
          s.todos = input.todos
            .filter((t: any) => t && typeof t.content === 'string')
            .map((t: any) => ({ content: t.content, status: String(t.status ?? ''), ...(t.activeForm ? { activeForm: String(t.activeForm) } : {}) }));
        } else if ((b.name === 'Bash' && input.run_in_background) || b.name === 'Agent' || b.name === 'Task') {
          const desc = String(input.description ?? input.command ?? input.prompt ?? '').split('\n')[0].slice(0, 120);
          s.launches[b.id] = { id: b.id, kind: b.name === 'Bash' ? 'bash' : 'agent', desc, startedAt: at };
        } else if (b.name === 'TaskStop' && typeof (input.task_id ?? input.shell_id) === 'string') {
          const stopped = input.task_id ?? input.shell_id;
          for (const t of Object.values(s.background)) if (t.taskId === stopped) delete s.background[t.id];
        }
      }
    } else if (o?.type === 'user') {
      // A slash command arrives as the user turn's text; /ship is what makes a ship's runner.
      if (at && SHIP_CMD.test(typeof content === 'string' ? content : contentText(content))) s.shipCmds.push(at);
      if (Array.isArray(content)) {
        for (const b of content) {
          if (b?.type !== 'tool_result' || !s.launches[b.tool_use_id]) continue;
          const launch = s.launches[b.tool_use_id];
          delete s.launches[b.tool_use_id];
          // A foreground call is finished the moment its result lands.
          const ack = contentText(b.content);
          if (BACKGROUND_ACK.test(ack)) {
            const tid = ack.match(/\b(?:with ID|agentId):?\s*([\w-]+)/i);
            s.background[launch.id] = tid ? { ...launch, taskId: tid[1] } : launch;
          }
        }
      }
    }
    // The completion notice arrives as a queue operation, an attachment or a user
    // turn depending on timing, so match it on the raw line whatever carries it.
    if (line.includes('<task-notification>')) {
      for (const m of line.matchAll(NOTIFY_RE)) delete s.background[m[1].trim()];
    }
  }
  return s;
}

export function runningBackground(s: ScanState, now: number = Date.now()): BackgroundTask[] {
  return Object.values(s.background)
    .filter((t) => !t.startedAt || now - t.startedAt < BG_TTL_MS)
    .sort((a, b) => a.startedAt - b.startedAt);
}

// ---------------------------------------------------------------- the scan cache
//
// One entry per transcript: the byte offset read up to, the bytes of a line not
// yet finished, and the state so far. Bounded (an LRU by entry count and rough
// bytes) so a long-running process doesn't keep every transcript it ever saw, and
// persisted to $LOOM_HOME so a restart resumes each file from its offset instead
// of rescanning hundreds of MB from zero.

interface CacheEntry {
  offset: number;
  partial: Buffer; // bytes after the last newline, held until the line completes
  state: ScanState;
  ino: number; // a different inode at the same path is a different file
  bytes: number; // rough footprint, for the LRU's byte bound
  busy?: Promise<void>; // an async scan is advancing this entry
}

const cache = new Map<string, CacheEntry>(); // insertion order = least recently used first
let cacheBytes = 0;
let maxEntries = 1500; // ~110 chats in the window plus their subagents fit with room to spare
let maxBytes = 96 * 1024 * 1024;

const keyOf = (file: string, opts: ScanOpts) => (opts.sidechain ? `${file}\0s` : file);

/** A rough size: the partial line plus the strings the state holds. Cheap, not exact. */
function approxBytes(e: CacheEntry): number {
  const s = e.state;
  let n = 512 + e.partial.length + (s.lastAssistant?.text.length ?? 0) * 2 + s.shipCmds.length * 16;
  for (const k in s.editedFiles) n += k.length * 4 + 64; // the key lives in editedFiles and editedFirst
  for (const t of s.todos) n += (t.content.length + (t.activeForm?.length ?? 0)) * 2 + 64;
  for (const t of Object.values(s.launches)) n += t.desc.length * 2 + 160;
  for (const t of Object.values(s.background)) n += t.desc.length * 2 + 160;
  return n;
}

function remember(key: string, e: CacheEntry): void {
  const old = cache.get(key);
  if (old) {
    cacheBytes -= old.bytes;
    cache.delete(key);
  }
  e.bytes = approxBytes(e);
  cacheBytes += e.bytes;
  cache.set(key, e); // most recently used
  while (cache.size > 1 && (cache.size > maxEntries || cacheBytes > maxBytes)) {
    const [k, v] = cache.entries().next().value as [string, CacheEntry];
    cache.delete(k);
    cacheBytes -= v.bytes;
  }
}

/** The entry to continue for this file, fresh when it is new, shrank or was replaced. Marks it used. */
function entryFor(key: string, size: number, ino: number): CacheEntry {
  loadPersisted();
  let e = cache.get(key);
  if (!e || size < e.offset || (e.ino && ino && e.ino !== ino)) e = { offset: 0, partial: Buffer.alloc(0), state: emptyScan(), ino, bytes: 0 };
  remember(key, e);
  return e;
}

/** Fold one chunk into the entry. Splits on the byte, not the decoded string: a chunk
 * edge can fall inside a multi-byte character, and only whole lines are ever decoded. */
function consume(e: CacheEntry, chunk: Buffer, opts: ScanOpts): void {
  const all = e.partial.length ? Buffer.concat([e.partial, chunk]) : chunk;
  const cut = all.lastIndexOf(0x0a);
  // Copy the tail: a subarray would pin the whole chunk (megabytes) for as long as the entry lives.
  if (cut < 0) {
    e.partial = Buffer.from(all);
    return;
  }
  e.partial = Buffer.from(all.subarray(cut + 1));
  scanLines(all.subarray(0, cut).toString('utf-8').split('\n'), e.state, opts);
}

const SYNC_CHUNK = 8 * 1024 * 1024;
const ASYNC_CHUNK = 1024 * 1024; // small enough that parsing one never stalls the event loop for long

// Incremental: reads only the bytes appended since the previous call for this
// file, carrying a split last line over. A file that shrank was rewritten, so
// it starts over. While an async scan of the file is running, this answers with
// what that scan has reached so far rather than reading the same bytes twice.
export function scanTranscript(file: string, opts: ScanOpts = {}): ScanState {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return emptyScan();
  }
  const key = keyOf(file, opts);
  const entry = entryFor(key, st.size, st.ino);
  if (entry.busy || st.size === entry.offset) return entry.state;
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.min(SYNC_CHUNK, st.size - entry.offset));
    while (entry.offset < st.size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, st.size - entry.offset), entry.offset);
      if (n <= 0) break;
      entry.offset += n;
      consume(entry, buf.subarray(0, n), opts);
    }
  } finally {
    fs.closeSync(fd);
  }
  if (cache.get(key) === entry) remember(key, entry);
  schedulePersist();
  return entry.state;
}

/**
 * The same scan, reading in small chunks with the event loop free between them, so a
 * cold start over hundreds of MB of transcripts never freezes the process. Same
 * entry and same result as `scanTranscript`.
 */
export async function scanTranscriptAsync(file: string, opts: ScanOpts = {}): Promise<ScanState> {
  const key = keyOf(file, opts);
  for (;;) {
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(file);
    } catch {
      return emptyScan();
    }
    const entry = entryFor(key, st.size, st.ino);
    if (entry.busy) {
      await entry.busy.catch(() => {});
      continue; // it may have reached this size already, or the file grew meanwhile
    }
    if (st.size === entry.offset) return entry.state;
    const run = (async () => {
      const fh = await fs.promises.open(file, 'r');
      try {
        const buf = Buffer.allocUnsafe(Math.min(ASYNC_CHUNK, st.size - entry.offset));
        while (entry.offset < st.size) {
          const { bytesRead: n } = await fh.read(buf, 0, Math.min(buf.length, st.size - entry.offset), entry.offset);
          if (n <= 0) break;
          // Offset and state move together, in one synchronous step: a reader in between sees a consistent prefix.
          entry.offset += n;
          consume(entry, buf.subarray(0, n), opts);
          await new Promise<void>((r) => setImmediate(r));
        }
      } finally {
        await fh.close();
      }
    })();
    entry.busy = run;
    try {
      await run;
    } catch {
      /* unreadable mid-scan: keep what was read, retry next time */
    } finally {
      entry.busy = undefined;
    }
    if (cache.get(key) === entry) remember(key, entry);
    schedulePersist();
    return entry.state;
  }
}

/* -------------------------------------------------------------- persistence */

// Invalidated automatically when the parsing rules change: the version is a hash of
// the parser's own source, so a persisted state is only reused by the code that built it.
const SCAN_VERSION = crypto
  .createHash('sha1')
  .update(scanLines.toString() + bashWrittenFiles.toString() + contentText.toString())
  .digest('hex')
  .slice(0, 16);

let persistPath: string | null = process.env.VITEST ? null : path.join(TOOL_DIR, 'scan-cache.json');
let loaded = false;
let persistTimer: NodeJS.Timeout | null = null;
const PERSIST_DELAY_MS = 20_000;

interface PersistedEntry {
  k: string;
  ino: number;
  offset: number;
  partial: string; // base64
  state: ScanState;
}

function loadPersisted(): void {
  if (loaded) return;
  loaded = true;
  if (!persistPath) return;
  try {
    const j = JSON.parse(fs.readFileSync(persistPath, 'utf8')) as { v?: string; entries?: PersistedEntry[] };
    if (j?.v !== SCAN_VERSION || !Array.isArray(j.entries)) return;
    for (const p of j.entries) {
      if (typeof p?.k !== 'string' || typeof p.offset !== 'number' || !p.state || cache.has(p.k)) continue;
      remember(p.k, { offset: p.offset, partial: Buffer.from(p.partial ?? '', 'base64'), state: { ...emptyScan(), ...p.state }, ino: Number(p.ino) || 0, bytes: 0 });
    }
  } catch {
    /* none yet, or unreadable: scan from zero */
  }
}

function schedulePersist(): void {
  if (!persistPath || persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void persistScanCache();
  }, PERSIST_DELAY_MS);
  persistTimer.unref?.();
}

/** Write the cache to disk now (atomic rename). Entries mid-scan are written as far as they have got. */
export async function persistScanCache(): Promise<void> {
  const file = persistPath;
  if (!file) return;
  const entries: PersistedEntry[] = [];
  for (const [k, e] of cache) entries.push({ k, ino: e.ino, offset: e.offset, partial: e.partial.toString('base64'), state: e.state });
  const body = JSON.stringify({ v: SCAN_VERSION, entries });
  try {
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, body);
    await fs.promises.rename(tmp, file);
  } catch {
    /* best effort */
  }
}

/** Tests and tools: point persistence somewhere (null turns it off), and forget what is in memory. */
export function _configureScanCache(o: { persistPath?: string | null; maxEntries?: number; maxBytes?: number; reset?: boolean }): void {
  if (o.persistPath !== undefined) persistPath = o.persistPath;
  if (o.maxEntries !== undefined) maxEntries = o.maxEntries;
  if (o.maxBytes !== undefined) maxBytes = o.maxBytes;
  if (o.reset) {
    cache.clear();
    cacheBytes = 0;
    loaded = false;
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = null;
  }
}

export function scanCacheStats(): { entries: number; bytes: number; keys: string[] } {
  return { entries: cache.size, bytes: cacheBytes, keys: [...cache.keys()] };
}

/** $LOOM_HOME/staged/<session>.jsonl: one {at, path} per file the chat staged. Missing or torn lines are skipped. */
export function stagedLedger(session: string, dir: string): { at: number; path: string }[] {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(session)) return [];
  let raw = '';
  try {
    raw = fs.readFileSync(path.join(dir, `${session}.jsonl`), 'utf8');
  } catch {
    return [];
  }
  const out: { at: number; path: string }[] = [];
  for (const line of raw.split('\n')) {
    try {
      const o = JSON.parse(line);
      if (typeof o?.path === 'string' && path.isAbsolute(o.path) && typeof o.at === 'number') out.push({ at: o.at, path: o.path });
    } catch {
      /* torn line */
    }
  }
  return out;
}

/**
 * The files a chat edited, its subagents included: Claude Code keeps each
 * subagent's transcript under `<session>/subagents/*.jsonl`, and work a chat
 * delegates is still that chat's work. Absolute path -> { first, last } edit time.
 */
export function chatEditedFiles(jsonlPath: string, ledgerDir: string = path.join(TOOL_DIR, 'staged')): { last: Record<string, number>; first: Record<string, number> } {
  const main = scanTranscript(jsonlPath);
  const subs = subagentFiles(jsonlPath).map((f) => scanTranscript(f, { sidechain: true }));
  return mergeEdits(jsonlPath, main, subs, ledgerDir);
}

/** `chatEditedFiles` with the scans done asynchronously (scanTranscriptAsync), yielding between chunks. */
export async function chatEditedFilesAsync(jsonlPath: string, ledgerDir: string = path.join(TOOL_DIR, 'staged')): Promise<{ last: Record<string, number>; first: Record<string, number> }> {
  const main = await scanTranscriptAsync(jsonlPath);
  const subs: ScanState[] = [];
  for (const f of await subagentFilesAsync(jsonlPath)) subs.push(await scanTranscriptAsync(f, { sidechain: true }));
  return mergeEdits(jsonlPath, main, subs, ledgerDir);
}

const subagentDir = (jsonlPath: string) => path.join(jsonlPath.replace(/\.jsonl$/, ''), 'subagents');

function subagentFiles(jsonlPath: string): string[] {
  const dir = subagentDir(jsonlPath);
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(dir, f));
  } catch {
    return []; // no subagents
  }
}

async function subagentFilesAsync(jsonlPath: string): Promise<string[]> {
  const dir = subagentDir(jsonlPath);
  try {
    return (await fs.promises.readdir(dir)).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

function mergeEdits(jsonlPath: string, main: ScanState, subs: ScanState[], ledgerDir: string): { last: Record<string, number>; first: Record<string, number> } {
  const last = { ...main.editedFiles };
  const first = { ...main.editedFirst };
  for (const s of subs) {
    for (const [fp, at] of Object.entries(s.editedFiles)) last[fp] = Math.max(last[fp] ?? 0, at);
    for (const [fp, at] of Object.entries(s.editedFirst)) first[fp] = fp in first ? Math.min(first[fp], at) : at;
  }
  // Staging recorded by the plugin's staged-ledger hook as it happened (subagents' calls land
  // under the parent session): a staged path is this chat's work however it was written.
  for (const { at, path: fp } of stagedLedger(path.basename(jsonlPath, '.jsonl'), ledgerDir)) {
    last[fp] = Math.max(last[fp] ?? 0, at);
    first[fp] = fp in first ? Math.min(first[fp], at) : at;
  }
  return { last, first };
}
