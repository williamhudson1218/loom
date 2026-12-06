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
