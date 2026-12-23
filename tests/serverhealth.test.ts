import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* The server itself: its CPU, memory and storage. On 22–23 December 2026
 * something on the server held the CPU at 100% and Thuso only saw its own
 * calls time out, so it sent the team to check keys and billing. Now it
 * measures the three, tells every workspace (naming only CPU, memory or
 * storage), says when several services fail at once that it is the server,
 * and when it is over says what it was and what to look at first next time.
 * The outage itself gets one note in Discord, once. */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thuso-serverhealth-'));
process.chdir(dir);
for (const k of ['DATABASE_URL', 'PGHOST', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'SMTP_HOST']) delete process.env[k];
process.env.SENDING_PAUSED = 'false';
process.env.DISCORD_LEADS_WEBHOOK = 'https://discord.com/api/webhooks/123/abc';

type M = {
  ctx: typeof import('../src/lib/auth/tenantContext');
  acc: typeof import('../src/lib/auth/accounts');
  pr: typeof import('../src/lib/engine/problems');
  sh: typeof import('../src/lib/engine/serverHealth');
  al: typeof import('../src/lib/nurture/alerts');
  no: typeof import('../src/lib/nurture/notices');
  rep: typeof import('../src/lib/nurture/report');
};
let m: M;
const T = <R>(fn: () => Promise<R> | R) => m.ctx.withTenant('default', fn);
const MIN = 60_000;
const GB = 1024 ** 3;
const posts: { embeds: { title: string; description: string; color: number }[] }[] = [];
let discordUp = true;

before(async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input)).host !== 'discord.com') return realFetch(input, init);
    if (!discordUp) return new Response('{}', { status: 500 });
    posts.push(JSON.parse(String(init?.body || '{}')));
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  m = {
    ctx: await import('../src/lib/auth/tenantContext'), acc: await import('../src/lib/auth/accounts'), pr: await import('../src/lib/engine/problems'),
    sh: await import('../src/lib/engine/serverHealth'), al: await import('../src/lib/nurture/alerts'), no: await import('../src/lib/nurture/notices'),
    rep: await import('../src/lib/nurture/report'),
  };
});

// The machine, as the test makes it: CPU time counters, memory in use, free storage.
let t = 0;
let busy = 0;
let idle = 0;
let mem = 0.5;
let storage: number | null = 40 * GB;
const read = () => ({ busy, idle, memUsed: mem });
async function minutes(n: number, cpu: number, memUsed = 0.5, tid = 'default') {
  for (let i = 0; i < n; i++) {
    t += MIN;
    busy += cpu;
    idle += 100 - cpu;
    mem = memUsed;
    await m.sh.watchServer(tid, t, { read, measure: async () => storage });
  }
}
const open = (tid = 'default') => m.pr.openProblems(tid, t).map((p) => p.key);

beforeEach(() => T(() => {
  m.sh.resetServerWatch();
  for (const tid of ['default', 'acme']) for (const k of Object.keys(m.pr.KINDS) as (keyof typeof m.pr.KINDS)[]) m.pr.dropProblem(k, tid);
  posts.length = 0;
  discordUp = true;
  storage = 40 * GB;
  m.acc.updateTenantIntegrations('default', { liveOutreachEnabled: true, handoff: { reportOn: true, alertsOn: false } });
}));

