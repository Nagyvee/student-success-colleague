import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* The lead cards in the team's Discord channel are short: who and why in the
 * title (it opens the lead in the dialer), their points and what they did, and
 * (when they said yes) their own words. The full brief is in the dialer's
 * notes. The long cards Thuso posted before are shortened in place by
 * themselves, once, a page at a time; nothing else in the channel is touched. */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thuso-discordcards-'));
process.chdir(dir);
for (const k of ['DATABASE_URL', 'PGHOST', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'SMTP_HOST', 'DIALER_API_KEY']) delete process.env[k];
process.env.SENDING_PAUSED = 'true';
process.env.DISCORD_LEADS_WEBHOOK = 'https://discord.com/api/webhooks/123/abc';
process.env.DIALER_URL = 'https://dialer.example.org/';

type M = {
  ctx: typeof import('../src/lib/auth/tenantContext');
  q: typeof import('../src/lib/nurture/qualify');
  tidy: typeof import('../src/lib/nurture/discordTidy');
  st: typeof import('../src/lib/outbound/store');
  rec: typeof import('../src/lib/data/records');
  src: typeof import('../src/lib/data/sources');
  store: typeof import('../src/lib/engine/store');
};
let m: M;
const T = <R>(fn: () => Promise<R> | R) => m.ctx.withTenant('default', fn);

type Embed = { title?: string; url?: string; description?: string; color?: number; timestamp?: string; footer?: { text: string } };
type Msg = { id: string; webhook_id?: string; embeds?: Embed[] };
let channel: Msg[] = [];
let readStatus = 200;
const edits: { id: string; body: { embeds: Embed[]; content?: string } }[] = [];
const reads: string[] = [];
const realFetch = globalThis.fetch;
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });

before(async () => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === 'https://discord.com/api/webhooks/123/abc') return json({ id: '123', channel_id: '555', type: 1 });
    const page = /^https:\/\/discord\.com\/api\/v10\/channels\/555\/messages\?limit=(\d+)(?:&before=(\d+))?$/.exec(url);
    if (page) {
      reads.push(url);
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bot bot-token', 'the channel is read with the bot');
      if (readStatus !== 200) return json({ message: 'Missing Access', code: 50001 }, readStatus);
      const from = page[2] ? channel.findIndex((x) => x.id === page[2]) + 1 : 0;
      return json(channel.slice(from, from + Number(page[1])));
    }
    const edit = /^https:\/\/discord\.com\/api\/webhooks\/123\/abc\/messages\/(\d+)$/.exec(url);
    if (edit) {
      assert.equal(init?.method, 'PATCH');
      edits.push({ id: edit[1], body: JSON.parse(String(init?.body)) });
      return json({ id: edit[1] });
    }
    if (url.startsWith('https://discord.com/')) throw new Error(`unexpected Discord call: ${url}`);
    return realFetch(input, init);
  }) as typeof fetch;
  m = {
    ctx: await import('../src/lib/auth/tenantContext'),
    q: await import('../src/lib/nurture/qualify'),
    tidy: await import('../src/lib/nurture/discordTidy'),
    st: await import('../src/lib/outbound/store'),
    rec: await import('../src/lib/data/records'),
    src: await import('../src/lib/data/sources'),
    store: await import('../src/lib/engine/store'),
  };
});

beforeEach(() => { edits.length = 0; reads.length = 0; readStatus = 200; });

const HOT = {
  name: 'Lindiwe Khoza', email: 'lindiwe@example.com', phone: '+27820000011',
  fields: { engagement_score: '8', nurture_opens: '3', fit_done: 'yes', fit_track: 'The Builder', fit_programme: 'Software Development', platform: 'ig', last_reply: 'Is there a payment plan?' },
};
const CALL = {
  name: 'Ayanda Zulu', email: 'ayanda@example.com', phone: '+27820000012',
  fields: { engagement_score: '4', nurture_opens: '2', interest: 'Data Science', platform: 'fb', funding_said: 'Myself' },
};

