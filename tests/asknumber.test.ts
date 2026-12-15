import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* A qualified lead the dialer refuses for a number that is not a full one
 * ("+27837377"): Thuso stops asking the dialer again with the same number,
 * emails the lead once for theirs, takes a number from their reply, and hands
 * them over with it. The daily report lists them as waiting for their number,
 * not as a critical problem with "call them now". */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thuso-asknumber-'));
process.chdir(dir);
for (const k of ['DATABASE_URL', 'PGHOST', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'SMTP_HOST', 'DISCORD_LEADS_WEBHOOK']) delete process.env[k];
process.env.SENDING_PAUSED = 'false';
process.env.DIALER_URL = 'https://dialer.example.test';
process.env.DIALER_API_KEY = 'zad_test';

type M = {
  ctx: typeof import('../src/lib/auth/tenantContext');
  acc: typeof import('../src/lib/auth/accounts');
  rec: typeof import('../src/lib/data/records');
  src: typeof import('../src/lib/data/sources');
  an: typeof import('../src/lib/nurture/askNumber');
  pipe: typeof import('../src/lib/nurture/pipeline');
  rep: typeof import('../src/lib/nurture/report');
  q: typeof import('../src/lib/nurture/qualify');
  store: typeof import('../src/lib/engine/store');
};
let m: M;
const T = <R>(fn: () => Promise<R> | R) => m.ctx.withTenant('default', fn);
const handoffs: { name: string; phone?: string }[] = [];
const realFetch = globalThis.fetch;
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
// Tuesday 15 December 2026, 10:00 in South Africa.
const NOW = Date.parse('2026-12-15T08:00:00Z');
const REFUSED = 'failed: This lead needs a usable phone number (got "+27837377").';

before(async () => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.host !== 'dialer.example.test') return realFetch(input, init);
    if (u.pathname === '/api/v1/handoff' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body || '{}'));
      handoffs.push({ name: body.name, phone: body.phone });
      // The dialer takes a full number only.
      return /^\+27[6-8]\d{8}$/.test(body.phone || '')
        ? json({ ok: true, outcome: 'created', lead_id: '77777777-7777-4777-8777-777777777777', stage: 'New Lead', assigned_to: { id: 'ag-1', name: 'Thabile Mhlanga' } })
        : json({ ok: false, error: `This lead needs a usable phone number (got "${body.phone}").` }, 422);
    }
    if (u.pathname === '/api/v1/agents') return json({ ok: true, agents: [] });
    return json({ ok: false, error: 'not here' }, 404);
  }) as typeof fetch;
  m = {
    ctx: await import('../src/lib/auth/tenantContext'),
    acc: await import('../src/lib/auth/accounts'),
    rec: await import('../src/lib/data/records'),
    src: await import('../src/lib/data/sources'),
    an: await import('../src/lib/nurture/askNumber'),
    pipe: await import('../src/lib/nurture/pipeline'),
    rep: await import('../src/lib/nurture/report'),
    q: await import('../src/lib/nurture/qualify'),
    store: await import('../src/lib/engine/store'),
  };
  await T(() => m.acc.updateTenantIntegrations('default', { liveOutreachEnabled: true, handoff: { dialerOn: true } }));
});

beforeEach(() => { handoffs.length = 0; });

const lead = (key: string, fields: Record<string, string>, phone = '+27837377', email = key) => m.rec.upsertRecord(m.src.LEADS_SOURCE_ID, {
  key, name: fields.name || 'Nomthandazo Simelane', email, phone,
  fields: { qualified: 'yes', qualified_reason: 'call', qualified_at: new Date(NOW - 3_600_000).toISOString(), dialer_status: REFUSED, ...fields },
});

test('a number in a reply: as people write it, never an ID number, a date or an amount', () => {
  const n = (t: string) => m.an.numberIn(t);
  assert.equal(n('Hi, my number is 082 123 4567, thanks'), '+27821234567');
  assert.equal(n('Call me on +27 83 737 7123 after 5'), '+27837377123');
  assert.equal(n('27721234567'), '+27721234567');
  assert.equal(n('0027 61 234 5678'), '+27612345678');
  assert.equal(n('In the UK: +44 7593 103301'), '+447593103301');
  assert.equal(n('My ID is 9001015800087 and my cell is 071-234-5678'), '+27712345678', 'the ID number is skipped');
  for (const t of ['9001015800087', 'I can start on 2027-01-25', 'I paid R1,500 on 12/12/2026', '011 555 1234', '44759310330', 'yes please']) assert.equal(n(t), '', t);
});

test('the dialer’s refusal for a number is told apart from any other', () => {
  assert.ok(m.an.noUsableNumber({ dialer_status: REFUSED }));
  assert.ok(m.an.noUsableNumber({ dialer_status: 'failed: This lead a usable phone number (got "44759310330").' }), 'the older wording too');
  assert.ok(m.an.noUsableNumber({ dialer_status: 'failed: This lead needs a phone number.' }));
  assert.ok(!m.an.noUsableNumber({ dialer_status: 'failed: HTTP 500' }));
  assert.ok(!m.an.noUsableNumber({ dialer_status: 'moved to New in the dialer' }));
});

