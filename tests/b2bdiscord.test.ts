import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* Ticking the day's first emails in Discord: the bot is found from its token
 * alone, the good companies get their first email written, the B2B channel is
 * asked once each weekday at the hour in Settings, the links open without
 * signing in, and only a tick Discord really signed, from someone who may
 * tick, is an OK. */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thuso-b2bdiscord-'));
process.chdir(dir);
for (const k of ['DATABASE_URL', 'PGHOST', 'OPENAI_API_KEY', 'SMTP_HOST', 'DISCORD_LEADS_WEBHOOK', 'ANTHROPIC_MODEL', 'ANTHROPIC_BASE_URL']) delete process.env[k];
process.env.ANTHROPIC_API_KEY = 'test-key';
process.env.SENDING_PAUSED = 'false';
process.env.PUBLIC_BASE_URL = 'https://thuso.example.org';

// Wednesday 25 November 2026, 09:00 in South Africa.
const NOW = Date.parse('2026-11-25T07:00:00Z');
const realNow = Date.now;
const startedAt = realNow();
Date.now = () => NOW + (realNow() - startedAt);
const H = 3_600_000;
const DAY = 24 * H;

const keys = generateKeyPairSync('ed25519');
const PUBLIC = keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
const other = generateKeyPairSync('ed25519');
const PRITCHART = '444444444444444444';

const FIRST = { subject: 'A report for your Durban depot', text: 'Hi Sipho,\n\nI read that you opened a depot in Durban in October, and that you take on a lot of juniors there.\n\nWe put together a free report on what training juniors costs and returns. It may help with the new team. May I send it to you?' };
const botPosts: Record<string, unknown>[] = [];
const hookPosts: Record<string, unknown>[] = [];
let patched: Record<string, unknown> | null = null;
let appStatus = 200;
let channelSeen = true;
let aiDown = false;

type M = {
  ctx: typeof import('../src/lib/auth/tenantContext'); acc: typeof import('../src/lib/auth/accounts'); st: typeof import('../src/lib/outbound/store');
  out: typeof import('../src/lib/outbound/outreach'); ad: typeof import('../src/lib/outbound/ask-discord'); run: typeof import('../src/lib/outbound/run');
  route: typeof import('../src/app/api/discord/route'); view: typeof import('../src/app/b2b/c/[token]/route');
};
let m: M;
const T = <R>(fn: () => Promise<R> | R) => m.ctx.withTenant('default', fn);
const reply = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });

before(async () => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(typeof input === 'object' && 'url' in input ? input.url : String(input));
    const method = init?.method || 'GET';
    if (u.host === 'api.anthropic.com') {
      if (aiDown) return reply({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, 529);
      const body = JSON.parse(String(init?.body || '{}')) as { model: string };
      return reply({ id: 'msg', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: `\`\`\`json\n${JSON.stringify(FIRST)}\n\`\`\``, citations: null }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 2000, output_tokens: 300 } });
    }
    if (u.host !== 'discord.com') return new Response('no', { status: 404 });
    const p = u.pathname;
    if (p === '/api/webhooks/9/b2b') { if (method === 'GET') return reply({ id: '9', channel_id: '222', guild_id: '333' }); hookPosts.push(JSON.parse(String(init?.body || '{}'))); return reply({}); }
    if (p === '/api/v10/applications/@me' && method === 'GET') return appStatus === 200 ? reply({ id: '111', name: 'Thuso', verify_key: PUBLIC, bot: { username: 'Thuso' } }) : reply({ message: '401: Unauthorized' }, appStatus);
    if (p === '/api/v10/applications/@me' && method === 'PATCH') { patched = JSON.parse(String(init?.body || '{}')); return reply({ id: '111' }); }
    if (p === '/api/v10/channels/222' && method === 'GET') return channelSeen ? reply({ id: '222' }) : reply({ message: 'Missing Access' }, 403);
    if (p === '/api/v10/guilds/333' && method === 'GET') return reply({ id: '333' });
    if (p === '/api/v10/guilds/333/members/search') return reply(u.searchParams.get('query') === 'Pritchart' ? [{ user: { id: PRITCHART, username: 'pritchart', global_name: 'Pritchart' } }] : []);
    if (p === '/api/v10/channels/222/messages' && method === 'POST') { botPosts.push(JSON.parse(String(init?.body || '{}'))); return reply({ id: 'msg1' }); }
    return reply({ message: 'Unknown' }, 404);
  }) as typeof fetch;
  m = {
    ctx: await import('../src/lib/auth/tenantContext'), acc: await import('../src/lib/auth/accounts'), st: await import('../src/lib/outbound/store'), out: await import('../src/lib/outbound/outreach'),
    ad: await import('../src/lib/outbound/ask-discord'), run: await import('../src/lib/outbound/run'), route: await import('../src/app/api/discord/route'), view: await import('../src/app/b2b/c/[token]/route'),
  };
  await T(() => {
    m.acc.updateTenantIntegrations('default', { liveOutreachEnabled: true });
    m.st.saveSettings({
      services: 'Learnerships', ideal: 'Growing firms', addressOnly: true, minScore: 6, researchOn: false, discordWebhook: 'https://discord.com/api/webhooks/9/b2b',
      sendingOn: true, sendPerDay: 5, smtpHost: 'smtp.example.org', smtpPort: 465, smtpUser: 'team@out.example.org', smtpPass: 'pw', fromName: 'Naledi M', fromTitle: 'Partnerships', bookingLink: 'https://cal.example.org/team', address: '1 Main Road, Durban',
      magnets: [{ id: 'mg_report', name: 'The free report', about: 'What training juniors costs and returns', link: 'https://melsoft.example/report', when: 'open', on: true }],
    });
  });
});