test('a hot lead: one line, the engagement only', () => T(() => {
  const v = m.q.cardViewFor(HOT, { reason: 'hot' }, { inDialer: true, dialer: 'moved to New in the dialer', assignee: 'Thabile Mhlanga', url: 'https://dialer.example.org/leads/9f1c2d3e-aaaa' });
  const card = m.q.leadCard(v);
  assert.equal(card.title, 'Lindiwe Khoza is hot');
  assert.equal(card.url, 'https://dialer.example.org/leads/9f1c2d3e-aaaa', 'the title opens them in the dialer');
  assert.equal(card.description, 'Software Development · 8 points: took the quiz, opened 3 emails');
  assert.equal(card.footer, 'In Thabile’s leads · the full brief is in their notes');
}));

test('a lead who said yes: the engagement, when to call, and their own words', () => T(() => {
  const v = m.q.cardViewFor(CALL, { reason: 'call', bestTime: 'After 5pm', note: 'Please call me after work, I want to start in January.' }, { inDialer: true, dialer: 'moved to New in the dialer' });
  const card = m.q.leadCard(v);
  assert.equal(card.title, 'Ayanda Zulu asked us to call them');
  assert.equal(card.url, undefined, 'no link without their id in the dialer');
  assert.equal(card.description, 'Data Analytics with Python & SQL · 4 points: opened 2 emails · best time: After 5pm\n“Please call me after work, I want to start in January.”');
  assert.equal(card.footer, 'In the dialer, not given to anyone yet · the full brief is in their notes');
  // With nothing typed, their last reply is shown; a long one is cut.
  const long = m.q.leadCard(m.q.cardViewFor({ ...CALL, fields: { ...CALL.fields, last_reply: 'x '.repeat(200) } }, { reason: 'ready' }, { inDialer: true, dialer: 'added' }));
  const words = long.description.split('\n')[1];
  assert.ok(words.startsWith('“x x') && words.endsWith('…”') && words.length < 170, words);
}));

test('a lead the dialer could not take: the number to call is on the card', () => T(() => {
  const card = m.q.leadCard(m.q.cardViewFor(CALL, { reason: 'enrol' }, { inDialer: false, dialer: 'the dialer is not connected' }));
  assert.equal(card.description.split('\n').length, 2);
  assert.match(card.description, /\nNot in the dialer \(the dialer is not connected\): call \+27820000012 from here\.$/);
  assert.equal(card.footer, 'Thuso');
}));

test('what a lead did, in a few words; the quiz names its best fit only when it is not their programme', () => {
  assert.deepEqual(m.q.didInShort({ fit_done: 'yes', fit_programme: 'Cybersecurity', nurture_seen: 'video', nurture_opens: '1', voucher_code: 'V1' }, 'Data Science'),
    ['took the quiz (best fit Cybersecurity)', 'watched their video', 'opened 1 email', 'holds a voucher']);
  assert.deepEqual(m.q.didInShort({ fit_track: 'The Builder', fit_programme: 'Software Development' }, 'Software Development'), ['took the quiz']);
  assert.deepEqual(m.q.didInShort({}), []);
});

test('the dialer link is made only from a real lead id', () => {
  assert.equal(m.q.dialerLeadUrl('https://dialer.example.org/', '0b8f1c2e-1111-4a2b-9c3d-123456789abc'), 'https://dialer.example.org/leads/0b8f1c2e-1111-4a2b-9c3d-123456789abc');
  assert.equal(m.q.dialerLeadUrl('https://dialer.example.org', 'r1'), '');
  assert.equal(m.q.dialerLeadUrl('https://dialer.example.org', '../admin'), '');
  assert.equal(m.q.dialerLeadUrl('', '0b8f1c2e-1111'), '');
});

/** A card as Thuso posted them before: the whole brief, the dialer line, phone and email. */
const oldCard = (rec: { name: string; email: string; phone: string; fields: Record<string, string> }, q: import('../src/lib/nurture/qualify').QualifyInput, dialerLine: string, test = false): Embed => ({
  title: `${test ? '[TEST] ' : ''}${rec.name}: ${m.q.QUALIFY_REASON[q.reason].said}`,
  description: `${m.q.leadBrief(rec, q)}\n\n${dialerLine}\nPhone: ${rec.phone || 'none'}\nEmail: ${rec.email}\nMelsoft Academy · Thuso`,
  color: q.reason === 'hot' ? 0x720075 : 0xff7300,
  timestamp: '2026-12-01T10:00:00.000+00:00',
});

