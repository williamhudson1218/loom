import { describe, expect, it } from 'vitest';
import { renderDashboard } from '../src/dashboard.ts';

// The tab row, run from the real page script: Chat first, its terminals after it, Overview at the far right.
const html = String(renderDashboard([], Date.now()));
const fn = (name: string) => {
  const at = html.indexOf(`function ${name}(`);
  const next = html.indexOf('\nfunction ', at + 1);
  return html.slice(at, next).split('\n//')[0];
};
const tabs = new Function('TERM_TOKEN', 'esc', `${fn('chatTabsHtml')}\n${fn('chatTermTabs')}\nreturn chatTabsHtml;`)('tok', (s: string) => s.replace(/</g, '&lt;')) as (live: boolean, eff: string, terms?: unknown[]) => string;
const term = (id: number, over = {}) => ({ id, pane: `%${id}`, name: 'zsh', running: false, ...over });

describe('chat tab row', () => {
  it('orders Chat, the terminals, +, Overview', () => {
    const h = tabs(true, 'terminal', [term(1, { name: 'yarn dev', running: true }), term(2)]);
    const at = ['>Chat<', 'yarn dev', 'data-t="ct:2"', 'data-ctadd', '>Overview<'].map((s) => h.indexOf(s));
    expect(at.every((x) => x >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(h).toContain('class="run"');
    expect(h).toContain('class="mtab ov"');
  });
  it('an ended chat has no + and hides parked terminals, but keeps one that is still running', () => {
    expect(tabs(false, 'transcript', [term(1, { pane: '' })])).not.toMatch(/data-ctadd|data-t="ct:/);
    const h = tabs(false, 'transcript', [term(1, { running: true })]);
    expect(h).toContain('data-t="ct:1"');
    expect(h).not.toContain('data-ctadd');
  });
  it('escapes a command used as a name', () => {
    expect(tabs(true, 'terminal', [term(1, { name: '<img>' })])).not.toContain('<img>');
  });
  it('a standing watcher chat keeps Chat and Transcript, with no terminals', () => {
    const h = tabs(true, 'terminal');
    expect(h).toContain('>Transcript<');
    expect(h).not.toContain('data-ctadd');
  });
});