const company = (o: Partial<import('../src/lib/outbound/types').Company> = {}) => m.st.saveCompany(m.st.blankCompany({
  name: 'Fast Freight', domain: 'fastfreight.co.za', website: 'https://fastfreight.co.za/', what: 'Freight and warehousing in Durban.', city: 'Durban', size: '80',
  facts: [{ text: 'Advertised five junior data roles in Durban last week', url: 'https://fastfreight.co.za/careers', sign: 'hiring' }], fit: ['They hire juniors'], service: 'Data learnership', magnetId: 'mg_report', score: 8,
  contact: { name: 'Sipho Khumalo', role: 'HR', email: 'hr@fastfreight.co.za', phone: '', source: 'https://fastfreight.co.za/contact' }, listedOn: m.st.sastDay(NOW), ...o,
}));

/** What Discord would send: signed with its key (or another), now (or long ago). */
async function tick(body: Record<string, unknown>, o: { key?: typeof keys.privateKey; at?: number } = {}) {
  const raw = JSON.stringify({ application_id: '111', channel_id: '222', ...body });
  const ts = String(Math.floor((o.at ?? Date.now()) / 1000));
  const sig = sign(null, Buffer.from(ts + raw), o.key || keys.privateKey).toString('hex');
  const r = await m.route.POST(new Request('https://thuso.example.org/api/discord', { method: 'POST', headers: { 'x-signature-ed25519': sig, 'x-signature-timestamp': ts, 'content-type': 'application/json' }, body: raw }));
  return { status: r.status, json: r.status === 200 ? await r.json() as { type: number; data?: { content?: string; flags?: number; embeds?: { title: string; description: string }[]; components?: unknown[] } } : null };
}
const from = (id: string, name: string) => ({ member: { nick: null, user: { id, username: name.toLowerCase(), global_name: name } } });