test('an old long card is read back into the same short card a new one would be', () => T(() => {
  const hot = m.tidy.parseOldCard(oldCard(HOT, { reason: 'hot' }, 'In the dialer: moved to New, assigned to Thabile Mhlanga. Thabile, call today: they are in your leads.'));
  assert.ok(hot);
  assert.deepEqual(m.q.leadCard(hot!), {
    title: 'Lindiwe Khoza is hot',
    description: 'Software Development · 8 points: took the quiz, opened 3 emails',
    footer: 'In Thabile’s leads · the full brief is in their notes',
  });
  const said = m.tidy.parseOldCard(
    oldCard(CALL, { reason: 'call', bestTime: 'After 5pm', note: 'Please call me after work.' }, 'In the dialer: moved to New, not assigned to anyone yet. Call now, or the dialer calls them.'),
    (email) => (email === 'ayanda@example.com' ? { url: 'https://dialer.example.org/leads/0b8f1c2e-1111', assignee: 'Brandon Nkosi' } : {}),
  );
  assert.deepEqual(m.q.leadCard(said!), {
    title: 'Ayanda Zulu asked us to call them',
    url: 'https://dialer.example.org/leads/0b8f1c2e-1111',
    description: 'Data Analytics with Python & SQL · 4 points: opened 2 emails · best time: After 5pm\n“Please call me after work.”',
    footer: 'In Brandon’s leads · the full brief is in their notes',
  }, 'who has them today, not who had them then');
  const outside = m.tidy.parseOldCard(oldCard(CALL, { reason: 'ready', phone: '+27829999999' }, 'Not in the dialer (failed: HTTP 500 (try again)): call from here.'));
  assert.match(m.q.leadCard(outside!).description, /\nNot in the dialer \(failed: HTTP 500 \(try again\)\): call \+27829999999 from here\.$/);
}));

test('only old lead cards are read as such: reports, alerts, tests and short cards are not', () => {
  const none = [
    { title: '📊 Admissions · Mon 7 Dec', description: 'Melsoft Academy · Fri 4 Dec 17:00 to Mon 7 Dec 17:00' },
    { title: 'Thuso is connected', description: 'Qualified leads will appear here, short: who, why, their points and their own words.' },
    { title: 'Ayanda Zulu asked us to call them', description: 'Data Analytics with Python & SQL · 4 points: opened 2 emails' },
    { title: '🚨 Critical: WhatsApp follow-ups are not going out', description: 'Why: Plan expired.' },
    {},
  ];
  for (const c of none) assert.equal(m.tidy.parseOldCard(c), null, c.title);
});

const filler = (id: number): Msg => ({ id: String(id), embeds: [] });

