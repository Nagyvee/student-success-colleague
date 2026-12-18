import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* The 60% scholarship (melsoftacademy.com/scholarship) arrives in Thuso's
 * message library as a draft, once, for a person to approve. Approved, the
 * reply agents know it, exactly as written, with its conditions, its link and
 * its end; it stops by itself after 25 January 2027 23:59; and an offer that
 * ended (Black Friday) is said to be over. */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thuso-offerseeds-'));
process.chdir(dir);
for (const k of ['DATABASE_URL', 'PGHOST', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'SMTP_HOST']) delete process.env[k];
process.env.ACADEMY_NAME = 'Melsoft Academy';
process.env.SENDING_PAUSED = 'true';
process.env.PUBLIC_BASE_URL = 'https://thuso.example.org';
process.env.DISCORD_LEADS_WEBHOOK = 'https://discord.com/api/webhooks/123/abc';
const discord: { content: string; embeds: { title: string; description: string }[] }[] = [];
const realFetch = globalThis.fetch;

type M = {
  ctx: typeof import('../src/lib/auth/tenantContext');
  os: typeof import('../src/lib/nurture/offerSeeds');
  lib: typeof import('../src/lib/nurture/library');
  video: typeof import('../src/lib/nurture/video');
  store: typeof import('../src/lib/nurture/store');
  rec: typeof import('../src/lib/data/records');
  src: typeof import('../src/lib/data/sources');
  track: typeof import('../src/lib/nurture/track');
  go: typeof import('../src/app/go/[token]/route');
};
let m: M;
const T = <R>(fn: () => Promise<R> | R) => m.ctx.withTenant('default', fn);
// Friday 18 December 2026, 10:00 in South Africa.
const NOW = Date.parse('2026-12-18T08:00:00Z');

before(async () => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith('https://discord.com/api/webhooks/')) { discord.push(JSON.parse(String(init?.body || '{}'))); return new Response('{"id":"1"}', { status: 200 }); }
    return realFetch(input, init);
  }) as typeof fetch;
  m = {
    ctx: await import('../src/lib/auth/tenantContext'),
    os: await import('../src/lib/nurture/offerSeeds'),
    lib: await import('../src/lib/nurture/library'),
    video: await import('../src/lib/nurture/video'),
    store: await import('../src/lib/nurture/store'),
    rec: await import('../src/lib/data/records'),
    src: await import('../src/lib/data/sources'),
    track: await import('../src/lib/nurture/track'),
    go: await import('../src/app/go/[token]/route'),
  };
});

test('the scholarship arrives once, as a draft that passes the checks, ending on 25 January 2027 at 23:59', () => T(() => {
  const added = m.os.seedOffers('default', NOW);
  assert.equal(added.length, 1);
  const msg = added[0];
  assert.equal(msg.status, 'draft', 'a person approves what goes out');
  assert.deepEqual(msg.check, { pass: true, notes: [] }, 'Approve will not refuse it');
  assert.equal(msg.stage, 'offer');
  assert.equal(msg.audience, 'everyone');
  assert.equal(new Date(msg.expiresAt!).toISOString(), '2027-01-25T21:59:00.000Z');
  assert.deepEqual(msg.cta, { target: 'enrol', label: 'Yes, I want the scholarship' }, 'Thuso’s own yes, not the website');
  assert.equal(msg.infoUrl, 'https://www.melsoftacademy.com/scholarship');
  assert.doesNotMatch(`${msg.body} ${msg.waBody}`, /link|website|apply\?/i);
  for (const fact of ['R 29 999 instead of R 74 999', 'one upfront payment', 'Nothing is paid when you apply', 'completed matric', '25 January 2027', 'NQF Level 6', 'guaranteed internship'])
    assert.ok(msg.body.includes(fact), fact);
  assert.ok((msg.waBody || '').split(/\s+/).length <= 60, 'a short WhatsApp version');
  assert.equal(m.os.seedOffers('default', NOW + 60_000).length, 0, 'once');
  // Deleted by the team: it stays deleted.
  m.lib.deleteMessage(msg.id);
  assert.equal(m.os.seedOffers('default', NOW + 120_000).length, 0);
}));

