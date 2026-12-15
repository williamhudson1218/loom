import type Database from 'better-sqlite3';
import { loadTmuxSocketSetting, openDb } from './db.ts';
import { refresh } from './indexer.ts';
import { summarizeDirty, defaultRunner, analyzerConfig, type ClaudeRunner } from './analyzer.ts';
import { getSetting } from './settingsSchema.ts';
import { writeDashboard } from './dashboard.ts';
import { restore } from './restore.ts';
import { chatCount, latestArchive, readLayout, writeLayout } from './snapshot.ts';
import { attachGhosttyTabs, readGhosttyWindows } from './ghostty.ts';
import { attachedSessions } from './placements.ts';
import { movePane, ungroupPane, defaultGroupDeps } from './compact.ts';
import { DASHBOARD_PATH, LAYOUT_PATH, SESSION_PREFIX, TOOL_DIR } from './paths.ts';
import { execFileSync } from 'node:child_process';
import { readServerJson } from './serverjson.ts';
import { bundleOf } from './updater.ts';
import { killAndRelaunch, readPidFile, realActDeps, reportPath, sampleInto, writeNotice } from './watchdog.ts';

export async function runPass(
  db: Database.Database,
  runner: ClaudeRunner = defaultRunner,
  opts: { now?: number; projectsDir?: string; dashboardPath?: string } = {},
) {
  const now = opts.now ?? Date.now();
  const idx = await refresh(db, { projectsDir: opts.projectsDir, now, windowDays: analyzerConfig(db).windowDays });
  const analyze = await summarizeDirty(db, runner, { now });
  const dashboard = writeDashboard(db, opts.dashboardPath ?? DASHBOARD_PATH, now);
  return { scanned: idx.scanned, changed: idx.changed, pruned: idx.pruned, analyze, dashboard };
}

// The ghostty_attach_cmd setting, read once for the restore output.
function attachCmdSetting(): string {
  const db = openDb();
  try {
    return getSetting(db, 'ghostty_attach_cmd');
  } finally {
    db.close();
  }
}

async function main() {
  const cmd = process.argv[2] ?? 'run';
  loadTmuxSocketSetting();

  if (cmd === 'restore') {
    const dryRun = process.argv.includes('--dry-run');
    const noOpen = process.argv.includes('--no-open'); // rebuild tmux only, skip Ghostty tabs
    const src = restoreSource(process.argv.slice(3));
    if ('error' in src) {
      console.error(src.error);
      process.exit(1);
    }
    const layout = readLayout(src.file);
    if (!layout) {
      console.error(`[loom] no layout snapshot readable at ${src.file}`);
      process.exit(1);
    }
    console.log(`[loom] restoring from ${src.file} (${layout.sessions.length} sessions, ${chatCount(layout)} chats)`);
    // layout.json can be a post-crash capture that slipped past the hold; say
    // so when the newest archive has more chats, rather than restoring silently short.
    const arch = src.file === LAYOUT_PATH ? latestArchive() : null;
    const archLayout = arch ? readLayout(arch) : null;
    if (arch && chatCount(archLayout) > chatCount(layout)) {
      console.log(`[loom] note: ${arch} holds ${chatCount(archLayout)} chats; restore from it with --latest-archive`);
    }
    const attachCmd = attachCmdSetting();
    const r = restore({ dryRun, prefix: SESSION_PREFIX, layout });
    if (dryRun) {
      console.log(r.log.join('\n'));
      console.log(`\n[dry-run] would restore ${r.restored.length} sessions: ${r.restored.join(', ') || '(none)'}`);
      if (r.filled.length) console.log(`[dry-run] would add chats back to: ${r.filled.join(', ')}`);
      if (r.skipped.length) console.log(`[dry-run] skipped (already running): ${r.skipped.join(', ')}`);
      if (r.attach.length && !noOpen) {
        const g = attachGhosttyTabs(r.attach, { dryRun: true, windows: readGhosttyWindows(), saved: r.windows, attached: attachedSessions(), attachCmd });
        console.log(`\n[dry-run] would place ${r.attach.length} session(s) into Ghostty tabs ` +
          `(${g.reused} reused, ${g.opened} new, ${g.leftover} spare) via osascript:\n${g.script}`);
      }
    } else {
      console.log(`[loom] restored ${r.restored.length} session(s): ${r.restored.join(', ') || '(none)'}`);
      if (r.filled.length) console.log(`  chats added back: ${r.filled.join(', ')}`);
      if (r.skipped.length) console.log(`  skipped (already running): ${r.skipped.join(', ')}`);
      if (r.attach.length && !noOpen) {
        const g = attachGhosttyTabs(r.attach, { attached: attachedSessions(), saved: r.windows, attachCmd });
        if (g.ok) {
          console.log(`[loom] ${g.detail}`);
        } else {
          console.log(`[loom] tab open failed: ${g.detail}`);
          console.log('  attach manually:');
          for (const s of r.attach) console.log(`    ${attachCmd} ${s}`);
        }
      } else if (r.attach.length) {
        console.log('\nOpen a Ghostty tab per session and attach:');
        for (const s of r.attach) console.log(`  ${attachCmd} ${s}`);
      }
    }
    return;
  }

  if (cmd === 'snapshot') {
    const l = writeLayout(Date.now());
    console.log(l ? `[loom] snapshot saved: ${l.sessions.length} sessions` : '[loom] snapshot skipped: no tmux sessions, or held after a gap (see stderr)');
    return;
  }

  // Group panes: `move <pane> --to <pane>` pulls the first pane into the
  // target's session (same lane only) and tags both with a shared @group, which
  // lane compaction then leaves in place. Panes by @name or %id.
  if (cmd === 'move') {
    const pane = process.argv[3];
    const toAt = process.argv.indexOf('--to');
    const to = toAt > 0 ? process.argv[toAt + 1] : undefined;
    if (!pane || pane === '--to' || !to) {
      console.error('usage: chat-manager move <pane> --to <pane>');
      process.exit(1);
    }
    const r = movePane(pane, to, defaultGroupDeps());
    if (!r.ok) {
      console.error(`[loom] move failed: ${r.detail}`);
      process.exit(1);
    }
    console.log(`[loom] moved ${r.pane_id} into ${r.session}` +
      `${r.swappedWith ? ` (swapped with ${r.swappedWith})` : ''}; group ${r.group}`);
    return;
  }

  if (cmd === 'ungroup') {
    const pane = process.argv[3];
    if (!pane) {
      console.error('usage: chat-manager ungroup <pane>');
      process.exit(1);
    }
    const r = ungroupPane(pane, defaultGroupDeps());
    if (!r.ok) {
      console.error(`[loom] ungroup failed: ${r.detail}`);
      process.exit(1);
    }
    console.log(`[loom] ungrouped ${r.pane_id}`);
    return;
  }

  if (cmd === 'restart') {
    process.exit(await restartLoom());
  }

  if (cmd !== 'run') {
    console.error(`unknown command: ${cmd}. Usage: chat-manager run | snapshot | restore [--dry-run] [--no-open] [--from <file> | --latest-archive] | move <pane> --to <pane> | ungroup <pane> | restart`);
    process.exit(1);
  }
  const db = openDb();
  const res = await runPass(db);
  db.close();
  console.log(
    `[chat-manager] scanned ${res.scanned}, changed ${res.changed}, pruned ${res.pruned}; ` +
      `summarized ${res.analyze.succeeded} (${res.analyze.heuristic} heuristic, ${res.analyze.failed} failed); ` +
      `dashboard ${res.dashboard.count} chats -> ${res.dashboard.path}`,
  );
}

