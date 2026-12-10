import { describe, expect, it, beforeEach } from 'vitest';
import { buildSuggestPrompt, clearSuggestCache, parseReplies, suggestReplies, SUGGEST } from '../src/mobile/suggest.ts';

beforeEach(clearSuggestCache);

describe('quick replies written for the chat', () => {
  it('reads three replies out of a model answer', () => {
    expect(parseReplies('Here:\n["Try tick on release", "Use a sound",  "Leave it  visual", "extra"]')).toEqual(['Try tick on release', 'Use a sound', 'Leave it visual']);
    expect(parseReplies('no json')).toEqual([]);
    expect(parseReplies('[1, "", "a", "a", "' + 'x'.repeat(80) + '"]')).toEqual(['a']);
  });

  it('asks about the end of a long message and names the topic', () => {
    const p = buildSuggestPrompt('START' + 'x'.repeat(SUGGEST.tailChars) + 'Which one?', 'Loom haptics');
    expect(p).toContain('Which one?');
    expect(p).not.toContain('START');
    expect(p).toContain('Loom haptics');
  });

  it('asks once per message, and falls back to nothing on a bad answer or a failure', async () => {
    let n = 0;
    const good = async () => (n++, '["Ship it", "Run the tests", "Not yet"]');
    const [a, b] = await Promise.all([suggestReplies('Done. Ship?', '', good, {}), suggestReplies('Done. Ship?', '', good, {})]);
    expect(a).toEqual(['Ship it', 'Run the tests', 'Not yet']);
    expect(b).toEqual(a);
    expect(await suggestReplies('Done. Ship?', '', good, {})).toEqual(a);
    expect(n).toBe(1);
    expect(await suggestReplies('other', '', async () => '["only one"]', {})).toEqual([]);
    expect(await suggestReplies('third', '', async () => Promise.reject(new Error('x')), {})).toEqual([]);
    expect(await suggestReplies('  ', '', good, {})).toEqual([]);
  });
});

// The desktop asks for the same three by pane, for the row under its embedded terminal.
describe('quick replies for the chat in a pane', () => {
  it('finds the chat by its pane, answers only when the agent spoke last, and gives nothing for an unknown pane', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { setMobileDeps, suggestForPane } = await import('../src/mobile/api.ts');
    clearSuggestCache();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-sug-'));
    const jsonl = path.join(dir, 's1.jsonl');
    const line = (type: string, content: unknown) => JSON.stringify({ type, uuid: type + Math.random(), timestamp: new Date().toISOString(), sessionId: 's1', message: { role: type, content } }) + '\n';
    fs.writeFileSync(jsonl, line('user', 'ship it?') + line('assistant', [{ type: 'text', text: 'Tests are green. Shall I push to main?' }]));
    let asked = 0;
    const chat = { agent: 'claude', session_id: 's1', title: 'Ship', project: '', state: 'your_turn', jsonl_path: jsonl, last_active_at: 0, last_turn_at: 0, live: { pane_id: '%7' } };
    const prev = setMobileDeps({
      chats: () => [chat as never],
      withDb: (() => '') as never,
      claude: async () => {
        asked++;
        return '["Yes, push to main", "Hold off for now", "Show me the diff first"]';
      },
    });
    try {
      expect(await suggestForPane('%7')).toEqual(['Yes, push to main', 'Hold off for now', 'Show me the diff first']);
      expect(await suggestForPane('%8')).toEqual([]);
      fs.appendFileSync(jsonl, line('user', 'Yes, push to main'));
      expect(await suggestForPane('%7')).toEqual([]);
      expect(asked).toBe(1);
    } finally {
      setMobileDeps(prev);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
