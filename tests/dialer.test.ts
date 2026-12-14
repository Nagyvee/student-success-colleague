import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* Leads read from the dialer (the people it holds for Thuso), against a fake
 * dialer API: one record per person with every column of their sheet row,
 * someone the team takes over in the dialer stops being nurtured, and
 * qualifying a lead releases it in the dialer (it becomes a new lead there). */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thuso-dialer-'));
process.chdir(dir);
for (const k of ['DATABASE_URL', 'PGHOST', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'SENDING_PAUSED', 'DISCORD_LEADS_WEBHOOK']) delete process.env[k];
process.env.DIALER_URL = 'https://dialer.example.test';
process.env.DIALER_API_KEY = 'zad_test';

type M = {
  ctx: typeof import('../src/lib/auth/tenantContext');
  src: typeof import('../src/lib/data/sources');
  rec: typeof import('../src/lib/data/records');
  q: typeof import('../src/lib/nurture/qualify');
};
let m: M;
const T = <R>(fn: () => Promise<R> | R) => m.ctx.withTenant('default', fn);

const queue: Record<string, unknown>[] = [];
const released: { id: string; body: Record<string, unknown> }[] = [];
const discordPosts: Record<string, unknown>[] = [];
// The dialer's hand-over API (off until a test turns it on: the earlier tests use the older calls).
let handoffApi = false;
const handoffs: Record<string, unknown>[] = [];
const pipeline: Record<string, unknown>[] = [];
// The list's other tabs (TikTok, WhatsApp...), read from their sheets.
const sheetTabs: Record<string, string> = {};
// Pages of the dialer's list, when a test wants more than one.
let pages: { rows: Record<string, unknown>[]; total: number }[] | null = null;
const realFetch = globalThis.fetch;

const row = (id: string, cells: Record<string, string>, extra: Record<string, string> = {}) => ({
  id, source: 'Meta ads', tab: 'Meta B2C v4', name: extra.name || cells.full_name || '', phone: extra.phone || '', email: extra.email || cells.email || '', cells,
});

