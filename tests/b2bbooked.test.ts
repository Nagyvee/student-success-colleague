import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* A call booked: found in the team's calendar (a guest from a company we
 * wrote to), cheered in the B2B channel with a page for the people on the call
 * (Thuso's notes, never with words we never say), followed when it moves or is
 * cancelled, and asked about an hour after it: one pick keeps the pipeline right. */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thuso-b2bbooked-'));
process.chdir(dir);
for (const k of ['DATABASE_URL', 'PGHOST', 'OPENAI_API_KEY', 'SMTP_HOST', 'DISCORD_LEADS_WEBHOOK', 'ANTHROPIC_MODEL', 'ANTHROPIC_BASE_URL']) delete process.env[k];
process.env.ANTHROPIC_API_KEY = 'test-key';
process.env.SENDING_PAUSED = 'true';
process.env.PUBLIC_BASE_URL = 'https://thuso.example.org';

// Wednesday 25 November 2026, 09:00 in South Africa.
const NOW = Date.parse('2026-11-25T07:00:00Z');
const realNow = Date.now;
const startedAt = realNow();
Date.now = () => NOW + (realNow() - startedAt);
const H = 3_600_000;
// The call: Thursday 26 November, 10:00 in South Africa.
const CALL = Date.parse('2026-11-26T08:00:00Z');

const keys = generateKeyPairSync('ed25519');
const PUBLIC = keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
const CHEER = '777777777777777777';
const ONCALL = '444444444444444444';

const BRIEF = {
  goal: 'Agree a pilot for the juniors at the Durban depot', opener: 'You mentioned the five junior data roles in Durban.',
  agenda: ['2 min: hello, and why we are talking', '10 min: their juniors and what they need', '8 min: how a pilot works', '5 min: the next step'],
  learn: ['How many juniors start in January?', 'Who signs off training spend?'], offer: 'A Proof Run with about ten of their juniors, paid for those who complete.',
  worries: [{ they: 'We have tried providers before', we: 'We guarantee results' }, { they: 'How much of their time does it take?', we: 'Say how the learning fits around work, from What we sell.' }],
  avoid: ['Do not promise a guarantee', 'Do not quote prices'], next: 'A second meeting with whoever decides',
};
const ics = (events: string) => `BEGIN:VCALENDAR\r\nPRODID:-//Google Inc//Google Calendar 70.9054//EN\r\nVERSION:2.0\r\n${events}END:VCALENDAR\r\n`;
const EVENT = (o: { uid?: string; start?: string; status?: string; guest?: string } = {}) => [
  'BEGIN:VEVENT', `DTSTART;TZID=Africa/Johannesburg:${o.start || '20261126T100000'}`, 'DTEND;TZID=Africa/Johannesburg:20261126T102500', `UID:${o.uid || 'abc123@google.com'}`,
  'ORGANIZER;CN=Pritchart:mailto:pritchart@melsoft.example',
  `ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;CN="Khumalo, Sipho";X-NUM-GUESTS=0:mailto:${o.guest || 'sipho@fastfreight.co.za'}`,
  'ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;CN=pritchart@melsoft.example:mailto:pritchart@melsoft.example',
  'DESCRIPTION:Booked from our email about the free re', ' port', 'SUMMARY:25-minute call (Sipho Khumalo)', `STATUS:${o.status || 'CONFIRMED'}`,
  'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:This is an event reminder', 'END:VALARM', 'END:VEVENT', '',
].join('\r\n');
const OTHER = 'BEGIN:VEVENT\r\nDTSTART:20261127T120000Z\r\nUID:dentist@google.com\r\nSUMMARY:Dentist\r\nEND:VEVENT\r\n';

let calendar = ics(EVENT() + OTHER);
const botPosts: Record<string, unknown>[] = [];
let aiCalls = 0;

type M = {
  ctx: typeof import('../src/lib/auth/tenantContext'); acc: typeof import('../src/lib/auth/accounts'); st: typeof import('../src/lib/outbound/store');
  out: typeof import('../src/lib/outbound/outreach'); ad: typeof import('../src/lib/outbound/ask-discord'); bk: typeof import('../src/lib/outbound/booked');
  cal: typeof import('../src/lib/outbound/calendar'); route: typeof import('../src/app/api/discord/route'); call: typeof import('../src/app/b2b/call/[token]/route');
};
let m: M;
const T = <R>(fn: () => Promise<R> | R) => m.ctx.withTenant('default', fn);
const reply = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });

