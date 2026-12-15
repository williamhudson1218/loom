import { describe, expect, it } from 'vitest';
import { STAGE_SLOW_MS, detectStage, stageText, type StageObservation } from '../src/launchstage.ts';

const obs = (over: Partial<StageObservation>): StageObservation => ({ agentRunning: true, typed: true, screen: '', firstRunPrompt: false, ...over });

const BANNER = ' ▐▛███▛█   Claude Code v2.1.347\n▝▜██████▀  ~/proj\n❯ /clear\n';
const INPUT = '────────\n❯ \n────────\n  -- INSERT -- ⏵⏵ bypass permissions on (shift+tab to cycle)\n';

describe('detectStage', () => {
  it('is the shell until the command has been typed', () => {
    expect(detectStage(obs({ typed: false, agentRunning: false }))).toBe('shell');
  });
  it('is starting the agent while the process has not taken over the pane', () => {
    expect(detectStage(obs({ agentRunning: false, screen: "cd '/p' && claude" }))).toBe('agent');
    expect(detectStage(obs({ screen: '' }))).toBe('agent');
  });
  it('reads startup hooks and MCP servers off the screen', () => {
    expect(detectStage(obs({ screen: BANNER + '· Propagating… (running SessionStart hooks… 2/5 · 0s)\n' + INPUT }))).toBe('hooks');
    expect(detectStage(obs({ screen: BANNER + '  MCP servers: connecting…\n' + INPUT }))).toBe('mcp');
  });
  it('reads a resumed conversation loading as restoring context', () => {
    expect(detectStage(obs({ screen: 'Resuming conversation…\n' }))).toBe('context');
  });
  it('is ready once the banner and an idle input box are up', () => {
    expect(detectStage(obs({ screen: BANNER + INPUT }))).toBe('ready');
  });
  it('is not ready while a status line is still working', () => {
    expect(detectStage(obs({ screen: BANNER + '✻ Thinking… (2s · esc to interrupt)\n' + INPUT }))).toBe('agent');
  });
  it('names a first-run question before anything else', () => {
    expect(detectStage(obs({ firstRunPrompt: true, screen: BANNER + INPUT }))).toBe('question');
  });
  it('ignores ANSI escapes in the screen', () => {
    expect(detectStage(obs({ screen: '\x1b[1m' + BANNER + '\x1b[0m' + INPUT }))).toBe('ready');
  });
});

describe('stageText', () => {
  it('names each stage in plain words', () => {
    expect(stageText('shell', 0)).toBe('Opening a tmux window');
    expect(stageText('agent', 0)).toBe('Starting Claude Code');
    expect(stageText('agent', 0, 'codex')).toBe('Starting Codex');
    expect(stageText('hooks', 0)).toBe('Running startup hooks');
    expect(stageText('mcp', 0)).toBe('Loading MCP servers');
    expect(stageText('context', 0)).toBe('Restoring context');
    expect(stageText('ready', 0)).toBe('Almost ready');
  });
  it('switches to a second message for the same stage once it runs long', () => {
    for (const s of ['shell', 'agent', 'hooks', 'mcp', 'context', 'ready'] as const) {
      expect(stageText(s, STAGE_SLOW_MS)).not.toBe(stageText(s, 0));
    }
    expect(stageText('mcp', STAGE_SLOW_MS)).toBe('Some MCP servers are slow to connect');
  });
  it('uses no emoji or exclamation marks', () => {
    for (const s of ['shell', 'agent', 'hooks', 'mcp', 'context', 'question', 'ready', 'started'] as const) {
      for (const ms of [0, STAGE_SLOW_MS]) expect(stageText(s, ms)).toMatch(/^[A-Za-z0-9 ,.']+$/);
    }
  });
});