before(async () => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.host === 'discord.com') {
      discordPosts.push(JSON.parse(String(init?.body || '{}')));
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.host === 'docs.google.com') {
      const csv = sheetTabs[/gid=(\d+)/.exec(u.href)?.[1] || ''];
      return csv === undefined ? new Response('gone', { status: 404 }) : new Response(csv, { status: 200, headers: { 'Content-Type': 'text/csv' } });
    }
    if (u.host !== 'dialer.example.test') return realFetch(input, init);
    if (u.pathname === '/api/v1/nurture' && pages) {
      const n = Number(u.searchParams.get('page') || 1);
      const p = pages[n - 1] || { rows: [], total: 0 };
      return new Response(JSON.stringify({ ok: true, rows: p.rows, total: p.total, page: n, per: 500, more: n < pages.length }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.pathname === '/api/v1/nurture') {
      return new Response(JSON.stringify({ ok: true, rows: queue, total: queue.length, page: 1, per: 500 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (handoffApi && u.pathname === '/api/v1/agents') {
      return new Response(JSON.stringify({ ok: true, agents: [
        { id: 'ag-1', name: 'Thabile Mhlanga', discord_id: '123456789012345678', gets_new_leads: true },
        { id: 'ag-3', name: 'Larreth Jimu', discord_id: null, gets_new_leads: false },
      ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (handoffApi && u.pathname === '/api/v1/handoff' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body || '{}'));
      handoffs.push(body);
      const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } });
      // Given to someone chosen in Thuso: a new lead with them (one is already being worked by someone else).
      if (body.assign_to && body.name === 'Busy Elsewhere') return json({ ok: true, outcome: 'kept', lead_id: '66666666-6666-4666-8666-000000000009', stage: 'Contacted - Whatsapp', assigned_to: { id: 'ag-2', name: 'Siphumezo Vuke' } });
      if (body.assign_to) return json({ ok: true, outcome: 'created', lead_id: `66666666-6666-4666-8666-00000000000${String(body.name).length % 9}`, stage: 'New Lead', assigned_to: { id: body.assign_to, name: 'Thabile Mhlanga', discord_id: '123456789012345678' } });
      // In New with Larreth, who takes no Thuso leads: given to Thabile.
      if (body.name === 'Vuyo Memani') return json({ ok: true, outcome: 'reassigned', lead_id: '22222222-2222-4222-8222-222222222222', stage: 'New Lead', was_owner: 'Larreth Jimu', assigned_to: { id: 'ag-1', name: 'Thabile Mhlanga', discord_id: '123456789012345678' } });
      // Being worked by Siphumezo already: nothing changes.
      if (body.name === 'Kept Lead') return json({ ok: true, outcome: 'kept', lead_id: '33333333-3333-4333-8333-333333333333', stage: 'Contacted on WhatsApp', assigned_to: { id: 'ag-2', name: 'Siphumezo Vuke', discord_id: '223456789012345678' } });
      // Closed by the team a moment ago: left in Unqualified, with the team's notes.
      if (body.name === 'Closed Race') return json({ ok: true, outcome: 'closed', lead_id: '55555555-5555-4555-8555-555555555555', stage: 'Unqualified', was: 'Unqualified', notes: ['2026-11-24 Call: Not interested'], assigned_to: { id: 'ag-1', name: 'Thabile Mhlanga', discord_id: '123456789012345678' } });
      return new Response(JSON.stringify({ ok: true, outcome: 'reset', lead_id: '11111111-1111-4111-8111-111111111111', stage: 'New Lead', was: 'Voicemail',
        assigned_to: { id: 'ag-2', name: 'Siphumezo Vuke', discord_id: '223456789012345678' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (handoffApi && u.pathname === '/api/v1/handoff/status' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body || '{}')) as { ids?: string[]; find?: { lead_id?: string; phone?: string; email?: string } };
      const ids = body.ids || [];
      const f = body.find;
      // One person, by lead id, number or email; or a list of lead ids.
      const leads = f ? pipeline.filter((p) => (f.lead_id && p.id === f.lead_id) || (f.phone && p.phone === f.phone) || (f.email && p.email === f.email)) : pipeline.filter((p) => ids.includes(String(p.id)));
      return new Response(JSON.stringify({ ok: true, leads }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    const rel = /^\/api\/v1\/nurture\/([^/]+)\/release$/.exec(u.pathname);
    if (rel && init?.method === 'POST') {
      released.push({ id: decodeURIComponent(rel[1]), body: JSON.parse(String(init.body || '{}')) });
      return new Response(JSON.stringify({ ok: true, outcome: 'created', lead: { id: 'lead-1', status: 'new' }, assigned_to: { id: 'ag-1', name: 'Thabile Mhlanga', discord_id: '123456789012345678' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  m = {
    ctx: await import('../src/lib/auth/tenantContext'),
    src: await import('../src/lib/data/sources'),
    rec: await import('../src/lib/data/records'),
    q: await import('../src/lib/nurture/qualify'),
  };
});

test('leads read from the dialer: everyone it holds for Thuso, with their columns; taken over there, nurturing stops', () => T(async () => {
  queue.push(
    row('r1', { full_name: 'Thandi Mokoena', email: 'Thandi@Example.com', phone_number: '0821234567', platform: 'ig', how_will_you_finance_the_program: 'i_will_fund_my_self', which_programme_are_you_interested_in: 'data_science' }, { phone: '+27821234567' }),
    row('r2', { full_name: 'Sizwe Ndlovu', email: 'sizwe@example.com', phone_number: '0831234567', platform: 'fb' }, { phone: '+27831234567' }),
  );
  // Before: the old sheet list, where Thuso was already nurturing one person.
  m.src.saveSource({ id: m.src.LEADS_SOURCE_ID, name: 'Leads from ads & forms', kind: 'leads', url: '' });
  m.rec.upsertRecord(m.src.LEADS_SOURCE_ID, { key: 'kept@example.com', name: 'Being Nurtured', email: 'kept@example.com', phone: '+27820000009', fields: { nurture_count: '1' } });
  m.rec.upsertRecord(m.src.LEADS_SOURCE_ID, { key: 'old@example.com', name: 'Old Sheet Row', email: 'old@example.com', phone: '+27820000008', fields: { imported_quietly: 'yes' } });
  m.src.saveSource({ id: m.src.LEADS_SOURCE_ID, name: 'Leads from ads & forms', kind: 'leads', provider: 'dialer', url: '' });
  assert.ok(m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'kept@example.com'), 'someone Thuso is nurturing stays (their journey carries on)');
  assert.equal(m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'old@example.com'), null, 'an old sheet row Thuso never contacted goes');
  const events = await m.src.readSource(m.src.getSource(m.src.LEADS_SOURCE_ID)!);
  assert.deepEqual(events.map((e) => [e.kind, e.record.email]), [['added', 'thandi@example.com'], ['added', 'sizwe@example.com']], 'everyone the dialer holds is new to nurture (no quiet baseline)');
  const thandi = m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'thandi@example.com')!;
  assert.equal(thandi.name, 'Thandi Mokoena');
  assert.equal(thandi.phone, '+27821234567');
  assert.equal(thandi.fields.dialer_row_id, 'r1');
  assert.equal(thandi.fields.how_will_you_finance_the_program, 'i_will_fund_my_self', 'every column of the sheet row is there');
  assert.equal(m.q.leadChannel(thandi.fields), 'Instagram ads');

  // The team took Sizwe over in the dialer: he is no longer in the queue.
  queue.splice(1, 1);
  const again = await m.src.readSource(m.src.getSource(m.src.LEADS_SOURCE_ID)!);
  assert.deepEqual(again, [], 'nothing new');
  const sizwe = m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'sizwe@example.com')!;
  assert.equal(sizwe.fields.dialer_left, 'yes');
  assert.equal(sizwe.fields.status, 'with sales');
  assert.equal(m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'thandi@example.com')!.fields.dialer_left, undefined);
}));

test('switching to the dialer emails nobody old: rows it held for days come in quietly, cleared ones stay out, the team\'s moves start', () => T(async () => {
  const L = m.src.LEADS_SOURCE_ID;
  const { markCleared } = await import('../src/lib/data/cleared');
  const before = queue.slice();
  const switched = m.src.getSource(L)!.since!;
  assert.ok(Date.now() - switched < 60_000, 'the switch is remembered');
  const at = (days: number) => new Date(switched - days * 86_400_000).toISOString();
  markCleared(L, [{ key: 'cleared@example.com', fields: { id: 'l:555' } }, { key: 'moved@example.com', fields: { id: 'l:556' } }]);
  queue.push(
    { ...row('o1', { full_name: 'Old Row', email: 'oldrow@example.com', id: 'l:1' }), kind: 'sheet_row', first_seen_at: at(6) },
    { ...row('n1', { full_name: 'New Row', email: 'newrow@example.com', id: 'l:2' }), kind: 'sheet_row', first_seen_at: at(0.1) },
    { ...row('c1', { full_name: 'Cleared Row', email: 'cleared@example.com', id: 'l:555' }), kind: 'sheet_row', first_seen_at: at(6) },
    { id: 'lead-9', kind: 'lead', source: 'direct', source_detail: 'Applications', tab: 'Nurturing (Thuso) DNC', name: 'Moved Person', phone: '+27835550000', email: 'moved@example.com', cells: null, values: { name: 'Moved Person' }, first_seen_at: at(40) },
  );
  const events = await m.src.readSource(m.src.getSource(L)!);
  assert.deepEqual(events.map((e) => e.record.email).sort(), ['moved@example.com', 'newrow@example.com']);
  assert.equal(m.rec.getRecord(L, 'oldrow@example.com')!.fields.imported_quietly, 'yes');
  assert.equal(m.rec.getRecord(L, 'cleared@example.com'), null, 'cleared from the sheet, the same row in the dialer stays out');
  // Where they came from is what the dialer recorded; in the report, someone from weeks ago is not a new lead.
  const { cameIn } = await import('../src/lib/nurture/report');
  const moved = () => m.rec.getRecord(L, 'moved@example.com')!;
  assert.equal(m.q.leadChannel(moved().fields), 'Website form');
  const came = cameIn(m.rec.listRecords(L).filter((r) => /^(oldrow|newrow|moved)@/.test(r.key)), Date.now() - 3_600_000, Date.now() + 1000);
  assert.deepEqual([came.fresh.map((r) => r.key), came.older.map((r) => r.key)], [['newrow@example.com'], ['moved@example.com']]);
  // Leads already here from before Thuso kept this: filled in by the next read, and no agent starts because of it.
  for (const k of ['dialer_kind', 'dialer_first_seen', 'dialer_source_detail']) { delete moved().fields[k]; delete moved().fields[`agent_${k}`]; }
  assert.equal(m.q.leadChannel(moved().fields), 'Website form', 'known from the source alone too');
  assert.deepEqual(await m.src.readSource(m.src.getSource(L)!), []);
  assert.equal(moved().fields.dialer_source_detail, 'Applications');
  assert.equal(cameIn([moved()], Date.now() - 3_600_000, Date.now() + 1000).older.length, 1);
  queue.splice(0, queue.length, ...before);
  m.rec.removeRecords((r) => /^(oldrow|newrow|moved)@/.test(r.key));
}));

test('the list\'s other tabs are still read from their sheets; their old rows are never messaged, and the dialer\'s people are the dialer\'s', () => T(async () => {
  const L = m.src.LEADS_SOURCE_ID;
  const tiktok = 'https://docs.google.com/spreadsheets/d/abc123def456/edit#gid=77';
  const source = () => m.src.getSource(L)!;
  const since = source().since!;
  const iso = (ms: number) => new Date(ms).toISOString();
  const head = 'full_name,email,phone_number,created_time';
  const old = `Old Tok,oldtok@example.com,0821110001,${iso(since - 5 * 86_400_000)}`;
  const undated = 'Undated Tok,undated@example.com,0821110002,11/12/2026';
  const fresh = `Fresh Tok,freshtok@example.com,0821110003,${iso(since + 1000)}`;
  sheetTabs['77'] = [head, old, undated, fresh, `Thandi Again,thandi@example.com,0821234567,${iso(since + 1000)}`].join('\n');
  // Already a baseline before the switch, as on the live server: that does not count.
  m.src.saveSource({ ...source(), tabs: [{ url: tiktok, label: 'openclaw-social-leads' }], baselined: [tiktok] });
  const thandi = JSON.stringify(m.rec.getRecord(L, 'thandi@example.com'));
  const first = await m.src.readSource(source());
  assert.deepEqual(first.map((e) => [e.kind, e.record.email]), [['added', 'freshtok@example.com']], 'only the row that says it came in after the switch starts');
  for (const key of ['oldtok@example.com', 'undated@example.com']) assert.equal(m.rec.getRecord(L, key)!.fields.imported_quietly, 'yes');
  assert.equal(m.rec.getRecord(L, 'freshtok@example.com')!.fields.sheet_tab, 'openclaw-social-leads');
  assert.equal(JSON.stringify(m.rec.getRecord(L, 'thandi@example.com')), thandi, 'someone the dialer holds is left to the dialer');
  // From now on, a new row is new.
  sheetTabs['77'] += '\nNew Tok,newtok@example.com,0821110004,';
  assert.deepEqual((await m.src.readSource(source())).map((e) => e.record.email), ['newtok@example.com']);
  assert.equal(m.rec.getRecord(L, 'newtok@example.com')!.fields.dialer_left, undefined, 'never taken for someone the team took over');
  // A tab that cannot be read says so, and the dialer's people still come in.
  delete sheetTabs['77'];
  queue.push(row('r9', { full_name: 'Still Comes', email: 'still@example.com' }));
  assert.deepEqual((await m.src.readSource(source())).map((e) => e.record.email), ['still@example.com']);
  assert.match(m.src.listSources().find((s) => s.id === L)!.lastError || '', /other tabs/);
  queue.pop();
  m.src.saveSource({ ...source(), tabs: [] });
  m.rec.removeRecords((r) => /tok@|undated@|still@/.test(r.key));
}));

test('a list that changed while it was being read never makes someone look taken over', () => T(async () => {
  const L = m.src.LEADS_SOURCE_ID;
  const a = row('p1', { full_name: 'Page One', email: 'page1@example.com' });
  const b = row('p2', { full_name: 'Page Two', email: 'page2@example.com' });
  const rest = queue.slice();
  pages = [{ rows: [...rest, a], total: rest.length + 2 }, { rows: [b], total: rest.length + 2 }];
  await m.src.readSource(m.src.getSource(L)!);
  assert.ok(m.rec.getRecord(L, 'page2@example.com'), 'both pages are read');
  // Someone was released between the two pages, so the second starts one further on and Page Two is missed.
  pages = [{ rows: [...rest, a], total: rest.length + 2 }, { rows: [], total: rest.length + 1 }];
  await m.src.readSource(m.src.getSource(L)!);
  assert.equal(m.rec.getRecord(L, 'page2@example.com')!.fields.dialer_left, undefined);
  // A list that kept still says who really left.
  pages = [{ rows: [...rest, a], total: rest.length + 1 }];
  await m.src.readSource(m.src.getSource(L)!);
  assert.equal(m.rec.getRecord(L, 'page2@example.com')!.fields.dialer_left, 'yes');
  pages = null;
  m.rec.removeRecords((r) => /^page[12]@/.test(r.key));
}));

test('qualifying a lead the dialer holds releases it there, with the brief; whoever has it is tagged in Discord', () => T(async () => {
  const { updateTenantIntegrations } = await import('../src/lib/auth/accounts');
  updateTenantIntegrations('default', { liveOutreachEnabled: true, handoff: { dialerOn: true, discordWebhook: 'https://discord.com/api/webhooks/1/abc' } });
  process.env.SENDING_PAUSED = 'false';
  const r = await m.q.qualifyLead(m.src.LEADS_SOURCE_ID, 'thandi@example.com', { reason: 'call', bestTime: 'This afternoon' });
  process.env.SENDING_PAUSED = 'true';
  assert.ok(r?.qualified);
  assert.equal(released.length, 1);
  assert.equal(released[0].id, 'r1');
  assert.match(String(released[0].body.notes), /Thandi Mokoena asked us to call them/);
  assert.match(String(released[0].body.notes), /Source: Instagram ads/);
  assert.equal(r?.dialer, 'moved to New in the dialer');
  // The dialer gave Thandi to Thabile: the card tags her (a ping only for her) and says so.
  assert.equal(m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'thandi@example.com')!.fields.dialer_assigned_to, 'Thabile Mhlanga');
  const card = discordPosts.at(-1) as { content: string; allowed_mentions: { users?: string[]; parse: string[] }; embeds: { title: string; description: string; footer: { text: string } }[] };
  assert.match(card.content, /<@123456789012345678>, this one is yours/);
  assert.deepEqual(card.allowed_mentions, { parse: [], users: ['123456789012345678'] });
  // A short card: who and why, their points, their words; the brief is in the dialer's notes.
  assert.equal(card.embeds[0].title, 'Thandi Mokoena asked us to call them');
  assert.equal(card.embeds[0].footer.text, 'In Thabile’s leads · the full brief is in their notes');
  assert.ok(card.embeds[0].description.split('\n').length <= 3, card.embeds[0].description);
  assert.match(card.embeds[0].description, /points.*best time: This afternoon/);
  assert.doesNotMatch(card.embeds[0].description, /Source:|Paying:|Phone:|@example\.com/, 'the brief stays in the dialer');
}));

test('a Discord ID pings; a username is only shown', () => {
  assert.equal(m.q.discordUserId('<@!123456789012345678>'), '123456789012345678');
  assert.equal(m.q.discordUserId('thabile.m'), null);
});

test('someone the team moves back to a nurturing stage in the dialer starts again with Thuso', () => T(async () => {
  // Sizwe left (the team took him over); now a consultant moved his lead to "Nurturing (Thuso)".
  // A lead (not a sheet row) comes with its fields instead of sheet columns.
  queue.push({ id: 'lead-77', kind: 'lead', source: 'Facebook ads', tab: 'Nurturing (Thuso) DNC', name: 'Sizwe Ndlovu', phone: '+27831234567', email: 'sizwe@example.com', cells: null,
    values: { name: 'Sizwe Ndlovu', phone: '+27831234567', email: 'sizwe@example.com', interest: 'Cybersecurity', notes: 'Wants to start in February' } });
  // And someone new, moved there straight from the pipeline.
  queue.push({ id: 'lead-78', kind: 'lead', source: 'Website', tab: 'Nurturing (Thuso) DNC', name: 'Lerato Dube', phone: '+27841234567', email: 'lerato@example.com', cells: null,
    values: { name: 'Lerato Dube', phone: '+27841234567', email: 'lerato@example.com', interest: 'Data Science' } });
  const events = await m.src.readSource(m.src.getSource(m.src.LEADS_SOURCE_ID)!);
  assert.deepEqual(events.map((e) => [e.kind, e.record.email]).sort(), [['added', 'lerato@example.com'], ['added', 'sizwe@example.com']]);
  const sizwe = m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'sizwe@example.com')!;
  assert.equal(sizwe.fields.dialer_left, '');
  assert.equal(sizwe.fields.status, 'new');
  assert.equal(sizwe.fields.dialer_row_id, 'lead-77');
  const lerato = m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'lerato@example.com')!;
  assert.equal(lerato.name, 'Lerato Dube');
  assert.equal(lerato.fields.interest, 'Data Science');
  // Read again: nothing new, nobody restarted twice.
  assert.deepEqual(await m.src.readSource(m.src.getSource(m.src.LEADS_SOURCE_ID)!), []);
  // Thandi was qualified a moment ago and is still listed (a read can overlap her release): she stays qualified.
  assert.equal(m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'thandi@example.com')!.fields.qualified, 'yes');
  // Hours later she is listed again: the team moved her back to nurturing, so Thuso starts again.
  m.rec.setRecordField(m.src.LEADS_SOURCE_ID, 'thandi@example.com', 'qualified_at', new Date(Date.now() - 2 * 3600_000).toISOString());
  const back = await m.src.readSource(m.src.getSource(m.src.LEADS_SOURCE_ID)!);
  assert.deepEqual(back.map((e) => [e.kind, e.record.email]), [['added', 'thandi@example.com']]);
  const thandi = m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'thandi@example.com')!.fields;
  assert.equal(thandi.qualified, '');
  assert.equal(thandi.engagement_score, '0');
  assert.equal(thandi.dialer_assigned_to, '');
}));

test('every qualified lead ends up in the dialer: one qualified before the hand-over goes back to New there, and the team hears who has it', () => T(async () => {
  const { catchUpQualified } = await import('../src/lib/nurture/pipeline');
  handoffApi = true;
  // Like Rhass: qualified yesterday, already a lead in the dialer (with someone, in voicemail); only the brief was added.
  m.rec.upsertRecord(m.src.LEADS_SOURCE_ID, { key: 'rhass@example.com', name: 'Rhass Bagani', email: 'rhass@example.com', phone: '+27721884622', fields: { platform: 'ig' } });
  for (const [k, v] of Object.entries({ qualified: 'yes', qualified_reason: 'ready', qualified_at: '2026-11-19T14:03:00.000Z', dialer_status: 'already in the dialer: brief added', lead_brief_sales: 'Thuso qualified: Rhass Bagani replied that they want to sign up. Call immediately.' })) {
    m.rec.setRecordField(m.src.LEADS_SOURCE_ID, 'rhass@example.com', k, v);
  }
  process.env.SENDING_PAUSED = 'false';
  const before = discordPosts.length;
  const done = await catchUpQualified('default');
  process.env.SENDING_PAUSED = 'true';
  assert.deepEqual(done.map((d) => d.name), ['Rhass Bagani'], 'only the lead not handed over yet');
  const sent = handoffs.at(-1)!;
  assert.equal(sent.phone, '+27721884622');
  assert.equal(sent.qualified_at, '2026-11-19T14:03:00.000Z', 'the dialer only keeps an owner given the lead after this');
  assert.match(String(sent.notes), /^Thuso qualified: Rhass Bagani replied/);
  const f = m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'rhass@example.com')!.fields;
  assert.equal(f.dialer_status, 'moved back to New in the dialer (was in Voicemail)');
  assert.equal(f.dialer_assigned_to, 'Siphumezo Vuke');
  assert.equal(f.dialer_in, 'yes');
  assert.equal(f.dialer_lead_id, '11111111-1111-4111-8111-111111111111');
  // One Discord message for the team, pinging whoever has each lead.
  assert.equal(discordPosts.length, before + 1);
  const post = discordPosts.at(-1) as { content: string; allowed_mentions: { users: string[] } };
  assert.match(post.content, /Qualified leads: who has them now/);
  assert.match(post.content, /Rhass Bagani\*\* → <@223456789012345678>/);
  assert.deepEqual(post.allowed_mentions.users, ['223456789012345678']);
  // Next time: nothing to do.
  process.env.SENDING_PAUSED = 'false';
  assert.deepEqual(await catchUpQualified('default'), []);
  process.env.SENDING_PAUSED = 'true';
}));

test('applied and enrolled come back from the dialer; never backwards', () => T(async () => {
  const { readPipeline } = await import('../src/lib/nurture/pipeline');
  handoffApi = true;
  pipeline.push({ id: '11111111-1111-4111-8111-111111111111', stage: 'Registration page', status: 'applied', assigned_to: { id: 'ag-2', name: 'Siphumezo Vuke' } });
  assert.equal(await readPipeline('default'), 1);
  let f = m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'rhass@example.com')!.fields;
  assert.equal(f.status, 'applied');
  assert.ok(f.applied_at);
  assert.equal(f.dialer_stage, 'Registration page');
  // Moved back a stage in the dialer: still applied here.
  pipeline[0] = { ...pipeline[0], stage: 'Documents requested', status: 'with_sales' };
  assert.equal(await readPipeline('default'), 0);
  f = m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'rhass@example.com')!.fields;
  assert.equal(f.status, 'applied');
  assert.equal(f.dialer_stage, 'Documents requested');
  // Won: enrolled.
  pipeline[0] = { ...pipeline[0], stage: 'Enrolled', status: 'enrolled' };
  assert.equal(await readPipeline('default'), 1);
  assert.equal(m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'rhass@example.com')!.fields.status, 'enrolled');
}));

test('a qualified lead given to someone who takes no Thuso leads goes to someone who does; the team hears only about changes', () => T(async () => {
  const { catchUpQualified } = await import('../src/lib/nurture/pipeline');
  handoffApi = true;
  const add = (key: string, name: string, fields: Record<string, string>) => {
    m.rec.upsertRecord(m.src.LEADS_SOURCE_ID, { key, name, email: key, phone: '+27620790261', fields: { platform: 'fb' } });
    for (const [k, v] of Object.entries(fields)) m.rec.setRecordField(m.src.LEADS_SOURCE_ID, key, k, v);
  };
  // Handed over before the rule (marker "yes"): Vuyo went to Larreth; the other is with Siphumezo already.
  add('vuyo@example.com', 'Vuyo Memani', { qualified: 'yes', qualified_reason: 'hot', qualified_at: new Date().toISOString(), dialer_handed_over: 'yes', dialer_assigned_to: 'Larreth Jimu', dialer_status: 'moved to New in the dialer' });
  add('kept@example.org', 'Kept Lead', { qualified: 'yes', qualified_reason: 'call', qualified_at: new Date().toISOString(), dialer_handed_over: 'yes', dialer_assigned_to: 'Siphumezo Vuke', dialer_status: 'moved to New in the dialer' });
  process.env.SENDING_PAUSED = 'false';
  const before = discordPosts.length;
  const done = await catchUpQualified('default');
  process.env.SENDING_PAUSED = 'true';
  assert.deepEqual(done.map((d) => [d.name, d.changed]).sort(), [['Kept Lead', false], ['Vuyo Memani', true]]);
  const vuyo = m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'vuyo@example.com')!.fields;
  assert.equal(vuyo.dialer_assigned_to, 'Thabile Mhlanga');
  assert.equal(vuyo.dialer_status, 'moved to Thabile Mhlanga in the dialer (New Lead)');
  assert.equal(vuyo.dialer_handed_over, '2');
  // One message, about Vuyo only.
  assert.equal(discordPosts.length, before + 1);
  const post = discordPosts.at(-1) as { content: string; allowed_mentions: { users: string[] } };
  assert.match(post.content, /Vuyo Memani\*\* → <@123456789012345678> \(was Larreth Jimu\) · New Lead/);
  assert.doesNotMatch(post.content, /Kept Lead/);
  assert.deepEqual(post.allowed_mentions.users, ['123456789012345678']);
}));