before(async () => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(typeof input === 'object' && 'url' in input ? input.url : String(input));
    const method = init?.method || 'GET';
    if (u.host === 'api.anthropic.com') {
      aiCalls++;
      const body = JSON.parse(String(init?.body || '{}')) as { model: string };
      return reply({ id: 'msg', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: `\`\`\`json\n${JSON.stringify(BRIEF)}\n\`\`\``, citations: null }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3000, output_tokens: 600 } });
    }
    if (u.host !== 'discord.com') return new Response('no', { status: 404 });
    const p = u.pathname;
    if (p === '/api/webhooks/9/b2b') return method === 'GET' ? reply({ id: '9', channel_id: '222', guild_id: '333' }) : reply({});
    if (p === '/api/v10/applications/@me') return reply({ id: '111', name: 'Thuso', verify_key: PUBLIC, bot: { username: 'Thuso' } });
    if (p === '/api/v10/channels/222' && method === 'GET') return reply({ id: '222' });
    if (p === '/api/v10/guilds/333/members/search') {
      const q = u.searchParams.get('query');
      return reply(q === 'Lerato' ? [{ user: { id: CHEER, username: 'lerato', global_name: 'Lerato' } }] : q === 'Pritchart' ? [{ user: { id: ONCALL, username: 'pritchart', global_name: 'Pritchart' } }] : []);
    }
    if (p === '/api/v10/channels/222/messages' && method === 'POST') { botPosts.push(JSON.parse(String(init?.body || '{}'))); return reply({ id: 'msg1' }); }
    return reply({ message: 'Unknown' }, 404);
  }) as typeof fetch;
  m = {
    ctx: await import('../src/lib/auth/tenantContext'), acc: await import('../src/lib/auth/accounts'), st: await import('../src/lib/outbound/store'), out: await import('../src/lib/outbound/outreach'),
    ad: await import('../src/lib/outbound/ask-discord'), bk: await import('../src/lib/outbound/booked'), cal: await import('../src/lib/outbound/calendar'),
    route: await import('../src/app/api/discord/route'), call: await import('../src/app/b2b/call/[token]/route'),
  };
  m.cal.calendarWeb.get = async () => ({ ok: true, status: 200, text: calendar });
  await T(async () => {
    m.st.saveSettings({
      services: 'Learnerships', ideal: 'Growing firms', about: 'A QCTO-accredited academy.', never: 'guarantee', callsWith: 'Pritchart',
      discordWebhook: 'https://discord.com/api/webhooks/9/b2b', discordBot: 'bot-token', cheerWho: 'Lerato', briefWho: 'Pritchart',
      smtpUser: 'team@out.example.org', fromName: 'Naledi M', calendars: 'webcal://calendar.example.org/ical/team/private-abc/basic.ics',
      magnets: [{ id: 'mg_report', name: 'The free report', about: 'What training juniors costs and returns', link: 'https://melsoft.example/report', when: 'open', on: true }, { id: 'mg_calc', name: 'The 12H calculator', about: 'The allowance', link: 'https://calc.example.org/', when: 'yes', on: true }],
    });
    const bot = (await m.ad.connectBot())!;
    assert.deepEqual([bot.cheer, bot.brief, bot.problem], [[CHEER], [ONCALL], '']);
    // A calendar's address is kept as https, and never shown again.
    assert.equal(m.st.settings().calendars, 'https://calendar.example.org/ical/team/private-abc/basic.ics');
    assert.equal(m.st.publicSettings().calendars, '•••• 1 calendar');
    m.st.saveSettings({ ...m.st.publicSettings() });
    assert.equal(m.st.settings().calendars, 'https://calendar.example.org/ical/team/private-abc/basic.ics', 'saved again without retyping it: kept');
  });
});

