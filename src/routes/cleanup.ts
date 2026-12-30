import { cleanupNow, cleanupStatus, closeIdleChat, stopFlagged } from '../cleanup.ts';
import type { RouteCtx, RouteDef } from './index.ts';

// Settings > Clean up (src/cleanup.ts). A caller names trees by the ids the status
// gave it; every id is looked up and judged again in a fresh scan, so no route here
// can be used to end an arbitrary pid.

const fail = (ctx: RouteCtx, e: unknown) => ctx.json(500, { ok: false, detail: (e as Error).message.slice(0, 200) });

async function getStatus(ctx: RouteCtx): Promise<void> {
  try {
    ctx.json(200, { ok: true, ...(await cleanupStatus()) });
  } catch (e) {
    fail(ctx, e);
  }
}

async function postRun(ctx: RouteCtx): Promise<void> {
  const b = await ctx.body();
  if (!Array.isArray(b?.ids) || !b.ids.every((x) => typeof x === 'string')) return ctx.json(400, { ok: false, detail: 'ids is required' });
  try {
    ctx.json(200, { ok: true, ...(await cleanupNow(b.ids as string[])) });
  } catch (e) {
    fail(ctx, e);
  }
}

async function postStop(ctx: RouteCtx): Promise<void> {
  const b = await ctx.body();
  if (typeof b?.id !== 'string') return ctx.json(400, { ok: false, detail: 'id is required' });
  try {
    ctx.json(200, { ok: true, ...(await stopFlagged(b.id)) });
  } catch (e) {
    fail(ctx, e);
  }
}

async function postCloseChat(ctx: RouteCtx): Promise<void> {
  const b = await ctx.body();
  if (typeof b?.id !== 'string') return ctx.json(400, { ok: false, detail: 'id is required' });
  try {
    const r = await closeIdleChat(b.id);
    ctx.json(r.ok ? 200 : 409, r);
  } catch (e) {
    fail(ctx, e);
  }
}

export const routes: RouteDef[] = [
  { method: 'GET', path: '/api/cleanup', kind: 'read', handler: getStatus },
  { method: 'POST', path: '/api/cleanup/run', kind: 'browser', handler: postRun },
  { method: 'POST', path: '/api/cleanup/stop', kind: 'browser', handler: postStop },
  { method: 'POST', path: '/api/cleanup/close-chat', kind: 'browser', handler: postCloseChat },
];