test('someone the sales team closed (like Thabile\'s Grade 11 lead) is never handed over again: no dialer move, no Discord card, and their reason is kept for Thabo', () => T(async () => {
  const { readPipeline, checkStanding } = await import('../src/lib/nurture/pipeline');
  handoffApi = true;
  const L = m.src.LEADS_SOURCE_ID;
  m.rec.upsertRecord(L, { key: 'grade11@example.com', name: 'Ayanda Closed', email: 'grade11@example.com', phone: '+27600000011', fields: { platform: 'wa' } });
  // In the dialer as Unqualified (found by their number: Thuso never had their lead id).
  pipeline.push({ id: '44444444-4444-4444-8444-444444444444', phone: '+27600000011', stage: 'Unqualified', status: 'lost', final: true,
    notes: ['2026-12-01 Moved to Unqualified', '2026-11-23 Call: Spoke to them: Highest qualification is Grade 11.'], assigned_to: { id: 'ag-1', name: 'Thabile Mhlanga' } });
  const handed = handoffs.length;
  const cards = discordPosts.length;
  process.env.SENDING_PAUSED = 'false';
  const r = await m.q.qualifyLead(L, 'grade11@example.com', { reason: 'ready', note: 'I want to sign up' });
  process.env.SENDING_PAUSED = 'true';
  assert.equal(r?.closed, true);
  assert.equal(r?.qualified, false);
  assert.equal(handoffs.length, handed, 'nothing is sent to the dialer: it stays in Unqualified');
  assert.equal(discordPosts.length, cards, 'nobody is told to call them');
  const f = m.rec.getRecord(L, 'grade11@example.com')!.fields;
  assert.equal(f.qualified || '', '');
  assert.equal(f.dialer_closed, 'yes');
  assert.equal(f.dialer_lead_id, '44444444-4444-4444-8444-444444444444', 'found by their number, followed from now on');
  assert.match(f.sales_team_notes, /^Stage: Unqualified \| .*Highest qualification is Grade 11\./);
  assert.doesNotMatch(f.sales_team_notes, /Thabile/, 'never who wrote it');

  // The team opens them again (back to WhatsApp): no longer closed here either.
  pipeline[pipeline.length - 1] = { ...pipeline.at(-1)!, stage: 'Contacted - Whatsapp', status: 'with_sales', final: undefined, notes: undefined };
  await readPipeline('default');
  assert.equal(m.rec.getRecord(L, 'grade11@example.com')!.fields.dialer_closed, '');
  assert.equal(m.rec.getRecord(L, 'grade11@example.com')!.fields.sales_team_notes, '');

  // Lost on cost (Affordability) and not yet won back: still nurtured, and an offer can still move them once.
  pipeline[pipeline.length - 1] = { ...pipeline.at(-1)!, stage: 'Affordability', status: 'lost', final: false, notes: ['2026-11-30 Call: Cannot afford it'] };
  assert.ok(await checkStanding(L, 'grade11@example.com'));
  assert.equal(m.rec.getRecord(L, 'grade11@example.com')!.fields.dialer_closed, '');
  assert.equal(m.rec.getRecord(L, 'grade11@example.com')!.fields.dialer_pipeline, 'lost');
}));

