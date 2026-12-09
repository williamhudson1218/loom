import { describe, it, expect } from 'vitest';
import { renderDashboard } from '../src/dashboard.ts';
import { PERSONAS_PURE_JS, PERSONAS_VIEW_CSS, PERSONAS_VIEW_HTML, PERSONAS_VIEW_JS } from '../src/personasview.ts';

const api = new Function(
  `${PERSONAS_PURE_JS}; return {agStateLabel,agHandleFrom,agHandleOk,agParseAt,agKindOf,agPickQuery,agPickApply,agPickerItems,agRunning,agHasOther,agDecisionLine,agDecisionWhat,agMemFrom,agPlural,agSugToast,agSugBased,agSugMoves,agSugPrefill};`,
)() as Record<string, (...a: any[]) => any>;

const personas = [
  { id: 'p1', handle: 'kit', name: 'Kit', area: 'Releases and CI', avatar_svg: '<svg/>' },
  { id: 'p2', handle: 'juno', name: 'Juno', area: 'Billing and invoices', avatar_svg: '<svg/>' },
];

describe('agent handles', () => {
  it('derives a handle from a name', () => {
    expect(api.agHandleFrom('Kit')).toBe('kit');
    expect(api.agHandleFrom('  3 Mara-Lee 2 ')).toBe('maralee2');
    expect(api.agHandleFrom('A very long agent name indeed')).toHaveLength(20);
    expect(api.agHandleFrom('123')).toBe('');
  });
  it('checks the server rule', () => {
    for (const ok of ['kit', 'ab', 'k1t', 'a'.repeat(20)]) expect(api.agHandleOk(ok)).toBe(true);
    for (const bad of ['', 'k', '1kit', 'Kit', 'ki-t', 'new', 'continue', 'a'.repeat(21)]) expect(api.agHandleOk(bad)).toBe(false);
  });
});

describe('@ parsing', () => {
  it('splits a leading @name from the message', () => {
    expect(api.agParseAt('@kit fix the build')).toEqual({ name: 'kit', rest: 'fix the build' });
    expect(api.agParseAt('@Blue-Vanilla\nhello')).toEqual({ name: 'blue-vanilla', rest: 'hello' });
    expect(api.agParseAt('@kit')).toEqual({ name: 'kit', rest: '' });
  });
  it('rejects text that is not an @ message', () => {
    for (const t of ['', 'kit', ' @kit hi', '@', '@ kit', '@kit! hi', 'mail me @kit']) expect(api.agParseAt(t)).toBeNull();
  });
  it('tells agents from running panes', () => {
    const panes = [{ name: 'blue-vanilla', title: 't' }];
    expect(api.agKindOf('kit', personas, panes)).toBe('agent');
    expect(api.agKindOf('blue-vanilla', personas, panes)).toBe('pane');
    expect(api.agKindOf('cozy-donut', personas, panes)).toBe('');
    expect(api.agKindOf('nobody', personas, panes)).toBe('');
  });
});

describe('@ picker', () => {
  it('opens only while the caret is in the first word', () => {
    expect(api.agPickQuery('@', 1)).toBe('');
    expect(api.agPickQuery('@ki', 3)).toBe('ki');
    expect(api.agPickQuery('@kit fix', 8)).toBeNull();
    expect(api.agPickQuery('@kit fix', 4)).toBe('kit');
    expect(api.agPickQuery('hello @kit', 10)).toBeNull();
    expect(api.agPickQuery('@kit', 0)).toBeNull();
  });
  it('filters agents by handle, name or area, then running panes', () => {
    const panes = [{ name: 'blue-vanilla', title: 'Fix login' }, { name: 'cozy-donut', title: 'Docs' }];
    expect(api.agPickerItems('', personas, panes).map((i: any) => i.handle)).toEqual(['kit', 'juno', 'blue-vanilla', 'cozy-donut']);
    expect(api.agPickerItems('ju', personas, panes).map((i: any) => i.handle)).toEqual(['juno']);
    expect(api.agPickerItems('bill', personas, panes).map((i: any) => i.handle)).toEqual(['juno']);
    expect(api.agPickerItems('blue', personas, panes).map((i: any) => i.kind)).toEqual(['pane']);
    expect(api.agPickerItems('zz', personas, panes)).toEqual([]);
  });
  it('completes the first word and keeps the rest of the text', () => {
    expect(api.agPickApply('@k', 'kit')).toEqual({ value: '@kit ', caret: 5 });
    expect(api.agPickApply('@k fix the build', 'kit')).toEqual({ value: '@kit fix the build', caret: 5 });
    expect(api.agPickApply('@', 'juno')).toEqual({ value: '@juno ', caret: 6 });
  });
});