const company = (o: Partial<import('../src/lib/outbound/types').Company> = {}) => m.st.saveCompany(m.st.blankCompany({
  name: 'Fast Freight', domain: 'fastfreight.co.za', website: 'https://fastfreight.co.za/', what: 'Freight and warehousing in Durban.', city: 'Durban', size: '80',
  facts: [{ text: 'Advertised five junior data roles in Durban last week', url: 'https://fastfreight.co.za/careers', sign: 'hiring' }], fit: ['They hire juniors'], service: 'Data learnership', magnetId: 'mg_report', score: 8,
  contact: { name: 'Sipho Khumalo', role: 'HR', email: 'hr@fastfreight.co.za', phone: '031 000 0000', source: 'https://fastfreight.co.za/contact' }, stage: 'talking', consent: 'yes', contactedAt: NOW - 5 * 24 * H,
  said: { need: 'Data skills for new juniors', people: 'five' },
  thread: [
    { id: 'm1', who: 'us', kind: 'first', subject: 'A report for your Durban depot', text: 'Hi Sipho,\n\nI saw you are hiring five junior data people. May I send our free report?', at: NOW - 5 * 24 * H, status: 'sent' },
    { id: 'm2', who: 'them', kind: 'in', subject: 'Re: A report', text: 'Yes please, and can we talk about the juniors?', at: NOW - 4 * 24 * H, status: 'in', by: 'sipho@fastfreight.co.za' },
  ],
  ...o,
}));

async function tick(body: Record<string, unknown>) {
  const raw = JSON.stringify({ application_id: '111', channel_id: '222', ...body });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = sign(null, Buffer.from(ts + raw), keys.privateKey).toString('hex');
  const r = await m.route.POST(new Request('https://thuso.example.org/api/discord', { method: 'POST', headers: { 'x-signature-ed25519': sig, 'x-signature-timestamp': ts, 'content-type': 'application/json' }, body: raw }));
  return await r.json() as { type: number; data: { content: string; flags?: number; components?: unknown[] } };
}
const from = (id: string, name: string) => ({ member: { nick: null, user: { id, username: name.toLowerCase(), global_name: name } } });

test('a calendar is read: folded lines, zones, guests with commas in their names, alarms and cancellations', () => {
  const [e, other] = m.cal.readCalendar(calendar);
  assert.equal(e.start, CALL);
  assert.equal(e.uid, 'abc123@google.com');
  assert.deepEqual(e.people[0], { name: 'Khumalo, Sipho', email: 'sipho@fastfreight.co.za' });
  assert.equal(e.organizer, 'pritchart@melsoft.example');
  assert.equal(e.text, 'Booked from our email about the free report', 'a folded line is joined, and the alarm is not the event');
  assert.equal(e.cancelled, false);
  assert.equal(other.start, Date.parse('2026-11-27T12:00:00Z'));
  assert.equal(m.cal.timeOf('20261126'), Date.parse('2026-11-25T22:00:00Z'), 'a day starts at midnight in South Africa');
  assert.equal(m.cal.timeOf('20260715T100000', 'Europe/London'), Date.parse('2026-07-15T09:00:00Z'));
  assert.equal(m.cal.timeOf('20261126T100000', 'South Africa Standard Time'), CALL, 'an unknown zone is South African time');
  assert.equal(m.cal.readCalendar(ics(EVENT({ status: 'CANCELLED' })))[0].cancelled, true);
});