test('closed in the dialer in the minutes after Thuso asked: the hand-over leaves them there, and nothing says to call', () => T(async () => {
  handoffApi = true;
  const L = m.src.LEADS_SOURCE_ID;
  m.rec.upsertRecord(L, { key: 'race@example.com', name: 'Closed Race', email: 'race@example.com', phone: '+27600000012', fields: { platform: 'fb', status: 'new' } });
  const cards = discordPosts.length;
  process.env.SENDING_PAUSED = 'false';
  const r = await m.q.qualifyLead(L, 'race@example.com', { reason: 'call', bestTime: 'Today' });
  process.env.SENDING_PAUSED = 'true';
  assert.equal(handoffs.at(-1)!.name, 'Closed Race');
  assert.equal(r?.closed, true);
  assert.equal(discordPosts.length, cards);
  const f = m.rec.getRecord(L, 'race@example.com')!.fields;
  assert.equal(f.qualified, '', 'not qualified after all');
  assert.equal(f.status, 'new');
  assert.equal(f.dialer_closed, 'yes');
  assert.equal(f.dialer_status, 'left in Unqualified in the dialer: closed by the sales team');
  assert.match(f.sales_team_notes, /Not interested/);
  // The catch-up never tries them again.
  const { catchUpQualified } = await import('../src/lib/nurture/pipeline');
  process.env.SENDING_PAUSED = 'false';
  const done = await catchUpQualified('default');
  process.env.SENDING_PAUSED = 'true';
  assert.ok(!done.some((d) => d.name === 'Closed Race'));
}));

