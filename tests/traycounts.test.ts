import { describe, expect, it } from 'vitest';
import { countChats, trayTitle } from '../src/traycounts.ts';

const c = (working: boolean, waiting: boolean, standing = false) => ({ working, waiting, standing });

describe('menu bar counts', () => {
  it('counts each chat once and every chat in the total', () => {
    expect(countChats([c(true, true), c(true, false), c(false, true), c(false, false), c(false, true, true)])).toEqual({ live: 5, working: 2, yourTurn: 1 });
  });
  it('writes the title', () => {
    expect(trayTitle({ live: 25, working: 4, yourTurn: 10, watchers: 4 })).toBe(' ⚡4 🔵10 ◉4 · 25');
    expect(trayTitle({ live: 3, working: 0, yourTurn: 0 })).toBe(' 3');
    expect(trayTitle({ live: 0, working: 0, yourTurn: 0 })).toBe('');
  });
});