test('only a company we wrote to is matched: by its address, its domain, or the text, never by a free mail provider', () => T(() => {
  const ours = new Set(['melsoft.example']);
  const written = m.st.blankCompany({ name: 'Acme', domain: 'acme.co.za', contactedAt: NOW, stage: 'contacted', contact: { name: '', role: '', email: 'info@acme.co.za', phone: '', source: '' } });
  const gmail = m.st.blankCompany({ name: 'Solo Co', domain: 'gmail.com', contactedAt: NOW, stage: 'contacted', contact: { name: '', role: '', email: 'solo.co@gmail.com', phone: '', source: '' } });
  const never = m.st.blankCompany({ name: 'Quiet Co', domain: 'quiet.co.za', stage: 'approved', contact: { name: '', role: '', email: 'hr@quiet.co.za', phone: '', source: '' } });
  const ev = (guest: string, text = '') => ({ uid: 'x', start: CALL, summary: '', cancelled: false, people: guest ? [{ name: '', email: guest }] : [], organizer: 'p@melsoft.example', text });
  const list = [written, gmail, never];
  assert.equal(m.cal.companyOf(ev('jane@acme.co.za'), list, ours)?.name, 'Acme', 'someone else at the same company');
  assert.equal(m.cal.companyOf(ev('jane@hr.acme.co.za'), list, ours)?.name, 'Acme');
  assert.equal(m.cal.companyOf(ev('', 'Invitee Email: jane@acme.co.za'), list, ours)?.name, 'Acme', 'Calendly writes the booker in the text');
  assert.equal(m.cal.companyOf(ev('solo.co@gmail.com'), list, ours)?.name, 'Solo Co', 'their own address');
  assert.equal(m.cal.companyOf(ev('someone.else@gmail.com'), list, ours), null, 'never by the provider');
  assert.equal(m.cal.companyOf(ev('hr@quiet.co.za'), list, ours), null, 'not written to');
  assert.equal(m.cal.companyOf(ev('team@melsoft.example'), list, ours), null, 'never our own people');
}));