test('a wrong token says so in words, and nothing is asked in Discord', () => T(async () => {
  appStatus = 401;
  m.st.saveSettings({ discordBot: 'not-a-token' });
  const bot = await m.ad.connectBot();
  assert.match(bot!.problem, /Discord does not know that token/);
  assert.equal(m.st.askReady(m.st.settings()), false);
  appStatus = 200;
  // In the server, but the B2B channel is private: it says how to let it in, not to invite it again.
  channelSeen = false;
  m.st.saveSettings({ discordBot: 'bot-token' });
  assert.match((await m.ad.connectBot())!.problem, /^Thuso is in your server but cannot see the B2B channel \(it is private\)\. In Discord: the channel's settings → Permissions → Add members or roles → Thuso/);
  assert.equal(m.st.askReady(m.st.settings()), false);
  channelSeen = true;
}));

test('ticked in Discord: found from the token alone, written ahead, asked once at 10:00, read without signing in, and a signed tick is an OK', () => T(async () => {
  m.st.saveSettings({ discordBot: 'bot-token', askWho: 'Pritchart', askHour: 10 });
  const bot = (await m.ad.connectBot())!;
  assert.deepEqual([bot.appId, bot.channelId, bot.guildId, bot.who, bot.inServer, bot.endpoint, bot.problem], ['111', '222', '333', [PRITCHART], true, true, '']);
  assert.equal(patched!.interactions_endpoint_url, 'https://thuso.example.org/api/discord', 'Discord is told where to send the ticks');
  assert.ok(m.st.askReady(m.st.settings()));
  assert.match(m.st.publicSettings().discordBot, /^••••oken$/, 'the token is never shown again');
  assert.match(m.ad.inviteUrl(bot), /client_id=111&scope=bot&permissions=84992&guild_id=333/);
  // Saved again without retyping the token: what was found stays.
  m.st.saveSettings({ ...m.st.publicSettings(), askHour: 10 });
  assert.equal(m.st.settings().bot?.appId, '111');

  // A good company on the day's list gets its first email written, without a Yes on the page.
  const c = company();
  const low = company({ name: 'Low Co', domain: 'low.co.za', score: 4, contact: { name: '', role: '', email: 'hr@low.co.za', phone: '', source: 'x' } });
  await m.out.draftNext();
  assert.equal(c.stage, 'approved');
  assert.equal(c.decidedBy, 'Thuso, to ask in Discord');
  assert.deepEqual(c.thread.map((x) => [x.kind, x.status]), [['first', 'draft']]);
  await m.out.draftNext();
  assert.equal(low.stage, 'found', 'below the lowest score: not written');

  // Not before 10:00; at 10:00 once a day, and only as the bot.
  assert.equal(await m.ad.postAsk('default', NOW), 0);
  assert.equal(await m.ad.postAsk('default', NOW + H), 1);
  assert.equal(await m.ad.postAsk('default', NOW + 3 * H), 0, 'once a day');
  assert.equal(botPosts.length, 1);
  const msg = botPosts[0] as { content: string; embeds: { title: string; description: string; footer: { text: string } }[]; components: { components: { custom_id: string; max_values: number; options: { label: string; value: string; description: string }[] }[] }[]; allowed_mentions: { users: string[] } };
  assert.match(msg.content, new RegExp(`^<@${PRITCHART}> \\*\\*Companies to write to today\\.\\*\\*`));
  assert.deepEqual(msg.allowed_mentions.users, [PRITCHART]);
  assert.equal(msg.embeds[0].title, '1 first email to OK');
  assert.match(msg.embeds[0].description, /^\*\*1\. Fast Freight\*\* · 8\/10 · Durban · 80 people\nAdvertised five junior data roles in Durban last week · \[Research and email\]\(https:\/\/thuso\.example\.org\/b2b\/c\//);
  assert.match(msg.embeds[0].footer.text, /weekdays from 08:30 to 16:30, 5 a day/);
  assert.deepEqual(msg.components.map((r) => r.components[0].custom_id), ['b2b:ok', 'b2b:no']);
  assert.deepEqual(msg.components[0].components[0].options, [{ label: 'Fast Freight', value: c.id, description: '8/10 · to hr@fastfreight.co.za' }]);

  // The link: the research and the email, without signing in; their stop link is only named.
  const url = /\((https:\/\/thuso\.example\.org\/b2b\/c\/[^)]+)\)/.exec(msg.embeds[0].description)![1];
  const token = url.split('/b2b/c/')[1];
  const page = await m.view.GET(new Request(url), { params: Promise.resolve({ token }) });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow');
  const html = await page.text();
  for (const x of ['Fast Freight', '8/10', 'Advertised five junior data roles', 'A report for your Durban depot', 'hr@fastfreight.co.za', 'Waiting for an OK', '[their link to stop our emails]']) assert.ok(html.includes(x), x);
  assert.ok(!html.includes(m.out.stopUrl(c)), 'never the stop link itself');
  assert.equal((await m.view.GET(new Request(url), { params: Promise.resolve({ token: `${token.slice(0, -2)}xx` }) })).status, 404);
  assert.ok(m.out.readView(token, NOW + 300 * DAY), 'kept for later: it still opens months on');
  assert.equal(m.out.readView(token, NOW + 367 * DAY), null, 'a year later it does not open');

  // Only what Discord signed, lately.
  assert.equal((await tick({ type: 1 }, { key: other.privateKey })).status, 401);
  assert.equal((await tick({ type: 1 }, { at: Date.now() - 10 * 60_000 })).status, 401);
  assert.deepEqual((await tick({ type: 1 })).json, { type: 1 });
  // Someone else may not tick.
  const no = await tick({ type: 3, data: { custom_id: 'b2b:ok', values: [c.id] }, ...from('555555555555555555', 'Brandon') });
  assert.equal(no.json!.data!.flags, 64);
  assert.match(no.json!.data!.content!, /^Only Pritchart may tick these/);
  assert.equal(c.thread[0].status, 'draft');
  // Not from the B2B channel.
  assert.match((await tick({ type: 3, channel_id: '999', data: { custom_id: 'b2b:ok', values: [c.id] }, ...from(PRITCHART, 'Pritchart') })).json!.data!.content!, /only works in the B2B channel/);
  // Pritchart ticks: the same as OK on the page, and the message shows what is left.
  const ok = await tick({ type: 3, data: { custom_id: 'b2b:ok', values: [c.id] }, ...from(PRITCHART, 'Pritchart') });
  assert.equal(ok.json!.type, 7);
  const after = m.st.getCompany(c.id)!;
  assert.deepEqual([after.thread[0].status, after.thread[0].by, after.decidedBy], ['ready', 'Pritchart in Discord', 'Pritchart in Discord']);
  assert.match(ok.json!.data!.content!, /^\*\*All done for today\.\*\*/);
  assert.deepEqual(ok.json!.data!.components, []);
  // What was ticked keeps its link, to open the research and the email later.
  assert.match(ok.json!.data!.embeds!.at(-1)!.description, /^OK'd by Pritchart: \[Fast Freight\]\(https:\/\/thuso\.example\.org\/b2b\/c\/[^)\s]+\) · 8\/10$/);
  // Ticked twice (an old message): nothing more, and it says why.
  const again = await tick({ type: 3, data: { custom_id: 'b2b:ok', values: [c.id] }, ...from(PRITCHART, 'Pritchart') });
  assert.match(again.json!.data!.embeds!.at(-1)!.description, /Not done: Fast Freight: its first email was OK'd or changed already/);

  // Not for us: off the list, and Thuso learns from it.
  const d = company({ name: 'Slow Co', domain: 'slow.co.za', contact: { name: '', role: '', email: 'hr@slow.co.za', phone: '', source: 'x' } });
  await m.out.draftNext();
  assert.equal(d.stage, 'approved');
  await tick({ type: 3, data: { custom_id: 'b2b:no', values: [d.id] }, ...from(PRITCHART, 'Pritchart') });
  const gone = m.st.getCompany(d.id)!;
  assert.deepEqual([gone.stage, gone.rejectReason, gone.decidedBy, gone.thread.length], ['rejected', 'Not a real fit', 'Pritchart in Discord', 0]);

  // With the bot, the morning's list is not posted as well: the 10:00 question is it.
  botPosts.length = 0; hookPosts.length = 0;
  company({ name: 'Later Co', domain: 'later.co.za', contact: { name: '', role: '', email: 'hr@later.co.za', phone: '', source: 'x' } });
  Object.assign(m.st.runState(), { day: m.st.sastDay(NOW), researched: 3, posted: false });
  await m.run.finishDay('default', NOW);
  assert.deepEqual([botPosts.length, hookPosts.length], [0, 0]);
}));

test("Thuso's plain backup is never ticked in Discord: the AI is asked again, and one OK'd before is held", () => T(async () => {
  const sent: string[] = [];
  m.out.mailer.make = (() => ({ sendMail: async (o: { to: string }) => { sent.push(o.to); return { messageId: '<x@y>' }; } })) as unknown as typeof m.out.mailer.make;
  const firstOf = (c: { thread: import('../src/lib/outbound/types').Message[] }) => c.thread.find((x) => x.kind === 'first')!;
  const until = async (ok: () => boolean) => { for (let i = 0; i < 6 && !ok(); i++) await m.out.draftNext(); };

  // The AI is busy: Thuso's plain email, plain sentences, marked, and why.
  aiDown = true;
  const c = company({ name: 'Rock Mining (Pty) Ltd', domain: 'rock.co.za', city: 'Port Shepstone', service: 'Proof Run learnership pilot', contact: { name: '', role: '', email: 'recruitment@rock.co.za', phone: '', source: 'x' } });
  m.out.approve(c, 'Thuso, to ask in Discord');
  await m.out.draftFirst(c);
  const b = firstOf(c);
  assert.deepEqual([b.status, b.tries, m.out.isBackup(b), b.subject], ['draft', 1, true, 'The free report for Rock Mining']);
  assert.match(b.backup!, /^the AI could not be reached/);
  assert.match(b.text, /^Hello Rock Mining team,\n\nI was reading about Rock Mining in Port Shepstone\. I'm with .+, and we train companies' people in practical technology skills\.\n\nWe have put together the free report: what training juniors costs and returns\. May I send it to you\?$/);
  assert.deepEqual(m.out.draftProblems(b.subject, b.text, 'first'), []);
  assert.match(b.error!, /^Thuso's plain backup, not written for them/);

  // Never asked about in Discord, and a tick on an older message does not send it.
  assert.ok(!m.ad.waiting().some((x) => x.id === c.id));
  const t = await tick({ type: 3, data: { custom_id: 'b2b:ok', values: [c.id] }, ...from(PRITCHART, 'Pritchart') });
  assert.match(t.json!.data!.embeds!.at(-1)!.description, /Not done: Rock Mining Pty Ltd: its email is Thuso's plain backup, not written for them/);
  assert.equal(firstOf(c).status, 'draft');
  // The page says so too.
  const token = m.out.viewUrl(c).split('/b2b/c/')[1];
  assert.match(await (await m.view.GET(new Request('https://thuso.example.org/'), { params: Promise.resolve({ token }) })).text(), /This email is Thuso&#39;s plain backup|This email is Thuso's plain backup/);

  // Asked again after an hour (not before), up to four times; this time the AI writes it, and it waits for a tick.
  aiDown = false;
  assert.equal(m.out.retryDue(b), false);
  assert.ok(m.out.retryDue(b, Date.now() + H + 1000));
  assert.equal(m.out.retryDue({ ...b, tries: 4 }, Date.now() + 9 * H), false);
  b.at -= H + 1000;
  await until(() => !m.out.isBackup(firstOf(c)));
  assert.deepEqual([firstOf(c).subject, firstOf(c).status, m.out.isBackup(firstOf(c))], [FIRST.subject, 'draft', false]);
  assert.ok(m.ad.waiting().some((x) => x.id === c.id), 'now it is asked about');

  // One OK'd in Discord before backups were marked: held when it is due, then written again and asked about again.
  const old = company({ name: 'Old Quarry', domain: 'oldquarry.co.za', contact: { name: '', role: '', email: 'jobs@oldquarry.co.za', phone: '', source: 'x' } });
  m.out.approve(old, 'Thuso, to ask in Discord');
  old.thread = [{ id: 'm_old', who: 'us', kind: 'first', subject: 'The free report for Old Quarry', text: 'Hello Old Quarry team,\n\nI read that they hire. We train teams in Proof Run learnership pilot, and it made me think of you.\n\nWe have put together the free report. May I send it to you?', at: Date.now() - 2 * H, status: 'ready', by: 'Pritchart in Discord' }];
  m.st.saveCompany(old);
  assert.ok(m.out.isBackup(old.thread[0]));
  assert.equal(await m.out.pumpSend('default', Date.now()), 0);
  assert.deepEqual([old.thread[0].status, sent], ['draft', []]);
  assert.match(old.thread[0].error!, /^Not sent: it is Thuso's plain backup/);
  await until(() => !m.out.isBackup(firstOf(old)));
  assert.deepEqual([firstOf(old).subject, firstOf(old).status], [FIRST.subject, 'draft']);
  // Read by a person in Thuso: theirs to send.
  assert.equal(m.out.isBackup({ ...old.thread[0], text: 'We train teams in X, and it made me think of you.\n\nWe have put together it.', backup: '' }), false);
}));