test('past cards are shortened by themselves, newest first, a page at a time; the rest of the channel is left alone', () => T(async () => {
  m.rec.upsertRecord(m.src.LEADS_SOURCE_ID, { key: 'ayanda@example.com', name: 'Ayanda Zulu', email: 'ayanda@example.com', phone: CALL.phone, fields: { dialer_lead_id: '0b8f1c2e-1111-4a2b-9c3d-123456789abc', dialer_assigned_to: 'Brandon Nkosi' } });
  // Without the bot nothing can be read: it says so once and waits.
  let st = await m.tidy.tidyPastCards('default', Date.parse('2026-12-14T08:00:00Z'));
  assert.match(st.problem || '', /Discord bot/);
  assert.equal(reads.length, 0);
  assert.equal((await m.tidy.tidyPastCards('default', Date.parse('2026-12-14T09:00:00Z'))).problem, st.problem, 'it waits before trying again');
  assert.equal(reads.length, 0);

  m.st.saveSettings({ discordBot: 'bot-token' });
  // Newest first, as Discord gives them: 100 on the first page, 4 on the second.
  channel = [
    { id: '1000', webhook_id: '123', embeds: [oldCard(HOT, { reason: 'hot' }, 'In the dialer: moved to New, not assigned to anyone yet. Call today, or the dialer calls them.')] },
    { id: '999', webhook_id: '123', embeds: [{ title: '📊 Admissions report · Fri 11 Dec', description: 'Melsoft Academy · from Thu 10 Dec 17:00 to Fri 11 Dec 17:00 (South African time).' }] },
    ...Array.from({ length: 97 }, (_, i) => filler(998 - i)),
    { id: '901', webhook_id: '123', embeds: [oldCard(CALL, { reason: 'call', note: 'Call me' }, 'In the dialer: moved to New, assigned to Thabile Mhlanga. Thabile, call now: they are in your leads.')] },
    { id: '900', webhook_id: '777', embeds: [oldCard(CALL, { reason: 'call' }, 'In the dialer: added.')] },
    { id: '899', webhook_id: '123', embeds: [oldCard(HOT, { reason: 'hot' }, 'In the dialer: added, not assigned to anyone yet. Call today, or the dialer calls them.', true)] },
    filler(898),
    filler(897),
  ];
  st = await m.tidy.tidyPastCards('default', Date.parse('2026-12-14T15:00:00Z'));
  assert.equal(st.done, true);
  assert.equal(st.problem, undefined);
  assert.deepEqual([st.looked, st.shortened, st.failed], [104, 3, 0]);
  assert.equal(reads.length, 2);
  assert.match(reads[1], /&before=901$/, 'the second page starts after the last message read');
  assert.deepEqual(edits.map((e) => e.id), ['1000', '901', '899'], 'not the report, not another webhook’s card, not people’s messages');

  const [hot, call, testCard] = edits.map((e) => e.body);
  assert.equal(hot.content, undefined, 'the message line (and its ping) is left as it was');
  assert.deepEqual(hot.embeds[0], {
    title: 'Lindiwe Khoza is hot', description: 'Software Development · 8 points: took the quiz, opened 3 emails',
    footer: { text: 'In the dialer, not given to anyone yet · the full brief is in their notes' }, color: 0x720075, timestamp: '2026-12-01T10:00:00.000+00:00',
  });
  assert.equal(call.embeds[0].url, 'https://dialer.example.org/leads/0b8f1c2e-1111-4a2b-9c3d-123456789abc');
  assert.equal(call.embeds[0].footer?.text, 'In Brandon’s leads · the full brief is in their notes');
  assert.equal(call.embeds[0].description, 'Data Analytics with Python & SQL · 4 points: opened 2 emails\n“Call me”');
  assert.equal(testCard.embeds[0].title, '[TEST] Lindiwe Khoza is hot');

  // Done for good: nothing is read again.
  reads.length = 0;
  await m.tidy.tidyPastCards('default', Date.parse('2026-12-15T15:00:00Z'));
  assert.equal(reads.length, 0);
}));

test('a bot that cannot see the channel is told once, with what to allow, and tried again later', () => T(async () => {
  const fresh = 'other';
  fs.mkdirSync(path.join(dir, '.data'), { recursive: true });
  await m.ctx.withTenant(fresh, async () => {
    m.st.saveSettings({ discordBot: 'bot-token' }, fresh);
    readStatus = 403;
    const at = Date.parse('2026-12-14T08:00:00Z');
    const st = await m.tidy.tidyPastCards(fresh, at);
    assert.match(st.problem || '', /View Channel and Read Message History/);
    assert.equal(st.tryAt, at + 6 * 3_600_000);
    assert.equal(edits.length, 0);
    await m.tidy.tidyPastCards(fresh, at + 3_600_000);
    assert.equal(reads.length, 1, 'not tried again within six hours');
    readStatus = 200;
    channel = [filler(5), filler(4)];
    const later = await m.tidy.tidyPastCards(fresh, at + 7 * 3_600_000);
    assert.equal(later.done, true);
    assert.equal(later.problem, undefined);
  });
}));