test('refused for their number: the dialer is not asked again with it; they are emailed once; their reply hands them over', () => T(async () => {
  lead('nomthandazo@example.com', {});
  // The first check: the dialer says no again, and the number it refused is remembered.
  await m.pipe.catchUpQualified('default');
  assert.equal(handoffs.length, 1);
  const rec = () => m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'nomthandazo@example.com')!;
  assert.equal(rec().fields.dialer_failed_phone, '+27837377');
  await m.pipe.catchUpQualified('default');
  assert.equal(handoffs.length, 1, 'not asked again with the same number');

  // Asked once, by email, in working hours.
  assert.equal(await m.an.askForNumbers('default', Date.parse('2026-12-15T17:00:00Z')), 0, '19:00 is too late');
  assert.equal(await m.an.askForNumbers('default', NOW), 1);
  assert.ok(rec().fields.number_asked_at);
  const mail = m.store.getState().inbox.find((x) => x.to === 'nomthandazo@example.com');
  assert.ok(mail, 'the email is in the Inbox');
  assert.match(mail!.subject, /^Nomthandazo, which number should we call you on\?$/);
  assert.match(mail!.text || '', /the number we have for you \(\+27837377\) is not a full cellphone number/);
  assert.match(mail!.text || '', /reply to this email with your cellphone number/);
  assert.equal(await m.an.askForNumbers('default', NOW + 3_600_000), 0, 'once');

  // Their answer: the number is taken, and the next check hands them over with it.
  assert.equal(m.an.numberFromReply('nomthandazo@example.com', 'Sorry! It is 083 737 7123.'), '+27837377123');
  assert.equal(rec().fields.callback_phone, '+27837377123');
  await m.pipe.catchUpQualified('default');
  assert.deepEqual(handoffs.at(-1), { name: 'Nomthandazo Simelane', phone: '+27837377123' });
  assert.match(rec().fields.dialer_status, /^added to the dialer/);
  assert.equal(m.an.numberFromReply('nomthandazo@example.com', 'My other number is 082 000 1111'), '', 'once they are in, a reply changes nothing');
}));

test('no number in the reply, or someone not waiting for one: nothing changes', () => T(() => {
  lead('quiet@example.com', { name: 'Quiet Lead' });
  assert.equal(m.an.numberFromReply('quiet@example.com', 'I will send it later'), '');
  lead('fine@example.com', { name: 'Fine Lead', dialer_status: 'moved to New in the dialer' }, '+27821112222');
  assert.equal(m.an.numberFromReply('fine@example.com', 'Call 082 999 8888 instead'), '', 'in the dialer already: the team has them');
  assert.equal(m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'fine@example.com')!.fields.callback_phone, undefined);
}));

test('the report lists them as waiting for their number, not as critical', () => T(() => {
  m.rec.removeRecords((r) => r.sourceId === m.src.LEADS_SOURCE_ID);
  lead('a@example.com', { name: 'Nomthandazo Simelane', number_asked_at: new Date(NOW).toISOString() });
  lead('b@example.com', { name: 'Mohamed Abdilqani', dialer_status: 'failed: This lead needs a usable phone number (got "44759310330").' }, '44759310330');
  const r = m.rep.buildNurtureReport(NOW - 86_400_000, NOW + 3_600_000, null);
  assert.equal(r.critical, undefined, 'nothing anyone can call is critical');
  assert.match(r.title, /^📊/);
  const look = r.fields.find((f) => /Worth a look/.test(f.name))?.value || '';
  assert.match(look, /2 qualified leads the dialer cannot take: no full cellphone number \(Nomthandazo Simelane, \+27837377, Mohamed Abdilqani, 44759310330\)\./);
  assert.match(look, /Thuso emailed 1 for their number; when they reply with it, they go to the dialer by themselves\./);
  assert.match(look, /Thuso emails 1 for their number, between 08:00 and 18:00\./);
  assert.doesNotMatch(look, /call them now/);
  // Any other refusal is still critical.
  lead('c@example.com', { name: 'Other Lead', dialer_status: 'failed: HTTP 500' }, '+27821234567');
  const r2 = m.rep.buildNurtureReport(NOW - 86_400_000, NOW + 3_600_000, null);
  assert.deepEqual(r2.critical, ['1 qualified lead not in the dialer']);
}));

test('the Discord card does not say "call +27837377 from here"', () => {
  const card = m.q.leadCard({ name: 'Nomthandazo Simelane', said: 'asked us to call them', hot: false, points: '4', did: [], inDialer: false, outside: { why: REFUSED.replace(/^failed: /, ''), phone: '+27837377' } });
  assert.match(card.description, /\nNot in the dialer: \+27837377 is not a full cellphone number\. Thuso emails them for it\.$/);
  const down = m.q.leadCard({ name: 'X', said: 'is hot', hot: true, points: '8', did: [], inDialer: false, outside: { why: 'the dialer is not connected', phone: '+27821234567' } });
  assert.match(down.description, /call \+27821234567 from here/);
});
