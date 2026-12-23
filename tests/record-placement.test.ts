import { describe, expect, it } from 'vitest';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readPlacements } from '../src/placements.ts';

const HOOK = path.join(import.meta.dirname, '..', 'hooks', 'record-placement.sh');

// The hook is the only writer of placements.jsonl and is shared by both agents —
// Claude runs it from ~/.claude/settings.json, Codex from ~/.codex/hooks.json.
// Recording the wrong agent (or none) is invisible until every session of one
// agent silently reads as stale, which is exactly what happened, so drive the real
// script with each agent's real payload shape.
function runHook(payload: unknown, env: Record<string, string> = {}): ReturnType<typeof readPlacements> {
  const loomHome = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-hook-'));
  execFileSync(HOOK, {
    input: JSON.stringify(payload),
    // TMUX must be set for the hook to run, but never to a real server: /tmp/tmux-501/default
    // is the developer's own on most Macs, and the hook asks it about pane %42.
    env: { ...process.env, LOOM_HOME: loomHome, TMUX: `${path.join(loomHome, 'no-such-tmux-server')},1,0`, TMUX_PANE: '%42', ...env },
    encoding: 'utf-8',
  });
  return readPlacements(path.join(loomHome, 'placements.jsonl'));
}

describe('record-placement hook', () => {
  it('tags a Codex session from its rollout transcript path', () => {
    const placements = runHook({
      session_id: '019fa287-85f0-79f2-ab4d-cdd802d3c852',
      transcript_path: '/Users/x/.codex/sessions/2026/07/26/rollout-2026-07-26T21-43-38-019fa287-85f0-79f2-ab4d-cdd802d3c852.jsonl',
      cwd: '/Users/x/dev/loom',
      hook_event_name: 'SessionStart',
      source: 'startup',
    });

    expect(placements.get('codex:019fa287-85f0-79f2-ab4d-cdd802d3c852')).toMatchObject({
      agent: 'codex',
      session_id: '019fa287-85f0-79f2-ab4d-cdd802d3c852',
      pane_id: '%42',
    });
  });

  it('tags a Claude session from its projects transcript path', () => {
    const placements = runHook({
      session_id: '7246d48c-6c01-4d0b-b3f8-c3e12881b5b9',
      transcript_path: '/Users/x/.claude/projects/-Users-x-dev-loom/7246d48c-6c01-4d0b-b3f8-c3e12881b5b9.jsonl',
      cwd: '/Users/x/dev/loom',
      hook_event_name: 'UserPromptSubmit',
    });

    expect(placements.get('claude:7246d48c-6c01-4d0b-b3f8-c3e12881b5b9')?.agent).toBe('claude');
  });

  it('falls back to $CODEX_HOME when no transcript path is supplied', () => {
    const placements = runHook({ session_id: 'no-transcript', cwd: '/x' }, { CODEX_HOME: '/Users/x/.codex' });

    expect(placements.get('codex:no-transcript')?.agent).toBe('codex');
  });

  // A fake tmux on PATH answers the hook's pane_pid lookup; the hook walks up from itself to it.
  function withPanePid(panePid: number | string): { dir: string; env: Record<string, string> } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-hook-bin-'));
    fs.writeFileSync(path.join(dir, 'tmux'), `#!/bin/sh\ncase "$*" in *pane_pid*) echo ${panePid} ;; *) printf 'loom-tp-1\\t1\\t0\\t/x\\n' ;; esac\n`, { mode: 0o755 });
    return { dir, env: { PATH: `${dir}:${process.env.PATH}` } };
  }
  const claudePayload = { session_id: 'nest-me', transcript_path: '/Users/x/.claude/projects/-x/nest-me.jsonl', cwd: '/x', hook_event_name: 'SessionStart' };

  it('records the pane its own agent runs in', () => {
    const { env } = withPanePid(process.pid);
    expect(runHook(claudePayload, env).get('claude:nest-me')?.pane_id).toBe('%42');
  });

  it('writes nothing for a process that inherited $TMUX_PANE but does not run in that pane', () => {
    const { env } = withPanePid(999_999_999);
    expect(runHook(claudePayload, env).size).toBe(0);
  });

  // Run the hook under `depth` processes named claude (a symlink to sh), as a chat's hooks run.
  function runUnderAgents(depth: number): ReturnType<typeof readPlacements> {
    const { dir, env } = withPanePid(process.pid);
    const claude = path.join(dir, 'claude');
    fs.symlinkSync('/bin/sh', claude);
    const loomHome = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-hook-'));
    const payload = path.join(loomHome, 'payload.json');
    fs.writeFileSync(payload, JSON.stringify(claudePayload));
    // `; true` keeps each sh alive as a parent instead of exec'ing its last command.
    let cmd = `"${HOOK}" < "${payload}"; true`;
    for (let i = 1; i < depth; i++) cmd = `"${claude}" -c '${cmd.replace(/'/g, `'\\''`)}'; true`;
    execFileSync(claude, ['-c', cmd], {
      env: { ...process.env, ...env, LOOM_HOME: loomHome, TMUX: `${path.join(loomHome, 'no-such-tmux-server')},1,0`, TMUX_PANE: '%42' },
      encoding: 'utf-8',
    });
    return readPlacements(path.join(loomHome, 'placements.jsonl'));
  }

  it('records which tmux server the pane belongs to', () => {
    const { env } = withPanePid(process.pid);
    expect(runHook(claudePayload, { ...env, TMUX: '/no/such/socket,4242,0' }).get('claude:nest-me')?.server).toBe('4242');
  });

  it('records a chat whose hook runs under the pane\'s one agent', () => {
    expect(runUnderAgents(1).get('claude:nest-me')?.pane_id).toBe('%42');
  });

  it('writes nothing for an agent started from inside the pane\'s agent', () => {
    // The outer chat and a nested `claude -p` both sit between the hook and the pane.
    expect(runUnderAgents(2).size).toBe(0);
  });

  it('writes nothing outside tmux, where there is no pane to record', () => {
    const loomHome = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-hook-'));
    const env: NodeJS.ProcessEnv = { ...process.env, LOOM_HOME: loomHome };
    delete env.TMUX;
    delete env.TMUX_PANE;
    execFileSync(HOOK, { input: JSON.stringify({ session_id: 's' }), env, encoding: 'utf-8' });

    expect(fs.existsSync(path.join(loomHome, 'placements.jsonl'))).toBe(false);
  });
});