test('the CPU: a few busy minutes are nothing; a quarter of an hour near 100% is, and it is over when it calms down', () => T(async () => {
  t = Date.parse('2026-12-24T08:00:00Z');
  await minutes(20, 20);
  await minutes(6, 100);
  assert.deepEqual(open(), [], 'a build or an update: a few minutes');
  await minutes(14, 98);
  assert.deepEqual(open(), ['cpu']);
  const cpu = m.pr.openProblems('default', t)[0];
  assert.ok(cpu.critical);
  assert.match(cpu.why, /^The server's CPU has been at (9\d|100)% on average for the last 15 minutes\.$/);
  // Still busy-ish (80%): not over yet.
  await minutes(10, 80);
  assert.deepEqual(open(), ['cpu']);
  await minutes(11, 15);
  assert.deepEqual(open(), [], 'calm for ten minutes: over');
  assert.deepEqual(m.pr.fixedProblems(t - 30 * MIN, t).map((p) => p.key), ['cpu']);
}));

test('the memory: full for a quarter of an hour, then over', () => T(async () => {
  t = Date.parse('2026-12-24T12:00:00Z');
  await minutes(16, 10, 0.95);
  assert.deepEqual(open(), ['memory']);
  assert.match(m.pr.openProblems('default', t)[0].why, /^The server's memory has been more than 90% full for the last 15 minutes \(up to 95%\)\.$/);
  await minutes(12, 10, 0.6);
  assert.deepEqual(open(), []);
}));

test('the storage: every workspace hears it, not only the first one', () => T(async () => {
  t = Date.parse('2026-12-24T16:00:00Z');
  storage = 3 * GB;
  await minutes(1, 10, 0.5, 'default');
  await minutes(1, 10, 0.5, 'acme');
  assert.deepEqual(open('default'), ['disk']);
  assert.deepEqual(open('acme'), ['disk']);
  assert.match(m.pr.openProblems('acme', t)[0].why, /^Only 3\.0 GB free on the server's storage\.$/);
  assert.equal(m.pr.KINDS.disk.what, 'The server\'s storage is almost full');
  storage = 20 * GB;
  await minutes(6, 10, 0.5, 'acme');
  assert.deepEqual(open('acme'), []);
}));

test('three services out of reach at once is the server, not three accounts; an account saying no is not', () => T(async () => {
  t = Date.parse('2026-12-25T08:00:00Z');
  await minutes(2, 10);
  m.pr.noteProblem('email', { why: 'ESOCKET: read ECONNRESET', sure: true }, 'default', t);
  m.pr.noteProblem('ai', { why: 'Your credit balance is too low', sure: true }, 'default', t);
  m.pr.noteProblem('mailbox', { why: 'Client network socket disconnected before secure TLS connection was established', sure: true }, 'default', t);
  await minutes(1, 10);
  assert.ok(!open().includes('server'), 'two out of reach, one account: not yet');
  m.pr.noteProblem('whatsapp_connect', { why: 'ManyChat did not answer: The operation was aborted due to timeout', sure: true }, 'default', t);
  await minutes(1, 10);
  assert.equal(open()[0], 'server', 'said first');
  assert.match(m.pr.openProblems('default', t)[0].why, /^ManyChat, sending emails and reading replies all failed at the same time \(no answer, or the connection dropped\)\.$|^Sending emails, reading replies and ManyChat all failed at the same time/);
  assert.match(m.pr.KINDS.server.fix, /CPU, memory and storage/);
  // In the report: the server first, and each service points at it.
  const r = m.rep.buildNurtureReport(t - 3_600_000, t + MIN, null);
  assert.match(r.fields[0].name, /Several services are failing at once: probably the server/);
  const email = r.fields.find((f) => /Emails are not going out/.test(f.name))!;
  assert.match(email.value, /Probably the server, not the account/);
  const ai = r.fields.find((f) => /The AI is not writing/.test(f.name))!;
  assert.doesNotMatch(ai.value, /Probably the server/, 'the AI account said no: that one is the account');
  m.pr.noteFine('email', 'default', t);
  m.pr.noteFine('mailbox', 'default', t);
  await minutes(1, 10);
  assert.ok(!open().includes('server'));
  m.pr.noteFine('ai', 'default', t);
  m.pr.noteFine('whatsapp_connect', 'default', t);
}));

test('Discord: a heads-up naming only the CPU, and when it is over what it was, what failed with it, and what to check next time', () => T(async () => {
  t = Date.parse('2026-12-27T08:00:00Z');
  await minutes(16, 99);
  m.pr.noteProblem('email', { why: 'ESOCKET: read ECONNRESET', sure: true }, 'default', t);
  // The other alerts are off (alertsOn false); the server's are on unless switched off.
  assert.equal(await m.al.alertProblems('default', t), 1);
  assert.equal(posts[0].embeds[0].title, '🚨 Critical: The server\'s CPU is overloaded');
  assert.match(posts[0].embeds[0].description, /Why: The server's CPU has been at \d+% on average for the last 15 minutes\./);
  assert.match(posts[0].embeds[0].description, /Task Manager and sort by CPU/);
  await minutes(11, 10);
  m.pr.noteFine('email', 'default', t);
  assert.equal(await m.al.alertProblems('default', t), 1);
  const done = posts[1].embeds[0];
  assert.equal(done.title, '✅ Resolved: The server\'s CPU was overloaded');
  assert.match(done.description, /^From \*\*.+\*\* to \*\*.+\*\*\.\nWhat it was: The server's CPU has been at \d+% on average for the last 15 minutes\.\nMeanwhile: Emails stopped\.\n\*\*Next time:\*\* when several things fail at once, look at the server first: its CPU, memory and storage/);
  assert.equal(await m.al.alertProblems('default', t + MIN), 0, 'once');
}));

test('the server was too busy to send the alert: the team still hears when it is over', () => T(async () => {
  t = Date.parse('2026-12-29T08:00:00Z');
  await minutes(16, 99);
  discordUp = false;
  assert.equal(await m.al.alertProblems('default', t), 0);
  await minutes(11, 10);
  discordUp = true;
  assert.equal(await m.al.alertProblems('default', t), 1);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].embeds[0].title, '✅ Resolved: The server\'s CPU was overloaded');
}));

test('switched off, or a practice workspace: no server alerts', () => T(async () => {
  t = Date.parse('2026-12-31T08:00:00Z');
  await minutes(16, 99);
  m.acc.updateTenantIntegrations('default', { handoff: { serverAlertsOn: false } });
  assert.equal(await m.al.alertProblems('default', t), 0);
  m.acc.updateTenantIntegrations('default', { liveOutreachEnabled: false, handoff: { serverAlertsOn: true } });
  assert.equal(await m.al.alertProblems('default', t), 0, 'a practice workspace shares the channel: it would say it twice');
  m.acc.updateTenantIntegrations('default', { liveOutreachEnabled: true });
  assert.equal(await m.al.alertProblems('default', t), 1);
  assert.equal(posts.length, 1);
}));

test('a service card says to look at the server first while it struggles', () => {
  const p = { key: 'email' as const, critical: true, why: 'ESOCKET: read ECONNRESET', firstAt: 0, lastAt: 0, times: 3, sure: true, people: [] };
  assert.match(m.al.alertCard(p, 0, { server: true }).description, /The server is struggling right now, so this is probably not the account/);
  assert.doesNotMatch(m.al.alertCard(p).description, /server is struggling/);
});

test('the outage note: once, to a live workspace that went through it, and never on a new server', () => T(async () => {
  const at = Date.parse('2026-12-23T08:00:00+02:00');
  m.pr.noteProblem('email', { why: 'ESOCKET: read ECONNRESET', sure: true }, 'default', Date.parse('2026-12-22T16:44:00+02:00'));
  m.pr.noteFine('email', 'default', Date.parse('2026-12-23T01:30:00+02:00'));
  assert.equal(await m.no.postNotices('default', Date.parse('2026-12-22T20:00:00+02:00')), 0, 'not before it is over');
  assert.equal(await m.no.postNotices('default', at), 1);
  const note = posts[0].embeds[0];
  assert.equal(note.title, '✅ Resolved: Thuso was down from 21 to 23 December');
  assert.match(note.description, /storage filled up/);
  assert.match(note.description, /bots on the internet kept trying to log in to the server through SSH/);
  assert.match(note.description, /\*\*If it happens again, look here first\*\*/);
  assert.match(note.description, /1\. \*\*CPU\*\*.*\n2\. \*\*Memory\*\*.*\n3\. \*\*Storage\*\*/);
  assert.ok(note.description.length <= 4000);
  assert.equal(await m.no.postNotices('default', at + MIN), 0, 'once');
  // A workspace (or a new server) that had nothing failing then: nothing to tell.
  const other = [{ ...m.no.NOTICES[0], id: 'other', from: Date.parse('2026-10-01T00:00:00Z'), to: Date.parse('2026-10-02T00:00:00Z') }];
  assert.equal(await m.no.postNotices('default', at, other), 0);
  // Two weeks later: too late to be news.
  assert.equal(await m.no.postNotices('default', Date.parse('2027-01-08T00:00:00+02:00'), [{ ...m.no.NOTICES[0], id: 'late' }]), 0);
}));