/**
 * Which layout `restore` reads: layout.json by default, `--from <file>`, or
 * `--latest-archive` for the newest copy in layouts/ (the snapshotter archives
 * the last layout before every gap, so after a crash that is the pre-crash one).
 */
export function restoreSource(args: string[], deps: { layoutPath?: string; latest?: () => string | null } = {}): { file: string } | { error: string } {
  const at = args.indexOf('--from');
  const wantsLatest = args.includes('--latest-archive');
  if (at >= 0 && wantsLatest) return { error: 'restore: use --from or --latest-archive, not both' };
  if (at >= 0) {
    const f = args[at + 1];
    return f && !f.startsWith('--') ? { file: f } : { error: 'usage: chat-manager restore --from <layout file>' };
  }
  if (wantsLatest) {
    const f = (deps.latest ?? latestArchive)();
    return f ? { file: f } : { error: '[loom] no archived layouts found' };
  }
  return { file: deps.layoutPath ?? LAYOUT_PATH };
}

/** The command line of a pid, or '' when it is gone. */
function commandOf(pid: number): string {
  try {
    return execFileSync('/bin/ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf-8', timeout: 5_000 }).trim();
  } catch {
    return '';
  }
}

/**
 * `chat-manager restart`: the manual escape hatch for a frozen Loom. Samples the
 * main thread into $LOOM_HOME/hangs/<time>-manual.txt, kills Loom (SIGKILL: a
 * frozen main thread cannot quit gracefully) and opens it again; the new Loom
 * posts a notification naming the report. Works whether or not Loom is frozen.
 */
async function restartLoom(): Promise<number> {
  const info = readServerJson(TOOL_DIR);
  const pid = info?.pid ?? 0;
  const cmdline = pid ? commandOf(pid) : '';
  // The Loom binary itself, not a watchdog or MCP process run by it as node.
  const exe = /^(.*\/Contents\/MacOS\/Loom)(?:\s|$)/.exec(cmdline)?.[1] ?? '';
  if (!pid || !exe || /watchdog\.js|orchmcp\.js/.test(cmdline)) {
    console.error(`[loom] no running Loom app found (server.json ${pid ? `names pid ${pid}, which is not Loom.app` : 'is missing'}); open Loom with: open -b com.loom.app`);
    return 1;
  }
  // Stop its watchdog first so the two do not both act.
  const wd = readPidFile(TOOL_DIR);
  if (wd && wd.loomPid === pid && commandOf(wd.pid).includes('watchdog.js')) {
    try {
      process.kill(wd.pid, 'SIGTERM');
    } catch {
      /* gone */
    }
  }
  const deps = realActDeps();
  const report = reportPath(TOOL_DIR, Date.now(), 'manual');
  console.log(`[loom] sampling pid ${pid} into ${report}`);
  await sampleInto(pid, report, deps);
  writeNotice(TOOL_DIR, { at: Date.now(), frozenMs: 0, report, by: 'manual' });
  console.log(`[loom] killing pid ${pid} and opening Loom again`);
  const r = await killAndRelaunch(pid, bundleOf(exe), deps);
  console.log(`[loom] ${r.ok ? 'restarted' : 'restart failed: ' + r.detail}`);
  return r.ok ? 0 : 1;
}

// Run main only when invoked directly (not when imported by tests).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