test('Thabo asks "Closed by the sales team?" right after "Asked us to stop?", and then tells them why instead of selling', async () => {
  const { THABO_STEPS } = await import('../src/lib/engine/departments');
  const steps = THABO_STEPS();
  assert.deepEqual(steps.slice(0, 2).map((x) => x.title), ['Asked us to stop?', 'Closed by the sales team?']);
  const closed = steps[1];
  assert.deepEqual(closed.condition, { mode: 'rule', field: 'dialer_closed', op: 'eq', value: 'yes' });
  assert.deepEqual(closed.yes!.map((x) => x.kind), ['ai_message', 'stop']);
  assert.match(closed.yes![0].instructions!, /sales_team_notes/);
  assert.match(closed.yes![0].instructions!, /never invent/);
});

test('a person gives leads with points to an advisor: most points first, never anyone already in the dialer; Thuso stops once they move on from New', () => T(async () => {
  const { salesCandidates, giveToAdvisor } = await import('../src/lib/nurture/toSales');
  const { readPipeline } = await import('../src/lib/nurture/pipeline');
  const { segmentMembers } = await import('../src/lib/nurture/campaigns');
  handoffApi = true;
  const L = m.src.LEADS_SOURCE_ID;
  const add = (key: string, name: string, score: string, fields: Record<string, string> = {}) => {
    m.rec.upsertRecord(L, { key, name, email: key, phone: `+2771${String(key.length).padStart(7, '0')}`, fields: { platform: 'fb' } });
    for (const [k, v] of Object.entries({ engagement_score: score, ...fields })) m.rec.setRecordField(L, key, k, v);
  };
  add('five@example.com', 'Five Points', '5');
  add('three@example.com', 'Three Points', '3', { last_engaged_at: new Date().toISOString() });
  add('one@example.com', 'One Point', '1');
  add('busy@example.com', 'Busy Elsewhere', '4');
  add('indialer@example.com', 'In Dialer', '6', { dialer_in: 'yes' });
  add('oldlead@example.com', 'Old Lead', '7', { received_at: new Date(Date.now() - 60 * 86_400_000).toISOString() });
  const pick = { minPoints: 3, days: 14, limit: 40 };
  const c = salesCandidates(pick);
  assert.deepEqual(c.chosen.map((r) => r.name), ['Five Points', 'Busy Elsewhere', 'Three Points'], 'the most points first; not one point, not in the dialer, not from two months ago');
  assert.ok(c.skipped.inDialer >= 1);
  assert.deepEqual(salesCandidates({ ...pick, limit: 1 }).chosen.map((r) => r.name), ['Five Points']);
  // A range: warming up only to 4 points, so the 5-point lead stays with Thuso for now.
  assert.deepEqual(salesCandidates({ ...pick, maxPoints: 4 }).chosen.map((r) => r.name), ['Busy Elsewhere', 'Three Points']);
  const { pickWords } = await import('../src/lib/nurture/toSales');
  assert.equal(pickWords({ ...pick, maxPoints: 7 }), '3 to 7 points, last 14 days');
  assert.equal(pickWords({ ...pick, maxPoints: 3 }), '3 points, last 14 days');

  const posts = discordPosts.length;
  process.env.SENDING_PAUSED = 'false';
  await assert.rejects(giveToAdvisor({ ...pick, agentId: 'nobody', by: 'Nigel' }), /Choose someone/);
  const r = await giveToAdvisor({ ...pick, agentId: 'ag-1', by: 'Nigel Virimai' });
  process.env.SENDING_PAUSED = 'true';
  assert.equal(r.given, 2);
  assert.deepEqual(r.kept.map((x) => x.name), ['Busy Elsewhere'], 'someone already working them keeps them');
  // Said as it is: with that person, left with them (no brief went on their lead).
  assert.equal(r.kept[0].words, 'already with Siphumezo Vuke in the dialer (Contacted - Whatsapp): left with them');
  assert.equal(m.rec.getRecord(L, 'busy@example.com')!.fields.dialer_status, 'already with Siphumezo Vuke in the dialer (Contacted - Whatsapp): left with them');
  const sent = handoffs.filter((h) => h.assign_to === 'ag-1');
  assert.equal(sent.length, 3);
  assert.match(String(sent[0].source_detail), /^Thuso sent: 3\+ points, last 14 days, chosen by Nigel Virimai/);
  assert.match(String(sent.find((h) => h.name === 'Five Points')!.notes), /^Thuso sent: Five Points has 5 points and has not said yes yet\. Nigel Virimai chose them for Thabile Mhlanga/);
  const five = m.rec.getRecord(L, 'five@example.com')!.fields;
  assert.equal(five.dialer_in, 'yes');
  assert.equal(five.dialer_sent_to, 'Thabile Mhlanga');
  assert.equal(five.qualified || '', '', 'not qualified: they have not said yes');
  // One note in Discord, pinging Thabile.
  assert.equal(discordPosts.length, posts + 1);
  const note = discordPosts.at(-1) as { content: string; allowed_mentions: { users: string[] } };
  assert.match(note.content, /^<@123456789012345678> 📋 \*\*Thabile Mhlanga\*\*, Nigel Virimai gave you 2 leads from Thuso \(3\+ points, last 14 days\)/);
  assert.deepEqual(note.allowed_mentions.users, ['123456789012345678']);
  // Nobody is given twice.
  assert.ok(!salesCandidates(pick).chosen.some((x) => x.name === 'Five Points'));

  // In New: still nurtured. Moved on by Thabile: Thuso stops following up, and campaigns leave them out.
  const id = five.dialer_lead_id;
  pipeline.push({ id, stage: 'New Lead', status: 'new', assigned_to: { id: 'ag-1', name: 'Thabile Mhlanga' } });
  await readPipeline('default');
  assert.equal(m.rec.getRecord(L, 'five@example.com')!.fields.with_advisor || '', '');
  pipeline[pipeline.length - 1] = { ...pipeline.at(-1)!, stage: 'Contacted - Whatsapp', status: 'with_sales' };
  await readPipeline('default');
  assert.equal(m.rec.getRecord(L, 'five@example.com')!.fields.with_advisor, 'yes');
  const seg = segmentMembers(L, []);
  assert.ok(!seg.members.some((x) => x.key === 'five@example.com'));
  assert.ok(seg.skipped.withSales >= 1);
}));

