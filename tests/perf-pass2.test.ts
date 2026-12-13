import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.ts'), 'utf-8');

describe('perf pass 2: no idle snapshot churn, no blocking board build', () => {
  it('the 1 s outbox watch skips its snapshot when no draft is pending', () => {
    const tick = src.slice(src.indexOf('const watchOutbox = guardTick('), src.indexOf("setInterval(() => void watchOutbox(), 1_000)"));
    expect(tick).toMatch(/some\(\(d\) => d\.status === 'pending'\)\) return;\s*await snapshotAsync\(\);/);
  });
  it('the board poll builds its snapshot off the main thread', () => {
    const route = src.slice(src.indexOf("url.pathname === '/api/data'"), src.indexOf("url.pathname === '/api/detail'"));
    expect(route).toContain('snapshotAsync().then(');
    expect(route).not.toMatch(/=\s*snapshot\(\)/);
  });
});
