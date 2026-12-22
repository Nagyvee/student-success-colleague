import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* On 21 December 2026 the server's disk filled up. A file saved in place is
 * emptied and then filled, so a save that failed there could leave the leads
 * or the settings cut short, and the next start would load them as nothing
 * and copy that over the database. Now a save is whole or not at all, and a
 * file that cannot be read is moved aside, never loaded as empty. */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thuso-safefile-'));
process.chdir(dir);
for (const k of ['DATABASE_URL', 'PGHOST', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) delete process.env[k];

type M = {
  sf: typeof import('../src/lib/engine/safeFile'); doc: typeof import('../src/lib/engine/tenantDoc'); persist: typeof import('../src/lib/engine/persist');
  ctx: typeof import('../src/lib/auth/tenantContext'); hb: typeof import('../src/lib/engine/heartbeat');
};
let m: M;
const data = (...p: string[]) => path.join(dir, '.data', ...p);
const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const asideOf = (file: string) => fs.readdirSync(path.dirname(file)).filter((f) => f.startsWith(`${path.basename(file)}.broken-`));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  // Written before anything is loaded: the time from "before this start".
  put(data('heartbeat.json'), JSON.stringify({ at: 1_700_000_000_000 }));
  m = {
    sf: await import('../src/lib/engine/safeFile'), doc: await import('../src/lib/engine/tenantDoc'), persist: await import('../src/lib/engine/persist'),
    ctx: await import('../src/lib/auth/tenantContext'), hb: await import('../src/lib/engine/heartbeat'),
  };
});

test('a save that fails leaves the last good copy whole, and no half-written file behind', () => {
  const file = data('leads-safe.json');
  m.sf.writeFileSafe(file, JSON.stringify({ leads: [1, 2, 3] }));
  // The file beside it cannot be made (as when the disk is full): the save fails, the old copy stays.
  fs.mkdirSync(`${file}.${process.pid}.tmp`);
  assert.throws(() => m.sf.writeFileSafe(file, JSON.stringify({ leads: [] })));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { leads: [1, 2, 3] });
  fs.rmdirSync(`${file}.${process.pid}.tmp`);
  m.sf.writeFileSafe(file, JSON.stringify({ leads: [1, 2, 3, 4] }));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { leads: [1, 2, 3, 4] });
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('leads-safe') && f.endsWith('.tmp')), []);
});

test('a file cut short is moved aside and kept, never read as empty', () => {
  const file = data('cut.json');
  put(file, '{"leads":[{"name":"Thandi"},{"na');
  const r = m.sf.readJsonFile(file);
  assert.ok('broken' in r);
  assert.equal(fs.existsSync(file), false, 'gone from its place, so the database copy is the one used');
  assert.equal(asideOf(file).length, 1);
  assert.equal(fs.readFileSync(path.join(path.dirname(file), asideOf(file)[0]), 'utf8'), '{"leads":[{"name":"Thandi"},{"na', 'kept as it was, for a person to look at');
  assert.deepEqual(m.sf.readJsonFile(data('none.json')), { missing: true });
  put(data('empty.json'), '');
  assert.ok('broken' in m.sf.readJsonFile(data('empty.json')), 'an emptied file is broken, not "nothing saved yet"');
});

test('a store whose file is damaged starts from its stand-in, keeps the damaged file, and saves again once it has nothing to recover from', () => m.ctx.withTenant('default', async () => {
  put(data('outage-doc.json'), '{"items":[1,2,');
  const d = m.doc.tenantDoc<{ items: number[] }>('outage-doc', () => ({ items: [] }));
  assert.deepEqual(d.get(), { items: [] });
  assert.equal(asideOf(data('outage-doc.json')).length, 1);
  await d.hydrate();
  // No database here: nothing to recover from, so it carries on and saves.
  d.get().items.push(7);
  d.save();
  await wait(600);
  assert.deepEqual(JSON.parse(fs.readFileSync(data('outage-doc.json'), 'utf8')), { items: [7] });
}));

test('the office archive cut short does not count as one, so the database copy is merged in', () => m.ctx.withTenant('default', () => {
  put(data('world.json'), '{"inbox":[{"id":"a"');
  assert.equal(m.persist.loadArchive('default'), null);
  assert.equal(m.persist.hasArchive('default'), false);
}));

test('the heartbeat: the time from before this start is kept, then it is written again', () => {
  assert.equal(m.hb.aliveBeforeStart(), 1_700_000_000_000);
  const now = Date.now();
  m.hb.beat(now);
  assert.equal(JSON.parse(fs.readFileSync(data('heartbeat.json'), 'utf8')).at, now);
  assert.equal(m.hb.aliveBeforeStart(), 1_700_000_000_000, 'still the time from before this start');
});
