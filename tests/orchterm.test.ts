import { describe, it, expect } from 'vitest';
import { ORCH_VIEW_JS, ORCH_VIEW_HTML } from '../src/orchview.ts';

describe('the orchestrator opens on its terminal', () => {
  it('defaults to the terminal unless the feed was chosen, and remembers the choice', () => {
    const init = (stored: string | null) =>
      new Function('localStorage', `${ORCH_VIEW_JS.match(/var orchSel=[^\n]*\n/)![0]}; return orchTermOn;`)({ getItem: () => stored });
    expect(init(null)).toBe(true);
    expect(init('1')).toBe(true);
    expect(init('0')).toBe(false);
    expect(ORCH_VIEW_JS).toContain("localStorage.setItem('loom.orchTerm'");
  });
  it('hides the feed composer while the terminal shows', () => {
    expect(ORCH_VIEW_HTML).toContain('id="oinrow"');
    expect(ORCH_VIEW_JS).toContain("$('#oinrow').hidden=!!showTerm");
  });
});
