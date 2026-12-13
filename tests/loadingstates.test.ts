import { describe, expect, it } from 'vitest';
import { ORCH_VIEW_JS } from '../src/orchview.ts';
import { SETTINGS_VIEW_JS } from '../src/settingsview.ts';
import { UPDATE_VIEW_JS } from '../src/updateview.ts';
import { HOME_VIEW_JS } from '../src/homeview.ts';
import { SCHED_VIEW_JS } from '../src/scheduledview.ts';
import { PERSONAS_VIEW_JS } from '../src/personasview.ts';
import { JUMP_VIEW_JS } from '../src/jumpbox.ts';
import { WATCHER_VIEW_JS } from '../src/watcherview.ts';
import { SHIPMODAL_JS } from '../src/shipmodal.ts';
import { DEVICES_VIEW_JS } from '../src/devicesview.ts';
import { APP_JS } from '../src/mobile/webapp.ts';
import { APP_CSS } from '../src/mobile/webcss.ts';
import { renderDashboard } from '../src/dashboard.ts';

// Every loading state shows the app's loading mark (src/logo.ts) beside its short label, so a
// panel never sits blank or as static text while data loads.
describe('loading states use loadingMark', () => {
  const views: Record<string, string> = {
    orch: ORCH_VIEW_JS, settings: SETTINGS_VIEW_JS, update: UPDATE_VIEW_JS, home: HOME_VIEW_JS, sched: SCHED_VIEW_JS,
    personas: PERSONAS_VIEW_JS, jump: JUMP_VIEW_JS, watcher: WATCHER_VIEW_JS, ship: SHIPMODAL_JS, devices: DEVICES_VIEW_JS,
  };

  it('no view leaves a bare loading label', () => {
    for (const [name, js] of Object.entries(views)) {
      expect(js, name).not.toMatch(/>\s*loading…</i);
      expect(js, name).not.toMatch(/>\s*Loading\.<\/div/);
      expect(js, name).not.toContain('${');
      expect(js, name).not.toContain('`');
    }
  });

  it('the orchestrator feed, settings tabs and Home show the mark', () => {
    expect(ORCH_VIEW_JS).toContain(`'<p class="muted">'+loadingMark(14)+'loading…</p>'`);
    expect(ORCH_VIEW_JS).toContain(`eb.innerHTML=loadingMark(14)+'Loading…'`);
    expect(SETTINGS_VIEW_JS.match(/loadingMark\(14\)\+'loading…/g)!.length).toBeGreaterThanOrEqual(6);
    expect(UPDATE_VIEW_JS).toContain(`loadingMark(14)+'loading…`);
    expect(DEVICES_VIEW_JS).toContain(`loadingMark(14)+'loading…`);
    expect(HOME_VIEW_JS).toContain(`loadingMark(14)+'Loading.`);
    expect(SCHED_VIEW_JS).toContain(`loadingMark(14)+'Loading.`);
    expect(PERSONAS_VIEW_JS).toContain(`loadingMark(14)+'Loading.`);
    expect(JUMP_VIEW_JS).toContain(`loadingMark(14)+'Searching archived chats…`);
    expect(WATCHER_VIEW_JS).toContain(`loadingMark(14)+'Loading...'`);
    expect(SHIPMODAL_JS).toContain(`loadingMark(14)+'Loading…'`);
    expect(SHIPMODAL_JS).toContain(`loadingMark(12)+'loading…`);
  });

  it('the dashboard page defines loadingMark once and uses it for its detail panes', () => {
    const html = renderDashboard([], 1);
    expect(html.match(/function loadingMark\(/g)!.length).toBe(1);
    expect(html).toContain(`$('#mmsgs').innerHTML='<p class="muted">'+loadingMark(14)+'loading…</p>'`);
    expect(html).toContain(`'<div class="dempty">'+loadingMark(12)+'loading…</div>'`);
    expect(html).toContain(`loadingMark(12)+'checking '+esc(pr.ref)`);
    expect(html).toContain(`loadingMark(12)+'loading the thread…`);
    expect(html).toContain(`loadingMark(14)+'Scanning every repo`);
  });

  it('the phone app shows the mark for its loading states', () => {
    expect(APP_JS).toContain("function loadingRow(label)");
    expect(APP_JS).toContain("loadingRow('Loading…')");
    expect(APP_JS).toContain("SEARCH.smart ? 'Asking Claude…' : 'Searching…'");
    expect(APP_JS).toContain("st === 'sending' ? icon('loading')");
    expect(APP_JS).toContain('lmkp-m');
    expect(APP_JS).not.toMatch(/class: 'empty[^']*', text: 'Loading…'/);
    expect(APP_CSS).toContain('lmk-weave');
  });
});
