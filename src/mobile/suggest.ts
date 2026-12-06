import crypto from 'node:crypto';
import type { ClaudeRunner, RunnerOpts } from '../analyzer.ts';

// The phone's quick replies: three short things the person might say next, written by Haiku from
// the chat's last reply. Kept per reply text, so a chat is asked about once per reply; anything
// that goes wrong leaves the phone on its stock three.

export const SUGGEST = { count: 3, maxChars: 32, tailChars: 2500, keep: 200 } as const;

export function buildSuggestPrompt(lastReply: string, topic: string): string {
  const tail = lastReply.length > SUGGEST.tailChars ? lastReply.slice(-SUGGEST.tailChars) : lastReply;
  return [
    'A person is reading the last message from their coding agent on a phone. Write the three short replies they are most likely to tap next.',
    `Rules: exactly ${SUGGEST.count} replies, each at most ${SUGGEST.maxChars} characters, in the person's own voice, each a different move (for example approve, pick the option the agent recommended, ask for a specific follow-up, decline). Be specific to this message: name the option or thing, never a generic "Sounds good". If the message asks a question or offers choices, the replies answer it.`,
    'Answer with a JSON array of three strings and nothing else.',
    topic ? `What the chat is about: ${topic}` : '',
    'The agent\'s last message (its end, where any question is):',
    '<message>',
    tail,
    '</message>',
  ]
    .filter(Boolean)
    .join('\n');
}

/** The replies in a model answer: the first JSON array of strings found, cleaned, at most three; [] when there is none. */
export function parseReplies(raw: string): string[] {
  const m = /\[[\s\S]*\]/.exec(raw);
  if (!m) return [];
  let arr: unknown;
  try {
    arr = JSON.parse(m[0]);
  } catch {
    return [];
  }
  if (!Array.isArray(arr)) return [];
  const out: string[] = [];
  for (const v of arr) {
    if (typeof v !== 'string') continue;
    const s = v.replace(/\s+/g, ' ').trim();
    if (!s || s.length > SUGGEST.maxChars + 8 || out.includes(s)) continue;
    out.push(s);
    if (out.length === SUGGEST.count) break;
  }
  return out;
}

const cache = new Map<string, string[]>();
const running = new Map<string, Promise<string[]>>();

export function clearSuggestCache(): void {
  cache.clear();
  running.clear();
}

/** Three replies for this last message; [] when the model gave nothing usable (the phone keeps its stock ones). */
export async function suggestReplies(lastReply: string, topic: string, claude: ClaudeRunner, opts: RunnerOpts): Promise<string[]> {
  const text = lastReply.trim();
  if (!text) return [];
  const key = crypto.createHash('sha1').update(text).digest('hex');
  const hit = cache.get(key);
  if (hit) return hit;
  const going = running.get(key);
  if (going) return going;
  const p = (async () => {
    try {
      const r = parseReplies(await claude(buildSuggestPrompt(text, topic), opts));
      if (r.length === SUGGEST.count) {
        cache.set(key, r);
        if (cache.size > SUGGEST.keep) cache.delete(cache.keys().next().value as string);
      }
      return r.length === SUGGEST.count ? r : [];
    } catch {
      return [];
    } finally {
      running.delete(key);
    }
  })();
  running.set(key, p);
  return p;
}
