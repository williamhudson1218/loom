import type { Agent } from './types.ts';

// What a starting chat is doing right now, for the loading screen. The first two stages
// are known from the server's own progress; the rest are read off the pane, so the line
// the user sees is the real state and not a timed script.

export type LaunchStage = 'shell' | 'agent' | 'hooks' | 'mcp' | 'context' | 'question' | 'ready' | 'started';

export interface StageObservation {
  /** The agent process is the pane's foreground command. */
  agentRunning: boolean;
  /** The launch command has been typed into the pane. */
  typed: boolean;
  /** The pane's visible text. */
  screen: string;
  /** The pane is sitting on a first-run question (the folder-trust dialog). */
  firstRunPrompt: boolean;
}

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;

/** Which stage a pane is in. Pure: the same observation always gives the same stage. */
export function detectStage(o: StageObservation): LaunchStage {
  if (!o.typed) return 'shell';
  if (o.firstRunPrompt) return 'question';
  const text = o.screen.replace(ANSI, '');
  if (!o.agentRunning) return 'agent';
  // A status line with an ellipsis ("Propagating... running SessionStart hooks") means it is still working.
  if (/running\s+\S*\s*hooks?/i.test(text)) return 'hooks';
  if (/mcp/i.test(text) && /(connecting|loading|pending|starting|initiali[sz]ing|…|\.\.\.)/i.test(text.split('\n').filter((l) => /mcp/i.test(l)).join('\n'))) return 'mcp';
  if (/(resuming|restoring|loading (the )?(conversation|session|transcript))/i.test(text)) return 'context';
  // The banner and an input box with no activity line: the chat can take input.
  const banner = /(claude code v?\d|codex)/i.test(text);
  const input = /^\s*[❯>›]\s/m.test(text) || /\? for shortcuts|bypass permissions|shift\+tab/i.test(text);
  const busy = /…\s*\(/.test(text);
  if (banner && input && !busy) return 'ready';
  return 'agent';
}

const NAME: Record<Agent, string> = { claude: 'Claude Code', codex: 'Codex' };

/** After this long in one stage the line changes to its second message. */
export const STAGE_SLOW_MS = 5000;

/** The plain-words line for a stage; `sinceMs` is how long the launch has been in it. */
export function stageText(stage: LaunchStage, sinceMs: number, agent: Agent = 'claude'): string {
  const slow = sinceMs >= STAGE_SLOW_MS;
  const name = NAME[agent] ?? NAME.claude;
  switch (stage) {
    case 'shell':
      return slow ? 'The shell is slow to start, still waiting for it' : 'Opening a tmux window';
    case 'agent':
      return slow ? `${name} is taking longer than usual to start` : `Starting ${name}`;
    case 'hooks':
      return slow ? 'Startup hooks are still running' : 'Running startup hooks';
    case 'mcp':
      return slow ? 'Some MCP servers are slow to connect' : 'Loading MCP servers';
    case 'context':
      return slow ? 'Still restoring context' : 'Restoring context';
    case 'question':
      return 'Waiting for your answer in the pane';
    case 'ready':
      return slow ? 'Waiting for the chat to appear on the board' : 'Almost ready';
    case 'started':
      return 'Started';
  }
}