describe('decision line', () => {
  const title = (sid: string) => ({ s1: 'Codesign cert renewal' } as Record<string, string>)[sid] || '';
  it('says what a resume did and offers the opposite', () => {
    const l = api.agDecisionLine({ origin: 'new', from_session_id: 's1', decision: { decision: 'resume', rule: 'work_item', reason: 'your message names PR #482.' } }, title, true);
    expect(l).toEqual({ pre: 'Continued from ', link: { sid: 's1', title: 'Codesign cert renewal' }, post: '. Why: your message names PR #482.', btn: 'Start new instead' });
  });
  it('words a resume or relay with no earlier chat to name', () => {
    const r = api.agDecisionLine({ origin: 'new', from_session_id: '', decision: { decision: 'relay', rule: 'pane_name', reason: 'you named the pane.' } }, title, true);
    expect(r.pre).toBe('Sent into this running chat.');
    expect(r.link).toBeNull();
    expect(r.btn).toBe('Start new instead');
  });
  it('offers to continue only when the agent has another chat', () => {
    const d = { origin: 'new', from_session_id: '', decision: { decision: 'new', rule: 'default', reason: 'no recent chat matched.' } };
    expect(api.agDecisionLine(d, title, true)).toEqual({ pre: 'New chat. Why: no recent chat matched.', link: null, post: '', btn: 'Continue the previous chat instead' });
    expect(api.agDecisionLine(d, title, false).btn).toBe('');
  });
  it('says a handoff started new, with no switch button', () => {
    const l = api.agDecisionLine({ origin: 'handoff', from_session_id: 's1', decision: { decision: 'handoff', rule: 'too_old', reason: 'it was 12 days old.' } }, title, true);
    expect(l.pre).toBe('Started new with a handoff from ');
    expect(l.link.title).toBe('Codesign cert renewal');
    expect(l.post).toBe('. Why: it was 12 days old.');
    expect(l.btn).toBe('');
  });
  it('says nothing when no decision was logged', () => {
    expect(api.agDecisionLine(null, title, true)).toBeNull();
    expect(api.agDecisionLine({ origin: 'new', from_session_id: '', decision: null }, title, true)).toBeNull();
  });
});

describe('agent chats and memory', () => {
  it('finds running chats of one agent, newest first', () => {
    const pcs = { 'claude:a': { persona_id: 'p1' }, 'claude:b': { persona_id: 'p1' }, 'claude:c': { persona_id: 'p2' }, 'claude:d': { persona_id: 'p1' } };
    const live = { 'claude:a': {}, 'claude:b': {}, 'claude:c': {} };
    const chats = [{ agent: 'claude', session_id: 'a', last_active_at: 1 }, { agent: 'claude', session_id: 'b', last_active_at: 5 }, { agent: 'claude', session_id: 'c', last_active_at: 9 }, { agent: 'claude', session_id: 'd', last_active_at: 7 }];
    expect(api.agRunning('p1', pcs, live, chats).map((c: any) => c.session_id)).toEqual(['b', 'a']);
    expect(api.agRunning('p3', pcs, live, chats)).toEqual([]);
    expect(api.agHasOther('p1', 'claude:a', pcs)).toBe(true);
    expect(api.agHasOther('p2', 'claude:c', pcs)).toBe(false);
  });
  it('labels where a memory line came from', () => {
    const rel = () => '3d ago';
    expect(api.agMemFrom({ source: 'user', created_at: 1 }, () => '', rel)).toBe('From you · 3d ago');
    expect(api.agMemFrom({ source: 'review', created_at: 1 }, () => '', rel)).toBe('From the nightly review · 3d ago');
    expect(api.agMemFrom({ source: 'chat', source_session_id: 's1', created_at: 1 }, () => 'Codesign', rel)).toBe('From Codesign · 3d ago');
    expect(api.agMemFrom({ source: 'chat', source_session_id: 'x', created_at: 0 }, () => '', rel)).toBe('From a chat');
  });
  it('names states and decisions', () => {
    expect(api.agStateLabel('your_turn')).toBe('Your turn');
    expect(api.agStateLabel('asleep')).toBe('Asleep');
    expect(api.agDecisionWhat('handoff').t).toBe('New chat, with handoff');
  });
});

