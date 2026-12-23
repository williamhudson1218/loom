import { describe, expect, it } from 'vitest';
import { liveSessionsFrom, type Placement, type TmuxPane } from '../src/placements.ts';

// Pane ids are unique only within one tmux server. A chat on another server (a test Loom, `tmux -L`)
// also has a %6, and its placement, being newer, used to claim this server's %6.
const pane = { pane_id: '%6', tmux_session: 'loom-tp-2', window_index: '1', pane_index: '3', pane_pid: '9', command: 'claude', cwd: '/w', left: 0, top: 0, title: '' } as TmuxPane;
const row = (session_id: string, ts: number, server?: string): Placement => ({ agent: 'claude', session_id, pane_id: '%6', tmux_session: 's', window_index: '1', pane_index: '0', cwd: '/w', ts, ...(server ? { server } : {}) });
const sidOf = (rows: Placement[], server?: string) =>
  [...liveSessionsFrom([pane], new Map([['%6', 'claude']]), new Map(rows.map((r) => [`claude:${r.session_id}`, r])), undefined, 100, server).values()].map((l) => l.session_id);

describe('placements from another tmux server', () => {
  it('never claim this server\'s pane, however new', () => {
    expect(sidOf([row('mine', 200, '11'), row('foreign', 300, '22')], '11')).toEqual(['mine']);
  });
  it('rows with no server recorded still join, newest first', () => {
    expect(sidOf([row('old', 200), row('new', 300)], '11')).toEqual(['new']);
  });
  it('filters nothing when the running server is unknown', () => {
    expect(sidOf([row('mine', 200, '11')])).toEqual(['mine']);
  });
});
