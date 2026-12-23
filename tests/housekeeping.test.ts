import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* The server's disk filled up on 21 December 2026 and everything stopped.
 * Thuso now removes its own old files every hour (video audio nobody played
 * in 30 days, logs after 14 days, backups beyond 7), more when the disk is
 * nearly full, and says so first, in red, in the report. Never its data. */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thuso-housekeeping-'));
process.chdir(dir);
for (const k of ['DATABASE_URL', 'PGHOST', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) delete process.env[k];

type M = { ctx: typeof import('../src/lib/auth/tenantContext'); hk: typeof import('../src/lib/engine/housekeeping'); pr: typeof import('../src/lib/engine/problems') };
let m: M;
const T = <R>(fn: () => Promise<R> | R) => m.ctx.withTenant('default', fn);
const DAY = 86_400_000;
const NOW = Date.parse('2026-12-22T08:00:00Z');
const GB = 1024 ** 3;

before(async () => {
  m = { ctx: await import('../src/lib/auth/tenantContext'), hk: await import('../src/lib/engine/housekeeping'), pr: await import('../src/lib/engine/problems') };
});

/** A file of `kb` kilobytes, last written `days` ago. */
function file(rel: string, days: number, kb = 4): string {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Buffer.alloc(kb * 1024));
  const t = new Date(NOW - days * DAY);
  fs.utimesSync(p, t, t);
  return p;
}
const exists = (p: string) => fs.existsSync(p);

test('an ordinary hour: old audio, old logs and backups beyond 7 go; data and anything recent stay', () => T(async () => {
  const oldAudio = file('.data/media/default/pv_1/1-aaa.mp3', 40);
  const newAudio = file('.data/media/default/pv_1/2-bbb.mp3', 5);
  const oldLog = file('logs/thuso-2026-11-20.log', 20);
  const newLog = file('logs/thuso-2026-12-20.log', 2);
  const leads = file('.data/tenants/default/leads.json', 60);
  const backups = Array.from({ length: 9 }, (_, i) => file(`backups/thuso-data-2026-12-${String(10 + i).padStart(2, '0')}_0200.zip`, 12 - i));
  const r = await m.hk.housekeeping(dir, 'default', NOW, async () => 40 * GB);
  assert.equal(r.low, false);
  assert.ok(!exists(oldAudio) && exists(newAudio), 'audio nobody played in 30 days goes');
  assert.ok(!exists(oldLog) && exists(newLog), 'logs after 14 days');
  assert.ok(exists(leads), 'never the data');
  assert.deepEqual(backups.map(exists), [false, false, true, true, true, true, true, true, true], 'the newest 7 backups stay');
  assert.equal(r.removed, 4);
  assert.equal(m.pr.openProblems('default', NOW).some((p) => p.key === 'disk'), false, '40 GB free: nothing to say');
}));

test('a nearly full disk: more goes, and the report says it first, in red, with what to do', () => T(async () => {
  const audio = file('.data/media/default/pv_2/1-ccc.mp3', 5);
  const log = file('logs/thuso-2026-12-17.log', 5);
  const today = file('logs/thuso-2026-12-22.log', 0);
  const r = await m.hk.housekeeping(dir, 'default', NOW, async () => 2 * GB);
  assert.equal(r.low, true);
  assert.ok(!exists(audio) && !exists(log) && exists(today), 'audio and logs after 3 days');
  assert.equal(fs.readdirSync(path.join(dir, 'backups')).length, 2, 'the newest 2 backups');
  const disk = m.pr.openProblems('default', NOW).find((p) => p.key === 'disk');
  assert.ok(disk?.critical, 'critical at once');
  assert.match(disk!.why, /^Only 2\.0 GB free on the server's storage, after Thuso removed .* of its own old files\.$/);
  assert.match(m.pr.KINDS.disk.fix, /free-space\.ps1 -Apply/);
  assert.equal(Object.keys(m.pr.KINDS)[0], 'disk', 'said before anything else that fails because of it');
  // Space again: the warning is over.
  await m.hk.housekeeping(dir, 'default', NOW + 3_600_000, async () => 20 * GB);
  assert.equal(m.pr.openProblems('default', NOW + 3_600_000).some((p) => p.key === 'disk'), false);
}));

test('the rules, on their own', () => {
  const f = (file: string, days: number) => ({ file, size: 1, at: NOW - days * DAY });
  const lists = { audio: [f('a.mp3', 31), f('b.mp3', 29), f('c.json', 90)], logs: [f('x.log', 15), f('y.log', 13), f('z.txt', 90)], backups: [] };
  assert.deepEqual(m.hk.toRemove(lists, false, NOW).map((x) => x.file), ['a.mp3', 'x.log'], 'only mp3 and .log files');
  assert.deepEqual(m.hk.toRemove(lists, true, NOW).map((x) => x.file), ['a.mp3', 'b.mp3', 'x.log', 'y.log']);
});

test('free space can be read on this machine', async () => {
  const b = await m.hk.freeBytes(dir);
  assert.ok(b === null || b > 0);
});
