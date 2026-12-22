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
const handoffs: { name: string; phone?: string; call_phone?: string; other_phone?: string; call_how?: string }[] = [];
const patches: { id: string; body: { phone?: string; phone_how?: string } }[] = [];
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
      handoffs.push({ name: body.name, phone: body.phone, ...(body.call_phone ? { call_phone: body.call_phone, other_phone: body.other_phone, call_how: body.call_how } : {}) });
      // The dialer takes a full number only.
      return /^\+27[6-8]\d{8}$/.test(body.phone || '')
        ? json({ ok: true, outcome: 'created', lead_id: '77777777-7777-4777-8777-777777777777', stage: 'New Lead', assigned_to: { id: 'ag-1', name: 'Thabile Mhlanga' } })
        : json({ ok: false, error: `This lead needs a usable phone number (got "${body.phone}").` }, 422);
    }
    if (u.pathname === '/api/v1/agents') return json({ ok: true, agents: [] });
    const lead = /^\/api\/v1\/leads\/([\w-]+)$/.exec(u.pathname);
    if (lead && init?.method === 'PATCH') { patches.push({ id: lead[1], body: JSON.parse(String(init.body || '{}')) }); return json({ ok: true, lead: { id: lead[1] } }); }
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

beforeEach(() => { handoffs.length = 0; patches.length = 0; });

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

  // Their answer: the number is taken, and the next check hands them over with it (the sign-up one goes along, for the note).
  assert.equal(await m.an.numberFromReply('nomthandazo@example.com', 'Sorry! It is 083 737 7123.', NOW), '+27837377123');
  assert.equal(rec().fields.callback_phone, '+27837377123');
  assert.equal(rec().fields.number_given_how, 'by email on 15 December');
  await m.pipe.catchUpQualified('default');
  assert.deepEqual(handoffs.at(-1), { name: 'Nomthandazo Simelane', phone: '+27837377123', call_phone: '+27837377123', other_phone: '+27837377', call_how: 'they gave it to Thuso by email on 15 December' });
  assert.match(rec().fields.dialer_status, /^added to the dialer/);
  // In the dialer now: another number they give goes straight to their lead there.
  assert.equal(await m.an.numberFromReply('nomthandazo@example.com', 'Actually use 082 000 1111 for calls', NOW), '+27820001111');
  assert.deepEqual(patches.at(-1), { id: '77777777-7777-4777-8777-777777777777', body: { phone: '+27820001111', phone_how: 'they gave it to Thuso by email on 15 December' } });
  assert.equal(rec().fields.dialer_number, '+27820001111');
}));

test('a number typed on WhatsApp is the number to call: the dialer rings it, the sign-up one stays in a note', () => T(async () => {
  lead('mbali@example.com', { name: 'Mbali Ngubane', qualified_reason: 'hot', dialer_status: 'added to the dialer as a new lead', dialer_lead_id: '88888888-8888-4888-8888-888888888888' }, '+27821234567');
  const r = m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'mbali@example.com')!;
  assert.equal(await m.an.numberFromChat(r, 'Please call me on 073 868 4949, this one is only WhatsApp', 'on WhatsApp', 'default', NOW), '+27738684949');
  assert.deepEqual(patches.at(-1), { id: '88888888-8888-4888-8888-888888888888', body: { phone: '+27738684949', phone_how: 'they gave it to Thuso on WhatsApp on 15 December' } });
  const again = m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'mbali@example.com')!;
  assert.equal(await m.an.numberFromChat(again, 'yes 073 868 4949', 'on WhatsApp', 'default', NOW), '', 'the same number twice: once');
  assert.equal(patches.length, 1);
  // Not in the dialer yet: kept, and handed over with it later (the brief says both numbers).
  lead('new@example.com', { name: 'New Lead', qualified: '', dialer_status: '' }, '+27821110000');
  const n = m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'new@example.com')!;
  assert.equal(await m.an.numberFromChat(n, 'my number for calls is 0611234567', 'on WhatsApp', 'default', NOW), '+27611234567');
  assert.equal(patches.length, 1, 'nothing to tell the dialer yet');
  const now = m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'new@example.com')!;
  const brief = m.q.leadBrief(now, { reason: 'call', phone: now.fields.callback_phone });
  assert.match(brief, /^Number to call: \+27611234567 \(they gave it on WhatsApp on 15 December\)\. On sign-up: \+27821110000\.$/m);
}));

test('no number in the reply, their own number, or someone who unsubscribed: nothing changes', () => T(async () => {
  lead('quiet@example.com', { name: 'Quiet Lead' });
  assert.equal(await m.an.numberFromReply('quiet@example.com', 'I will send it later'), '');
  lead('same@example.com', { name: 'Same Number' }, '+27821112222');
  assert.equal(await m.an.numberFromReply('same@example.com', 'my number is 082 111 2222'), '', 'the number we have already');
  lead('gone@example.com', { name: 'Gone Lead', opted_out: 'yes' }, '+27821113333');
  assert.equal(await m.an.numberFromReply('gone@example.com', 'Call 082 999 8888'), '');
  assert.equal(m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'gone@example.com')!.fields.callback_phone, undefined);
}));

test('the report tells of them once, as waiting for their number, not as critical', () => T(() => {
  m.rec.removeRecords((r) => r.sourceId === m.src.LEADS_SOURCE_ID);
  lead('a@example.com', { name: 'Nomthandazo Simelane', number_asked_at: new Date(NOW).toISOString() });
  lead('b@example.com', { name: 'Mohamed Abdilqani', dialer_status: 'failed: This lead needs a usable phone number (got "44759310330").' }, '44759310330');
  lead('c-no-email', { name: 'Lindiwe Dube' }, '+2772', '');
  const r = m.rep.buildNurtureReport(NOW - 86_400_000, NOW + 3_600_000, null);
  assert.equal(r.critical, undefined, 'nothing anyone can call is critical');
  assert.match(r.title, /^📊/);
  const look = r.fields.find((f) => /Worth a look/.test(f.name))?.value || '';
  assert.match(look, /2 qualified leads the dialer cannot take: no full cellphone number \(Nomthandazo Simelane, \+27837377, Lindiwe Dube, \+2772\)\./);
  assert.match(look, /Thuso emailed 1 for their number; when they reply with it, they go to the dialer by themselves\./);
  assert.match(look, /Lindiwe Dube: no email address either/);
  assert.doesNotMatch(look, /Mohamed Abdilqani/, 'not emailed yet: told on the day Thuso emails them (their lead card said it already)');
  assert.doesNotMatch(look, /call them now/);
  // The next day: nothing new about them, so nothing in the report.
  const next = m.rep.buildNurtureReport(NOW + 3_600_000, NOW + 86_400_000, null);
  assert.doesNotMatch(next.fields.map((f) => f.value).join('\n'), /cannot take|Nomthandazo|Lindiwe/);
  m.rec.removeRecords((r) => r.key === 'c-no-email');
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
