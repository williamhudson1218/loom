import { describe, it, expect } from 'vitest';
import vm from 'node:vm';
import { SETTINGS_VIEW_CSS, SETTINGS_VIEW_HTML, SETTINGS_VIEW_JS } from '../src/settingsview.ts';
import { UPDATE_VIEW_JS } from '../src/updateview.ts';
import { SETTINGS } from '../src/settingsSchema.ts';
import { renderDashboard } from '../src/dashboard.ts';

// Watchers keys belong to the Watchers editor (T20), which has its own view.
// auto_update is the Updates section's, drawn by src/updateview.ts.
const OTHER_VIEW = new Set(['watchers_enabled', 'watcher_brief_prune_days', 'watchers_ignore_self', 'auto_update']);

// Loom's own bookkeeping (ids it wrote itself); nothing a person could act on.
// slack_reconnect is written by a refused token refresh and reaches the page as
// /api/slack/status `reconnect` (the Reconnect Slack button and note).
const BOOKKEEPING = new Set(['orchestrator_session_id', 'orchestrator_pane_id', 'plugin_state', 'last_project_dir', 'slack_reconnect', 'google_accounts', 'agents_shelf']);

describe('settings view', () => {
  it('has no backslash, backtick or dollar-brace (it is spliced into a template string)', () => {
    for (const part of [SETTINGS_VIEW_CSS, SETTINGS_VIEW_HTML, SETTINGS_VIEW_JS]) {
      expect(part).not.toContain('\\');
      expect(part).not.toContain('`');
      expect(part).not.toContain('${');
    }
  });

  it('is valid script', () => {
    expect(() => new vm.Script(SETTINGS_VIEW_JS.split('__SX_KEYMAP__').join('[]'))).not.toThrow();
    expect(SETTINGS_VIEW_JS).not.toContain('__SX_KEYMAP__');
  });

  it('shows or edits every registry key outside Watchers', () => {
    const missing = SETTINGS.map((d) => d.key).filter((k) => !OTHER_VIEW.has(k) && !BOOKKEEPING.has(k) && k !== 'watcher_default_target' && !SETTINGS_VIEW_JS.includes("'" + k + "'"));
    expect(missing).toEqual([]);
    expect(SETTINGS_VIEW_JS).toContain("'watcher_default_target'");
  });

  it('the Updates section edits auto_update and names no person', () => {
    expect(UPDATE_VIEW_JS).toContain("'auto_update'");
    expect(UPDATE_VIEW_JS).not.toMatch(/Will\b|Tax Pilot|willhudson|loom-tp/);
  });

  it('names no person, company or personal path', () => {
    expect(SETTINGS_VIEW_JS).not.toMatch(/Will|Tax Pilot|Superset|willhudson|loom-tp/);
  });

  it('is spliced into the page with its sections', () => {
    const html = String((renderDashboard as any)({ chats: [], live: [] }));
    expect(html).toContain('id="settings-section"');
    expect(html).toContain("id:'helpers'");
    expect(html).toContain('DATA.archiveSearch');
  });
});
