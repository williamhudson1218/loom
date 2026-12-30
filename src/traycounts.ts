// The menu bar's numbers. `live` is every open chat Loom lists, the same rows the
// Overview's orbit counts, so the two agree; a chat that is neither working nor on
// your turn (done, a warning, no state yet) is in the total only.

export interface TrayCounts {
  live: number;
  working: number;
  yourTurn: number;
  watchers?: number;
}

export interface TrayChat {
  working: boolean;
  /** Its last summary says it is waiting on you. */
  waiting: boolean;
  /** A standing watcher chat: it counts as its watcher, not as your turn. */
  standing: boolean;
}

/** Each chat lands in one bucket: working wins, since the summary lags a chat that has started again. */
export function countChats(chats: TrayChat[]): TrayCounts {
  const working = chats.filter((c) => c.working).length;
  return { live: chats.length, working, yourTurn: chats.filter((c) => !c.working && c.waiting && !c.standing).length };
}

export function trayTitle(c: TrayCounts): string {
  const parts: string[] = [];
  if (c.working) parts.push(`⚡${c.working}`);
  if (c.yourTurn) parts.push(`🔵${c.yourTurn}`);
  if (c.watchers) parts.push(`◉${c.watchers}`);
  if (c.live) parts.push(`${parts.length ? '· ' : ''}${c.live}`);
  return parts.length ? ' ' + parts.join(' ') : '';
}