test('booked in the calendar: cheered once with the call brief, followed when it moves, asked about after, and the pick keeps the pipeline right', () => T(async () => {
  const c = company();
  assert.equal(await m.cal.checkCalendars('default', NOW), 1);
  assert.equal(c.stage, 'call_booked');
  assert.deepEqual([c.booked!.when, c.booked!.by, c.booked!.who, c.callAt], [CALL, 'the calendar', ['Khumalo, Sipho (sipho@fastfreight.co.za)'], '2026-11-26T10:00']);
  assert.deepEqual(m.st.runState().calendar, { checkedAt: NOW, problem: '', events: 2 });
  assert.equal(await m.cal.checkCalendars('default', NOW + 600_000), 0, 'the same call is not booked twice');

  // The brief first (words we never say are left out), then the good news, once.
  assert.equal(await m.bk.pumpBooked('default', NOW + 60_000), 1);
  assert.equal(aiCalls, 1);
  assert.deepEqual(c.brief!.worries.map((w) => w.they), ['How much of their time does it take?']);
  assert.deepEqual(c.brief!.avoid, ['Do not quote prices']);
  assert.equal(botPosts.length, 1);
  const post = botPosts[0] as { content: string; embeds: { title: string; url: string; description: string }[]; allowed_mentions: { users: string[] } };
  assert.equal(post.content, `**Great job, <@${CHEER}>!** A call is booked with **Fast Freight**: Thursday 26 November at 10:00.\n<@${ONCALL}>: everything for the call is in the brief.`);
  assert.deepEqual(post.allowed_mentions.users.sort(), [ONCALL, CHEER].sort());
  assert.match(post.embeds[0].url, /^https:\/\/thuso\.example\.org\/b2b\/call\//);
  assert.match(post.embeds[0].description, /\*\*Who is coming:\*\* Khumalo, Sipho sipho fastfreight\.co\.za/);
  assert.match(post.embeds[0].description, /\*\*How it started:\*\* our email on 20 November offered "The free report"; they answered on 21 November/);
  assert.match(post.embeds[0].description, /\[Open the call brief\]\(https:\/\/thuso\.example\.org\/b2b\/call\/[^)]+\) · \[The research\]\(https:\/\/thuso\.example\.org\/b2b\/c\//);
  assert.equal(await m.bk.pumpBooked('default', NOW + 120_000), 0, 'once');

  // The page: everything for the call, without signing in, never indexed, never the words we never say.
  const token = post.embeds[0].url.split('/b2b/call/')[1];
  const res = await m.call.GET(new Request(post.embeds[0].url), { params: Promise.resolve({ token }) });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
  const html = await res.text();
  for (const x of ['Call with Fast Freight', 'Thursday 26 November at 10:00', 'Khumalo, Sipho', 'Agree a pilot for the juniors', '10 min: their juniors', 'How many juniors start in January?', 'Still not known: by when, their budget, who decides', 'The 12H calculator', 'Do not quote prices', 'Never, in any call or email: guarantee', 'Our first email went on 20 November', 'They wrote back on 21 November', 'Yes please, and can we talk about the juniors?', 'Advertised five junior data roles', 'A second meeting with whoever decides']) assert.ok(html.includes(x), x);
  assert.ok(!html.includes('We guarantee results'));
  assert.equal((await m.call.GET(new Request(post.embeds[0].url), { params: Promise.resolve({ token: `${token.slice(0, -2)}xx` }) })).status, 404);

  // Moved in the calendar: followed, not cheered again.
  calendar = ics(EVENT({ start: '20261126T113000' }) + OTHER);
  assert.equal(await m.cal.checkCalendars('default', NOW + 20 * 60_000), 0);
  assert.deepEqual([c.booked!.when, c.booked!.movedFrom], [CALL + 90 * 60_000, CALL]);
  assert.equal(botPosts.length, 1);

  // An hour after the call, in office hours, the people on it are asked; only they may answer.
  const after = CALL + 90 * 60_000 + H + 60_000;
  assert.equal(await m.bk.pumpBooked('default', after - 2 * H), 0, 'not before');
  assert.equal(await m.bk.pumpBooked('default', after), 1);
  const how = botPosts[1] as { content: string; components: { components: { custom_id: string; options: { value: string }[] }[] }[] };
  assert.match(how.content, new RegExp(`^<@${ONCALL}> \\*\\*How did the call with Fast Freight go\\?\\*\\*`));
  assert.equal(how.components[0].components[0].custom_id, `b2b:call:${c.id}`);
  assert.deepEqual(how.components[0].components[0].options.map((o) => o.value), ['going_ahead', 'next_step', 'not_now', 'not_for_them', 'no_show']);
  assert.equal(await m.bk.pumpBooked('default', after + 60_000), 0, 'asked once');
  const no = await tick({ type: 3, data: { custom_id: `b2b:call:${c.id}`, values: ['going_ahead'] }, ...from('555555555555555555', 'Brandon') });
  assert.equal(no.data.flags, 64);
  assert.equal(c.stage, 'call_booked');
  const yes = await tick({ type: 3, data: { custom_id: `b2b:call:${c.id}`, values: ['going_ahead'] }, ...from(ONCALL, 'Pritchart') });
  assert.equal(yes.type, 7);
  assert.equal(yes.data.content, `**Fast Freight: Going ahead** (Pritchart). **A new client. Great job, <@${CHEER}>!**`);
  assert.deepEqual(yes.data.components, []);
  const won = m.st.getCompany(c.id)!;
  assert.deepEqual([won.stage, won.result!.what, won.result!.by], ['won', 'going_ahead', 'Pritchart in Discord']);
}));

test('Calendly: only the booking link\'s event type is opened, our link names the company, and a reschedule is a move', () => T(async () => {
  botPosts.length = 0;
  calendar = ics('');
  const API = 'https://api.calendly.com';
  const opened: string[] = [];
  let first = { uri: `${API}/scheduled_events/E1`, status: 'active', start_time: '2026-11-27T09:00:00.000000Z' };
  let second: typeof first | null = null;
  const c = company({ name: 'Booker Co', domain: 'bookerco.co.za', contact: { name: '', role: '', email: 'info@bookerco.co.za', phone: '', source: 'x' } });
  const invitee = { email: 'Thabo.Boss@gmail.com', name: 'Thabo Boss', status: 'active', tracking: { utm_source: 'thuso', utm_medium: 'email', utm_campaign: 'b2b', utm_content: c.id }, questions_and_answers: [{ question: 'Company', answer: 'Booker Co' }] };
  (await import('../src/lib/outbound/calendly')).calendlyWeb.get = async (url: string, token: string) => {
    opened.push(url);
    const ok = (json: unknown) => ({ ok: true, status: 200, json: json as Record<string, unknown> });
    if (token !== 'cal-token' && token !== 'no-types') return { ok: false, status: 401, json: { title: 'Unauthenticated' } };
    if (url === `${API}/users/me`) return ok({ resource: { uri: `${API}/users/U1` } });
    // A token made without event_types:read.
    if (token === 'no-types') return { ok: false, status: 403, json: { title: 'Permission Denied' } };
    if (url.startsWith(`${API}/event_types?`)) return ok({ collection: [{ uri: `${API}/event_types/B2B`, name: 'B2B call', scheduling_url: 'https://calendly.com/melsoft/b2b-call' }, { uri: `${API}/event_types/STU`, name: 'Student consultation', scheduling_url: 'https://calendly.com/melsoft/students' }] });
    if (url.startsWith(`${API}/scheduled_events?`)) {
      const ev = (x: typeof first, type = 'B2B') => ({ ...x, name: type === 'B2B' ? 'B2B call' : 'Student consultation', event_type: `${API}/event_types/${type}`, event_memberships: [{ user_email: 'nkosi@melsoft.example' }] });
      return ok({ collection: [ev(first), ...(second ? [ev(second)] : []), ev({ uri: `${API}/scheduled_events/S1`, status: 'active', start_time: '2026-11-26T12:00:00.000000Z' }, 'STU')], pagination: { next_page: null } });
    }
    if (url === `${API}/scheduled_events/E1/invitees?count=20`) return ok({ collection: [{ ...invitee, status: first.status }] });
    if (url === `${API}/scheduled_events/E2/invitees?count=20`) return ok({ collection: [invitee] });
    return { ok: false, status: 404, json: null };
  };
  m.st.saveSettings({ calendars: '', calendlyToken: 'wrong', bookingLink: 'https://calendly.com/melsoft/b2b-call' });
  assert.equal(m.st.publicSettings().calendlyToken, '••••rong', 'never shown again');
  assert.equal(await m.cal.checkCalendars('default', NOW), 0);
  assert.match(m.st.runState().calendar!.problem, /^Calendly does not accept that token: make a new one with users:read, event_types:read and scheduled_events:read ticked/);

  // Missing a scope: it says which, and never falls back to reading every call.
  opened.length = 0;
  m.st.saveSettings({ calendlyToken: 'no-types' });
  assert.equal(await m.cal.checkCalendars('default', NOW), 0);
  assert.match(m.st.runState().calendar!.problem, /may not see your event types \(event_types:read\), so it cannot keep to the B2B ones/);
  assert.ok(!opened.some((u) => u.includes('/scheduled_events')), 'no calls read without the event type');

  m.st.saveSettings({ calendlyToken: 'cal-token' });
  assert.equal(await m.cal.checkCalendars('default', NOW), 1);
  // Booked from a Gmail address: our link named the company.
  assert.deepEqual([c.stage, c.booked!.by, c.booked!.when, c.booked!.who], ['call_booked', 'Calendly', Date.parse('2026-11-27T09:00:00Z'), ['Thabo Boss (thabo.boss@gmail.com)']]);
  assert.match(m.st.runState().calendar!.scope!, /^Only the "B2B call" calls/);
  assert.ok(!opened.some((u) => u.includes('/S1/')), 'a student consultation is never opened');
  await m.bk.pumpBooked('default', NOW + 60_000);
  assert.equal(botPosts.length, 1);
  assert.match((botPosts[0] as { embeds: { footer: { text: string } }[] }).embeds[0].footer.text, /^Booked in Calendly/);

  // Rescheduled: Calendly cancels the first and books a second. It moved; nobody is cheered again.
  first = { ...first, status: 'canceled' };
  second = { uri: `${API}/scheduled_events/E2`, status: 'active', start_time: '2026-11-30T09:00:00.000000Z' };
  assert.equal(await m.cal.checkCalendars('default', NOW + 600_000), 0);
  assert.deepEqual([c.booked!.uid, c.booked!.when, c.booked!.movedFrom, c.booked!.cancelledAt, c.callAt], [`${API}/scheduled_events/E2`, Date.parse('2026-11-30T09:00:00Z'), Date.parse('2026-11-27T09:00:00Z'), undefined, '2026-11-30T11:00']);
  await m.bk.pumpBooked('default', NOW + 660_000);
  assert.equal(botPosts.length, 1);
  // Then cancelled for good.
  second = { ...second, status: 'canceled' };
  await m.cal.checkCalendars('default', NOW + 1_200_000);
  assert.ok(c.booked!.cancelledAt);
  assert.equal(c.stage, 'qualified');

  // Our Calendly link names the company it went to; any other link stays as it is.
  const mail = m.out.compose(c, { id: 'r1', who: 'us', kind: 'reply', subject: 'Re: hello', text: 'Happy to talk. Pick a time that suits you.', at: NOW, status: 'draft', magnets: ['booking'] });
  assert.ok(mail.text.includes(`Choose a time for a call: https://calendly.com/melsoft/b2b-call?utm_source=thuso&utm_medium=email&utm_campaign=b2b&utm_content=${c.id}`));
  assert.equal(m.out.compose(c, { id: 'r2', who: 'us', kind: 'reply', subject: 'x', text: 'x', at: NOW, status: 'draft', magnets: [] }).text.includes('utm_'), false);
  m.st.saveSettings({ calendlyToken: '', bookingLink: 'https://cal.example.org/team', calendars: 'https://calendar.example.org/ical/team/private-abc/basic.ics' });
}));

test('a cancelled call goes back to ready for a call; one said on the page is cheered too, with no time yet', () => T(async () => {
  botPosts.length = 0;
  const d = company({ name: 'Slow Co', domain: 'slow.co.za', contact: { name: '', role: '', email: 'hr@slow.co.za', phone: '', source: 'x' } });
  calendar = ics(EVENT({ uid: 'slow@google.com', guest: 'ann@slow.co.za' }));
  assert.equal(await m.cal.checkCalendars('default', NOW), 1);
  assert.equal(d.stage, 'call_booked');
  calendar = ics(EVENT({ uid: 'slow@google.com', guest: 'ann@slow.co.za', status: 'CANCELLED' }));
  await m.cal.checkCalendars('default', NOW + 600_000);
  assert.ok(d.booked!.cancelledAt);
  assert.equal(d.stage, 'qualified');
  assert.equal(await m.bk.pumpBooked('default', NOW + 700_000), 0, 'a cancelled call is not cheered');

  // Said on the B2B page, with no time: cheered, and the page says the time is not known.
  const e = company({ name: 'Page Co', domain: 'pageco.co.za', contact: { name: '', role: '', email: 'hr@pageco.co.za', phone: '', source: 'x' } });
  m.bk.markBooked(e, { when: m.bk.timeOfCallAt(''), who: [], by: 'Naledi M' });
  assert.equal(e.stage, 'call_booked');
  await m.bk.pumpBooked('default', NOW + 800_000);
  const post = botPosts.at(-1) as { content: string; embeds: { description: string; footer: { text: string } }[] };
  assert.match(post.content, /^\*\*Great job, <@\d+>!\*\* A call is booked with \*\*Page Co\*\*\./);
  assert.match(post.embeds[0].description, /\*\*When:\*\* not in the calendar yet/);
  assert.match(post.embeds[0].footer.text, /^Booked by Naledi M/);
  assert.deepEqual([m.bk.callAtOf(CALL), m.bk.timeOfCallAt('2026-11-26T10:00')], ['2026-11-26T10:00', CALL]);
}));