test('only for Melsoft, and never after it ends', () => T(() => {
  const other = { ...m.os.SCHOLARSHIP, key: 'other-academy', academy: /acme/i };
  assert.equal(m.os.seedOffers('default', NOW, [other]).length, 0);
  const late = { ...m.os.SCHOLARSHIP, key: 'late' };
  assert.equal(m.os.seedOffers('default', m.os.SCHOLARSHIP_ENDS + 1, [late]).length, 0);
}));

test('approved, the agents know it with its conditions, the page only for whoever asks; it stops by itself; an ended offer is over', () => T(() => {
  const seed = { ...m.os.SCHOLARSHIP, key: 'scholarship-again' };
  const [msg] = m.os.seedOffers('default', NOW, [seed]);
  assert.match(m.lib.liveOffersText(NOW), /^Today is 18 December 2026\. Any other offer, discount or voucher you may know of whose end date has passed is over: never offer it\.$/, 'a draft is not an offer yet');
  assert.equal(m.lib.approveMessage(msg.id, 'Nigel').error, undefined);
  const text = m.lib.liveOffersText(NOW);
  assert.match(text, /^Current offers/);
  assert.match(text, /60% off an accredited tech qualification: .*you pay R 29 999 instead of R 74 999, in one upfront payment/);
  assert.match(text, /Applications close on 25 January 2027, the day classes start\. \(ends 25 January 2027\) \(a page about it, only for someone who asks for one: https:\/\/www\.melsoftacademy\.com\/scholarship\)/);
  assert.match(text, /Nobody needs to go to the website for an offer: they say yes .* and a Student Advisor calls them and sets everything up\. Never send them to the website to apply; give a link only when they ask for one\./);
  assert.doesNotMatch(text, /apply\?scholarship/);
  assert.match(text, /never that they have it or were awarded it/);
  assert.match(text, /whose end date has passed is over/);
  assert.doesNotMatch(m.lib.liveOffersText(m.os.SCHOLARSHIP_ENDS + 60_000), /R 29 999/, 'after 25 January 2027 23:59 it is gone');
}));