describe('suggestions', () => {
  const split = { id: 2, kind: 'split', agent_name: 'Mario', payload: { agent_id: 'p1', keep: { area: 'Releases' }, new: { name: 'Ci', handle: 'ci', area: 'CI health', brief: 'Keep it green.' }, move: [1, 2, 3] } };
  const fresh = { id: 1, kind: 'new', payload: { name: 'Lex', handle: 'lex', area: 'Contracts', brief: 'B', chats: ['a'] } };
  it('words the toast after looking', () => {
    expect(api.agSugToast({ ok: true, added: 2 })).toBe('2 new suggestions');
    expect(api.agSugToast({ ok: true, added: 1 })).toBe('1 new suggestion');
    expect(api.agSugToast({ ok: true, added: 0, skipped: '' })).toBe('Nothing to suggest right now');
    expect(api.agSugToast({ ok: true, added: 0, skipped: 'little' })).toBe('Nothing to suggest right now');
    expect(api.agSugToast({ ok: true, added: 0, skipped: 'open' })).toContain('already waiting');
    expect(api.agSugToast({ ok: false })).toBe('Could not look for suggestions');
    expect(api.agSugToast(null)).toBe('Could not look for suggestions');
  });
  it('counts the chats and memory lines a card is based on', () => {
    expect(api.agSugBased(fresh)).toBe('Based on 1 chat');
    expect(api.agSugBased({ payload: { chats: ['a', 'b'] } })).toBe('Based on 2 chats');
    expect(api.agSugMoves(split)).toBe('Moves 3 memory lines');
    expect(api.agSugMoves({ payload: { move: [1] } })).toBe('Moves 1 memory line');
    expect(api.agSugMoves({ payload: { move: [] } })).toBe('');
    expect(api.agPlural(0, 'chat', 'chats')).toBe('0 chats');
  });
  it('prefills the New agent form from a suggestion', () => {
    expect(api.agSugPrefill(fresh)).toEqual({ name: 'Lex', handle: 'lex', area: 'Contracts', brief: 'B', note: '', split: false });
    const p = api.agSugPrefill(split);
    expect(p).toMatchObject({ name: 'Ci', handle: 'ci', area: 'CI health', brief: 'Keep it green.', split: true });
    expect(p.note).toBe('Mario keeps: Releases. Moves 3 memory lines to the new agent. Its chats stay with Mario.');
  });
  it('is wired into the Agents tab: a block above the list, a look button, a form that posts to accept, a dot on the tab', () => {
    expect(PERSONAS_VIEW_HTML).toContain('data-ag="suglook"');
    expect(PERSONAS_VIEW_HTML).toContain('Look for suggestions');
    for (const bit of ['Suggestions', '/api/personas/suggest/run', '/api/personas/suggest/dismiss', '/api/personas/suggest/accept', 'data-ag="sugyes"', 'data-ag="sugno"', 'Dismiss']) expect(PERSONAS_VIEW_JS).toContain(bit);
    expect(PERSONAS_VIEW_CSS).toContain('.agsugdot');
    const html = renderDashboard([], Date.now(), {}, 'claude', [], [], 'tok');
    expect(html).toContain('agsugdot');
    expect(html).toContain('DATA.agent_suggestions=d.agent_suggestions');
  });
  it('never says persona to the user', () => {
    const visible = PERSONAS_VIEW_HTML + (PERSONAS_VIEW_JS.match(/'[^']*'/g) ?? []).join(' ');
    expect(visible.toLowerCase()).not.toContain('persona ');
    expect(visible).not.toMatch(/[Pp]ersona\b(?!s?\/)/);
  });
});

describe('view strings', () => {
  it('hold no backslash, backtick or dollar-brace, and no regex literal', () => {
    for (const src of [PERSONAS_VIEW_CSS, PERSONAS_VIEW_HTML, PERSONAS_VIEW_JS]) {
      expect(src).not.toContain('\\');
      expect(src).not.toContain('`');
      expect(src).not.toContain('${');
    }
  });
  it('parses as page JS and is spliced into the dashboard', () => {
    expect(() => new Function(PERSONAS_VIEW_JS)).not.toThrow();
    const html = renderDashboard([], Date.now(), {}, 'claude', [], [], 'tok');
    expect(html).toContain('id="agents-section"');
    expect(html).toContain('id="agentpin"');
    expect(html).toContain("'agents','◍ Agents'");
  });
});