test('a voucher that ends soon: a reminder 3 days before and on its last day, once each, and never once they paid', () => T(async () => {
  const v = await import('../src/lib/nurture/vouchers');
  const { getState } = await import('../src/lib/engine/store');
  type V = import('../src/lib/nurture/types').Voucher;
  const DAY = 86_400_000;
  // 10:00 in South Africa, today (so a voucher "valid for 2.5 more days" is still valid on the real clock too).
  const d0 = new Date();
  const now = Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth(), d0.getUTCDate(), 8, 0);
  const base: V = { code: 'MEL-TEST-AAAA', offerId: 'o', sourceId: 's', leadKey: 'k', leadName: 'n', issuedAt: now - 11 * DAY, expiresAt: now + 2.5 * DAY, status: 'issued', referred: [] };
  assert.equal(v.reminderDue(base, now), 'soon');
  assert.equal(v.reminderDue({ ...base, reminded: { soon: now } }, now), null);
  assert.equal(v.reminderDue({ ...base, expiresAt: now + 13 * 3_600_000 + 59 * 60_000 }, now), 'last', 'its last day (23:59 in South Africa)');
  assert.equal(v.reminderDue({ ...base, issuedAt: now - DAY }, now), null, 'given only days before it ends: no "3 days" one');
  assert.equal(v.reminderDue({ ...base, status: 'redeemed' }, now), null);
  assert.equal(v.reminderDue({ ...base, expiresAt: now - 1 }, now), null);

  handoffApi = true;
  const L = m.src.LEADS_SOURCE_ID;
  const o = v.saveOffer({ name: 'Thank-you', kind: 'amount', value: 500, appliesTo: 'the registration fee', expiry: { kind: 'days', days: 14 }, prefix: 'MEL' });
  v.setOfferStatus(o.id, 'active', 'Nigel');
  const give = (key: string, name: string) => {
    const rec = m.rec.upsertRecord(L, { key, name, email: key, phone: '', fields: { first_name: name.split(' ')[0] } }).record;
    const x = v.issueVoucher(v.getOffer(o.id)!, rec);
    x.issuedAt = now - 11 * DAY; x.expiresAt = now + 2.5 * DAY;
    return x;
  };
  const a = give('vouch1@example.com', 'Lindiwe Dlamini');
  const b = give('paid@example.com', 'Paid Already');
  // Paid: Registration paid in the dialer (won).
  pipeline.push({ id: '77777777-7777-4777-8777-777777777777', email: 'paid@example.com', stage: 'Registration Paid', status: 'enrolled', assigned_to: null });
  const mails = (to: string) => getState().inbox.filter((x) => x.to === to);
  process.env.SENDING_PAUSED = 'false';
  assert.equal(await v.pumpVoucherReminders('default', now), 0, 'off until a person switches them on');
  v.saveVoucherReminders({ on: true }, 'Nigel Virimai');
  assert.equal(await v.pumpVoucherReminders('default', now + 10 * 3_600_000), 0, 'never at night');
  assert.equal(await v.pumpVoucherReminders('default', now), 1);
  assert.equal(await v.pumpVoucherReminders('default', now), 0, 'once');
  process.env.SENDING_PAUSED = 'true';
  assert.equal(mails('vouch1@example.com').length, 1);
  assert.match(mails('vouch1@example.com')[0].subject, /^Lindiwe, your voucher is valid until/);
  assert.match(mails('vouch1@example.com')[0].html, new RegExp(a.code));
  assert.equal(mails('paid@example.com').length, 0, 'paid in the dialer: no reminder');
  assert.ok(b.reminded?.soon, 'and it is not tried again');
  // Registration paid in the dialer: their voucher counts as used, nobody marks it.
  assert.equal(b.status, 'redeemed');
  assert.equal(b.redeemedBy, 'the dialer (Registration Paid)');
  assert.equal(m.rec.getRecord(L, 'paid@example.com')!.fields.voucher_redeemed, 'yes');
  assert.equal(a.status, 'issued', 'not paid yet: still valid');
  assert.equal(v.voucherReminders().sent, 1);
  // One that had already expired when they paid stays expired.
  const late = give('late@example.com', 'Paid Late');
  late.expiresAt = Date.now() - DAY;
  assert.equal(v.usedAtPayment(L, 'late@example.com', 'Registration Paid'), '');
  assert.equal(late.status, 'issued');
}));