test('a lead gets it by name, with Thuso’s yes button and "reply yes"; nothing sends them to the website', () => T(() => {
  const msg = m.lib.listMessages().find((x) => x.name.startsWith('60% scholarship') && x.status === 'approved')!;
  const r = m.lib.renderForLead(msg, { key: 'thandi@example.com', sourceId: m.src.LEADS_SOURCE_ID, name: 'Thandi Mokoena', fields: { first_name: 'Thandi' } }, { name: 'Naledi', office: 'Admissions' });
  assert.equal(r.subject, 'Thandi, 60% off an accredited tech qualification');
  assert.match(r.text, /^Hi Thandi,/);
  assert.match(r.ctaHref || '', /^https:\/\/thuso\.example\.org\/go\//, 'the button is Thuso’s own page');
  assert.match(r.html, /Yes, I want the scholarship/);
  assert.match(r.text, /Or simply reply "yes" to this email/);
  assert.match(r.whatsapp, /Applications close on 25 January 2027\.\n\nJust reply YES and we'll call you\./);
  assert.doesNotMatch(`${r.html} ${r.text} ${r.whatsapp}`, /melsoftacademy\.com\/apply/);
  assert.doesNotMatch(r.text, /\{\{/);
}));

test('tapping yes works as always: qualified as wanting the offer, the team hears in Discord', () => T(async () => {
  const msg = m.lib.listMessages().find((x) => x.name.startsWith('60% scholarship') && x.status === 'approved')!;
  m.rec.upsertRecord(m.src.LEADS_SOURCE_ID, { key: 'sipho@example.com', name: 'Sipho Ndlovu', email: 'sipho@example.com', phone: '+27821234567', fields: { engagement_score: '5', interest: 'Cybersecurity' } });
  const token = m.track.signTrack({ t: 'default', s: m.src.LEADS_SOURCE_ID, k: 'sipho@example.com', m: msg.id, x: 'enrol' });
  const page = await m.go.GET(new Request(`https://thuso.example.org/go/${token}`, { headers: { 'user-agent': 'Mozilla/5.0' } }), { params: Promise.resolve({ token }) });
  assert.equal(page.status, 200, 'a short page asks when to call');
  const form = new FormData();
  form.set('phone', '082 123 4567');
  form.set('when', 'This afternoon');
  await m.go.POST(new Request(`https://thuso.example.org/go/${token}`, { method: 'POST', body: form, headers: { 'user-agent': 'Mozilla/5.0' } }), { params: Promise.resolve({ token }) });
  const f = m.rec.getRecord(m.src.LEADS_SOURCE_ID, 'sipho@example.com')!.fields;
  assert.equal(f.qualified, 'yes');
  assert.equal(f.qualified_reason, 'offer');
  assert.match(f.lead_brief_sales, /^Thuso qualified: Sipho Ndlovu wants the offer \(60% scholarship, closes 25 January 2027\)\. Call immediately\./);
  const card = discord.at(-1)!;
  assert.match(card.content, /Hot qualified lead: call immediately/);
  assert.equal(card.embeds[0].title, 'Sipho Ndlovu wants the offer');
}));

test('videos follow the offers: made with other offers (Black Friday), they are rewritten; made with the live ones, they stay', () => T(async () => {
  const key = m.lib.liveOffersKey(NOW);
  assert.ok(key, 'the approved scholarship is live');
  const video = (programme: string, extra: Record<string, unknown>) => ({ id: `pv_${programme}`, programme, title: programme, slides: [], tutorName: 'Naledi', viaAi: true, createdAt: 1, views: 0, ...extra });
  const meta = m.store.meta();
  meta.videos = [
    video('Software Developer', { offersKey: undefined }),
    video('Data Science Practitioner', { offersKey: key }),
    video('Cybersecurity Analyst', { offersKey: 'msg_bf:1764539999000:1' }),
    video('AI Software Developer', { offersKey: key, viaAi: false }),
  ] as never;
  m.store.metaDoc.save();
  assert.equal(await m.video.refreshExpiredVideos(NOW), 2, 'the one made before offers were tracked, and the Black Friday one');
  const after = (p: string) => m.store.meta().videos.find((v) => v.programme === p)!;
  assert.ok(after('Software Developer').createdAt > 1 && after('Cybersecurity Analyst').createdAt > 1, 'rewritten');
  assert.equal(after('Data Science Practitioner').createdAt, 1, 'already made with the scholarship');
  assert.equal(after('Software Developer').offersKey, key);
  // When the offer ends, the key changes again: the videos are rewritten without it.
  assert.notEqual(m.lib.liveOffersKey(m.os.SCHOLARSHIP_ENDS + 60_000), key);
}));

test('the first version, with the website button, is brought up to date: approved stays approved, edits stay', () => T(() => {
  const old = { ...m.os.SCHOLARSHIP, key: 'scholarship-v1', name: '60% scholarship (apply by 25 January 2027)', older: undefined,
    cta: { target: 'url' as const, label: 'Apply for the scholarship', url: 'https://www.melsoftacademy.com/apply?scholarship=1' },
    waBody: `${m.os.SCHOLARSHIP.waBody} Shall I send you the link to apply?`, infoUrl: undefined };
  const [v1] = m.os.seedOffers('default', NOW, [old]);
  // Approved, and its subject changed by the team.
  const { saveMessage } = m.lib;
  saveMessage({ ...v1, id: v1.id, subject: '{{first_name}}, our 60% scholarship is open' });
  assert.equal(m.lib.approveMessage(v1.id, 'Thabile').error, undefined);
  m.os.seedOffers('default', NOW + 60_000, [{ ...m.os.SCHOLARSHIP, key: 'scholarship-v1' }]);
  const now = m.lib.getMessage(v1.id)!;
  assert.deepEqual(now.cta, { target: 'enrol', label: 'Yes, I want the scholarship' });
  assert.equal(now.infoUrl, 'https://www.melsoftacademy.com/scholarship');
  assert.equal(now.name, '60% scholarship, closes 25 January 2027');
  assert.doesNotMatch(now.waBody || '', /link/);
  assert.equal(now.subject, '{{first_name}}, our 60% scholarship is open', 'the team’s edit stays');
  assert.equal(now.status, 'approved');
  assert.equal(now.approvedBy, 'Thabile');
  // Once up to date, nothing more happens.
  const at = now.updatedAt;
  m.os.seedOffers('default', NOW + 120_000, [{ ...m.os.SCHOLARSHIP, key: 'scholarship-v1' }]);
  assert.equal(m.lib.getMessage(v1.id)!.updatedAt, at);
}));
