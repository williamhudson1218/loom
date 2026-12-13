import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderDashboard } from '../src/dashboard.ts';
import { SKY_JS } from '../src/skyview.ts';
import { ORCH_VIEW_JS } from '../src/orchview.ts';
import { OUTBOX_VIEW_JS } from '../src/outboxview.ts';

const html = String(renderDashboard([], Date.now(), {}, 'claude'));
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
function line(re: RegExp): string {
  const m = script.match(re);
  if (!m) throw new Error(`not in the page script: ${re}`);
  return m[0];
}
const fakeDoc = () => {
  const cls = new Set<string>();
  const events: string[] = [];
  return {
    hidden: false, focused: true, cls, events,
    hasFocus() { return this.focused; },
    documentElement: { classList: { toggle: (c: string, on: boolean) => (on ? cls.add(c) : cls.delete(c)) } },
    dispatchEvent: (e: { type: string }) => events.push(e.type),
  };
};
const helpers = [line(/^function winFocused\(.*$/m), line(/^function winIdle\(.*$/m), line(/^function visOnly\(.*$/m)].join('\n');

afterEach(() => vi.useRealTimers());

describe('polls while the window is unfocused', () => {
  it('keep running when the window is shown but not focused (the board is the monitor), never when hidden', () => {
    const doc = fakeDoc();
    const visOnly = new Function('document', `${helpers}; return visOnly;`)(doc) as (f: () => void) => () => void;
    let n = 0;
    const tick = visOnly(() => n++);
    tick();
    doc.focused = false;
    tick(); tick();
    expect(n).toBe(3);
    doc.hidden = true;
    tick();
    expect(n).toBe(3);
    doc.hidden = false;
    tick();
    expect(n).toBe(4);
  });
  it('the board, orchestrator, outbox and transcript polls go through visOnly, and focus catches up', () => {
    expect(script).toContain('setInterval(visOnly(refresh),5000)');
    expect(ORCH_VIEW_JS).toContain('setInterval(visOnly(()=>loadOrch(false)),4000)');
    expect(OUTBOX_VIEW_JS).toContain('setInterval(visOnly(pollOutbox),1500)');
    expect(script).toMatch(/setInterval\(visOnly\(\(\)=>\{if\(sel&&mtab==='transcript'/);
    expect(script).toMatch(/window\.addEventListener\('focus',function\(\)\{syncAnimIdle\(\);[^\n]*refresh\(\);loadTerminals\(\);/);
  });
});

describe('animations while the window is unfocused', () => {
  it('only hiding the window sets html.anim-idle; blur does not', () => {
    const doc = fakeDoc();
    const sync = new Function('document', 'Event', `${helpers}\n${line(/^var animIdle=null;.*$/m)}; return syncAnimIdle;`)(doc, class { constructor(public type: string) {} }) as () => void;
    sync();
    expect(doc.cls.has('anim-idle')).toBe(false);
    doc.focused = false;
    sync();
    expect(doc.cls.has('anim-idle')).toBe(false);
    doc.hidden = true;
    sync();
    expect(doc.cls.has('anim-idle')).toBe(true);
    expect(doc.events).toEqual(['loomidle', 'loomidle']);
    doc.hidden = false;
    sync();
    expect(doc.cls.has('anim-idle')).toBe(false);
  });
  it('the CSS pauses the infinite animations under html.anim-idle', () => {
    const rule = html.slice(html.indexOf('html.anim-idle .working .pin'), html.indexOf('{ animation-play-state:paused; }', html.indexOf('html.anim-idle .working .pin')));
    for (const sel of ['.sweep::after', '.pd.running', '.pdot', '.sdot.d-working', '#homeview *', '.lmk']) expect(rule).toContain(sel);
  });
  it('the sky stops drawing while the page is idle', () => {
    expect(SKY_JS).toContain("on(document, 'loomidle', function () { if (idle()) halt(); else kick(); });");
    expect(SKY_JS).toContain("r.classList.contains('anim-idle')");
  });
});