test('a lead\'s whole conversation, in order: what went (and how), what they wrote back, what they did, what happened around them', () => T(async () => {
  const j = await import('../src/lib/nurture/journey');
  const { dispatchReply } = await import('../src/lib/engine/agentTriggers');
  const L = m.src.LEADS_SOURCE_ID;
  // The voucher reminder above went by email (kept in the Inbox here: no mail server in the tests).
  const reminded = j.loggedFor(L, 'vouch1@example.com');
  const mail = reminded.find((e) => e.dir === 'out')!;
  assert.equal(mail.ch, 'email');
  assert.match(mail.title, /^Lindiwe, your voucher is valid until/);
  assert.match(mail.text!, /^Hi Lindiwe,\n\nA quick reminder: the voucher in your name, R 500 off the registration fee/);
  assert.equal(mail.status, 'kept');
  assert.ok(mail.by, 'who sent it');
  assert.ok(reminded.some((e) => e.dir === 'note' && /^Voucher MEL-/.test(e.title)), 'the voucher they were given');

  // They write back: on their journey as a message from them.
  await dispatchReply('vouch1@example.com', 'Can I still use it next week?', 'Lindiwe', { subject: 'Re: your voucher' });
  const back = j.loggedFor(L, 'vouch1@example.com').at(-1)!;
  assert.deepEqual([back.dir, back.ch, back.title, back.text], ['in', 'email', 'Re: your voucher', 'Can I still use it next week?']);

  // A message that waited for approval and then went: shown once, as sent.
  const key = 'journey@example.com';
  m.rec.upsertRecord(L, { key, name: 'Journey Person', email: key, phone: '', fields: { platform: 'ig' } });
  j.noteJourney(L, key, { dir: 'out', ch: 'email', title: 'A personal note', text: 'Hi', status: 'waiting', by: 'Zinhle', ref: 'run_1' });
  j.noteJourney(L, key, { dir: 'out', ch: 'email', title: 'A personal note', text: 'Hi', status: 'sent', by: 'Zinhle', ref: 'run_1' });
  j.noteJourney(L, key, { dir: 'did', ch: 'email', title: 'Opened the email', ref: 'run_1' });
  j.noteJourney(L, key, { dir: 'out', ch: 'whatsapp', title: 'Another', status: 'waiting', by: 'Zinhle', ref: 'run_2' });
  const rec = m.rec.getRecord(L, key)!;
  const shown = j.journeyShown(rec, 'Instagram ads');
  assert.deepEqual(shown.map((e) => `${e.dir}:${e.status || ''}:${e.title}`), [
    'note::Came in from Instagram ads', 'out:sent:A personal note', 'did::Opened the email', 'out:waiting:Another',
  ]);

  // A lead from before the log: what their record says, marked as such.
  m.rec.upsertRecord(L, { key: 'before@example.com', name: 'From Before', email: 'before@example.com', phone: '', fields: {} });
  m.rec.appendConversation(L, 'before@example.com', 'us', 'WhatsApp: the quiz nudge', 'Naledi');
  m.rec.appendConversation(L, 'before@example.com', 'them', 'Yes please send it');
  m.rec.setRecordField(L, 'before@example.com', 'nurture_sent', 'msg_a|msg_b');
  m.rec.setRecordField(L, 'before@example.com', 'nurture_seen', 'open:msg_a:open|click:msg_a:call');
  const old = j.journeyShown(m.rec.getRecord(L, 'before@example.com')!);
  assert.ok(old.filter((e) => !/^Came in/.test(e.title)).every((e) => e.earlier), 'all from their record');
  assert.deepEqual(old.filter((e) => e.dir === 'out' || e.dir === 'in').map((e) => `${e.dir}:${e.ch}`), ['out:whatsapp', 'in:thuso']);
  assert.ok(old.some((e) => e.title === 'Their record, in all: 2 saved messages sent, 1 opened, 1 link clicked'));
}));
