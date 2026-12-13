import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { _configureScanCache, chatEditedFiles, chatEditedFilesAsync, persistScanCache, scanCacheStats, scanTranscript, scanTranscriptAsync } from '../src/sessionscan.ts';

let dir = '';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scancache-'));
  _configureScanCache({ reset: true, persistPath: null, maxEntries: 1500, maxBytes: 96 * 1024 * 1024 });
});
afterEach(() => {
  _configureScanCache({ reset: true, persistPath: null, maxEntries: 1500, maxBytes: 96 * 1024 * 1024 });
  fs.rmSync(dir, { recursive: true, force: true });
});

const at = (i: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString();
function line(i: number): string {
  // Multi-byte text and long padding, so chunk edges land inside characters and lines.
  const text = `ünïcødé ✓ 漢字 reply ${i} ` + 'x'.repeat(i % 7 === 0 ? 3000 : 40);
  const content: any[] = [{ type: 'text', text }, { type: 'tool_use', id: `t${i}`, name: 'Edit', input: { file_path: `/repo/f${i % 50}.ts` } }];
  if (i % 11 === 0) content.push({ type: 'tool_use', id: `b${i}`, name: 'Bash', input: { command: `echo hi > /repo/out${i}.txt`, run_in_background: true, description: `job ${i}` } });
  if (i % 13 === 0) content.push({ type: 'tool_use', id: `td${i}`, name: 'TodoWrite', input: { todos: [{ content: `todo ${i}`, status: 'in_progress' }] } });
  return JSON.stringify({ type: 'assistant', cwd: '/repo', timestamp: at(i), message: { content } });
}
function transcript(n: number, from = 0): string {
  let s = '';
  for (let i = from; i < from + n; i++) s += line(i) + '\n';
  return s;
}

describe('scanTranscriptAsync', () => {
  it('matches the sync scan exactly on a multi-MB transcript, appends and a torn last line included', async () => {
    const a = path.join(dir, 'a.jsonl');
    const b = path.join(dir, 'b.jsonl');
    const body = transcript(4000); // ~3 MB: several async chunks
    expect(body.length).toBeGreaterThan(2 * 1024 * 1024);
    const torn = line(4000);
    for (const f of [a, b]) fs.writeFileSync(f, body + torn.slice(0, 50));
    const sync1 = structuredClone(scanTranscript(a));
    const async1 = structuredClone(await scanTranscriptAsync(b));
    expect(async1).toEqual(sync1);
    expect(Object.keys(sync1.editedFiles)).toHaveLength(50 + Math.ceil(4000 / 11));
    for (const f of [a, b]) fs.appendFileSync(f, torn.slice(50) + '\n' + transcript(30, 4001));
    expect(await scanTranscriptAsync(b)).toEqual(scanTranscript(a));
    expect(scanTranscript(a).lastAssistant?.text).toContain('reply 4030');
    // And the whole-chat merge agrees.
    expect(await chatEditedFilesAsync(b, dir)).toEqual(chatEditedFiles(a, dir));
  });

  it('a sync read during an async scan sees a consistent prefix, never double-reads', async () => {
    const f = path.join(dir, 'c.jsonl');
    fs.writeFileSync(f, transcript(4000));
    const p = scanTranscriptAsync(f);
    await new Promise((r) => setImmediate(r));
    const mid = scanTranscript(f); // busy: whatever the async scan has reached
    expect(Object.keys(mid.editedFiles).length).toBeLessThanOrEqual(50 + Math.ceil(4000 / 11));
    const done = await p;
    _configureScanCache({ reset: true });
    expect(structuredClone(done)).toEqual(structuredClone(scanTranscript(f)));
  });
});

describe('the scan cache LRU', () => {
  it('is bounded by entry count and keeps the recently used', () => {
    _configureScanCache({ maxEntries: 3 });
    const files = [0, 1, 2, 3, 4].map((i) => {
      const f = path.join(dir, `${i}.jsonl`);
      fs.writeFileSync(f, transcript(5, i * 10));
      return f;
    });
    scanTranscript(files[0]);
    scanTranscript(files[1]);
    scanTranscript(files[2]);
    scanTranscript(files[0]); // hot
    scanTranscript(files[3]);
    scanTranscript(files[4]);
    expect(scanCacheStats().keys.sort()).toEqual([files[0], files[3], files[4]].sort());
  });

  it('is bounded by approximate bytes', () => {
    _configureScanCache({ maxBytes: 64 * 1024 });
    for (let i = 0; i < 20; i++) {
      const f = path.join(dir, `big${i}.jsonl`);
      fs.writeFileSync(f, transcript(30, i * 100)); // a 3000-char last reply now and then
      scanTranscript(f);
    }
    const s = scanCacheStats();
    expect(s.bytes).toBeLessThanOrEqual(64 * 1024);
    expect(s.entries).toBeLessThan(20);
    expect(s.entries).toBeGreaterThan(0);
  });
});

describe('scan cache persistence', () => {
  it('a restart resumes from the saved offset instead of rescanning', async () => {
    const store = path.join(dir, 'scan-cache.json');
    const f = path.join(dir, 'p.jsonl');
    fs.writeFileSync(f, transcript(200));
    _configureScanCache({ persistPath: store });
    const first = structuredClone(await scanTranscriptAsync(f));
    await persistScanCache();
    expect(fs.existsSync(store)).toBe(true);

    // Same inode, same size, different bytes: only a resumed (not rescanned) cache still answers `first`.
    const fd = fs.openSync(f, 'r+');
    fs.writeSync(fd, Buffer.from(' '.repeat(200)), 0, 200, 0);
    fs.closeSync(fd);
    _configureScanCache({ reset: true, persistPath: store }); // the restart
    expect(structuredClone(await scanTranscriptAsync(f))).toEqual(first);

    // Appends after the restart still land.
    fs.appendFileSync(f, line(999) + '\n');
    expect((await scanTranscriptAsync(f)).lastAssistant?.text).toContain('reply 999');

    // A replaced file (new inode) starts over.
    fs.rmSync(f);
    fs.writeFileSync(f, transcript(3, 500));
    expect(Object.keys((await scanTranscriptAsync(f)).editedFiles).sort()).toEqual(['/repo/f0.ts', '/repo/f1.ts', '/repo/f2.ts']);
  });
});
