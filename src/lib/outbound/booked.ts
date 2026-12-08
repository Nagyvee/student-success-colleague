import { getAcademyContext } from '@/lib/auth/accounts';
import { currentTenantId } from '@/lib/auth/tenantContext';
import { safeReason } from '@/lib/engine/problems';
import { isDiscordHook } from '@/lib/nurture/qualify';
import { aiReady, ask, jsonOf } from './ask';
import { link, page, plain, quiet, toChannel, type Interaction } from './ask-discord';
import { neverSaid, viewUrl, writerModel } from './outreach';
import { askReady, companies, getCompany, isWeekday, log, sastHour, saveCompany, setStage, settings, told } from './store';
import { CALL_RESULTS, peopleOf, type CallBrief, type CallResultKind, type Company } from './types';

/* A call is booked: the team hears it, with everything for the call.
 *
 * Found in the team's calendar (or said on the B2B page), a call booked by a
 * company we wrote to is cheered in the B2B channel, and the people on the
 * call get a link (it opens without signing in): when, who is coming, how it
 * started, what they told us, the research, and Thuso's notes for the call.
 * An hour after the call, the people on it are asked how it went: one pick
 * keeps the pipeline right. */

const DAY = 86_400_000;
const SAST = 2 * 3_600_000;

/** The call's page: everything for the people on it, without signing in. */
export const callUrl = (c: Company, tenantId = currentTenantId(), now = Date.now()) => viewUrl(c, tenantId, now).replace('/b2b/c/', '/b2b/call/');

/** "Tuesday 15 December at 10:00", South African time. */
export function whenWords(t: number): string {
  if (!t) return '';
  const f = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Johannesburg', ...o }).format(new Date(t));
  return `${f({ weekday: 'long' })} ${f({ day: 'numeric' })} ${f({ month: 'long' })} at ${f({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}`;
}
const dayWords = (t: number) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Johannesburg', day: 'numeric', month: 'long' }).format(new Date(t));

/** "in Calendly", "in the calendar", or "by" the person who said so on the B2B page. */
export const bookedWhere = (by: string) => (by === 'the calendar' || by === 'Calendly' ? `in ${by}` : `by ${by}`);

/** The page's "Call" field (YYYY-MM-DDTHH:MM, South African time) and back. */
export const callAtOf = (t: number) => new Date(t + SAST).toISOString().slice(0, 16);
export const timeOfCallAt = (v: string | undefined) => (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v || '') ? Date.parse(`${v}:00+02:00`) : 0);

/** A call is booked with them: the stage moves, and the brief and the good news follow (in the pump). */
export function markBooked(c: Company, o: { when: number; who: string[]; by: string; uid?: string }, tenantId = currentTenantId(), now = Date.now()): Company {
  c.booked = { at: now, when: o.when, who: o.who.slice(0, 6), by: o.by, ...(o.uid ? { uid: o.uid } : {}) };
  c.brief = undefined;
  c.result = undefined;
  // Booking a call is saying yes to hearing from us.
  setStage(c, c.stage === 'won' ? 'won' : 'call_booked', { ...(o.when ? { callAt: callAtOf(o.when) } : {}), ...(c.consent !== 'no' ? { consent: 'yes' as const } : {}), ...(c.qualifiedAt ? {} : { qualifiedAt: now }) });
  saveCompany(c, tenantId);
  log('system', 'lms', `B2B: a call is booked with ${c.name}${o.when ? ` for ${whenWords(o.when)}` : ''} (${o.by}).`);
  return c;
}

/* ── The brief ────────────────────────────────────────────────────────────── */

const word = (v: unknown, max = 300) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const words = (v: unknown, n: number, max = 220) => (Array.isArray(v) ? v.map((x) => word(x, max)).filter(Boolean).slice(0, n) : []);

/** Our conversation, oldest first, for the AI and the page (their stop link is never in it). */
export const conversation = (c: Company) => c.thread.filter((m) => m.status === 'sent' || m.status === 'in').sort((a, b) => a.at - b.at);

/** What we still do not know about what they need. */
export const unknowns = (c: Company): string[] => [
  !c.said.need ? 'what they need' : '', !c.said.people ? 'for how many people' : '', !c.said.timing ? 'by when' : '', !c.said.budget ? 'their budget' : '', !c.said.decider ? 'who decides' : '',
].filter(Boolean);

/** Thuso's notes for the call: only from what we know, and never words we never say. */
export async function writeBrief(c: Company, tenantId = currentTenantId(), now = Date.now()): Promise<CallBrief | null> {
  const s = told(tenantId, now);
  const b = c.booked;
  if (!b) return null;
  b.briefTries = (b.briefTries || 0) + 1;
  saveCompany(c, tenantId);
  const academy = getAcademyContext(tenantId).academyName;
  const never = s.never.split(/\n+/).map((x) => x.trim()).filter(Boolean);
  const talk = conversation(c).slice(-10).map((m) => `${m.who === 'us' ? 'US' : 'THEM'} (${dayWords(m.at)}): ${m.text.slice(0, 1500)}`).join('\n---\n');
  try {
    const a = await ask({
      model: writerModel(tenantId), maxTokens: 2500, kind: 'write',
      system: `You prepare ${s.callsWith || 'our team'} at ${academy}, a South African academy that trains companies' people, for a call a company booked with us. You write for our own people: plain South African English, short and concrete. Use only what is below; when something is not known, say it is to be asked, never guess. No buzzwords, no promises about results or money, and nothing about us that is not in About us or What we sell.\nAbout us: ${s.about}\nWhat we sell: ${s.services}${s.rules ? `\nHow we speak: ${s.rules}` : ''}${never.length ? `\nNever say (where it says "only with", never the first without the second): ${never.join('; ')}` : ''}`,
      prompt: `The call: ${b.when ? `${whenWords(b.when)} (South African time)` : 'time not known yet'}, about 25 minutes${b.who.length ? `, with ${b.who.join(', ')}` : ''}.\nThe company: ${c.name}. ${c.what}\n${[c.sector, [c.city, c.province].filter(Boolean).join(', '), peopleOf(c.size)].filter(Boolean).join(' · ')}\nTrue things about them:\n${c.facts.map((f) => `- ${f.text}`).join('\n') || '- (none)'}\nWhy they might train people: ${c.fit.join('; ') || 'not known'}${c.bbbee?.expires ? `\nB-BBEE: ${c.bbbee.level || 'level not known'}, the certificate runs out on ${c.bbbee.expires}` : ''}${c.concerns ? `\nWorth knowing: ${c.concerns}` : ''}\nWhat we thought to offer first: ${c.service || 'not decided'}\nWhat they told us: ${JSON.stringify(c.said)}${c.summary ? `\nIn short: ${c.summary}` : ''}\nStill not known: ${unknowns(c).join(', ') || 'nothing'}\nFree things we have: ${s.magnets.filter((m) => m.on).map((m) => `${m.name} (${m.about})`).join('; ') || 'none'}\n\nOur conversation, oldest first:\n${talk || '(they booked from our first email)'}\n\nWrite our team's notes for the call. JSON only:\n{"goal": "what this call is for, one sentence", "opener": "how to open, one or two sentences, using one true thing about them or what they said", "agenda": ["4 or 5 short steps for 25 minutes, each with its minutes"], "learn": ["3 to 5 questions to ask, first what we still do not know"], "offer": "what to propose and why it fits them, two or three sentences, only from What we sell", "worries": [{"they": "a worry they may raise", "we": "an honest answer, only from About us or What we sell"}], "avoid": ["2 to 4 things not to say or do on this call"], "next": "the next step to agree before the call ends"}`,
    });
    const j = jsonOf<Record<string, unknown>>(a);
    if (!j) return null;
    // A line with words we never say is left out, whatever else it says.
    const ok = (t: string) => Boolean(t) && !neverSaid(t, s.never).length;
    const brief: CallBrief = {
      at: now, goal: word(j.goal), opener: word(j.opener, 400), agenda: words(j.agenda, 6).filter(ok), learn: words(j.learn, 6).filter(ok), offer: word(j.offer, 600), next: word(j.next),
      worries: (Array.isArray(j.worries) ? j.worries : []).map((w) => ({ they: word((w as Record<string, unknown>)?.they, 200), we: word((w as Record<string, unknown>)?.we, 400) })).filter((w) => w.they && w.we && ok(`${w.they}\n${w.we}`)).slice(0, 4),
      avoid: words(j.avoid, 5).filter(ok),
    };
    for (const k of ['goal', 'opener', 'offer', 'next'] as const) if (!ok(brief[k])) brief[k] = '';
    if (!brief.goal && !brief.agenda.length && !brief.learn.length) return null;
    const fresh = getCompany(c.id, tenantId) || c;
    fresh.brief = brief;
    saveCompany(fresh, tenantId);
    return brief;
  } catch (e) {
    log('system', 'error', `B2B: the notes for the call with ${c.name} could not be written: ${safeReason((e as Error).message)}`);
    return null;
  }
}

/* ── Discord ──────────────────────────────────────────────────────────────── */

const tags = (ids: string[] | undefined) => (ids || []).map((id) => `<@${id}>`).join(' ');
/** Tagged when the bot knows them, otherwise named. */
const people = (ids: string[] | undefined, names: string) => tags(ids) || plain(names.split(/[,;\n]+/).map((x) => x.trim().replace(/^@/, '')).filter(Boolean).join(', '), 120);

/** How it started, in a line: our email and what they did. */
function story(c: Company, tenantId: string): string {
  const first = c.thread.find((m) => m.kind === 'first' && m.status === 'sent');
  const theirs = c.thread.filter((m) => m.who === 'them');
  const offer = settings(tenantId).magnets.find((m) => m.id === c.magnetId);
  return [
    first ? `our email on ${dayWords(first.at)}${offer ? ` offered "${plain(offer.name, 80)}"` : ''}` : '',
    theirs.length ? `they answered ${theirs.length === 1 ? `on ${dayWords(theirs[0].at)}` : `${theirs.length} times, last on ${dayWords(theirs.at(-1)!.at)}`}` : 'they booked from it',
  ].filter(Boolean).join('; ');
}

/** "Great job!" in the B2B channel, with the call's page for the people on it. */
export function bookedCard(c: Company, tenantId = currentTenantId(), now = Date.now()): Record<string, unknown> {
  const s = settings(tenantId);
  const b = c.booked!;
  const cheer = people(s.bot?.cheer, s.cheerWho);
  const team = people(s.bot?.brief, s.briefWho || s.callsWith);
  const said = [['Need', c.said.need], ['People', c.said.people], ['When', c.said.timing], ['Budget', c.said.budget]].filter(([, v]) => v).map(([k, v]) => `${k}: ${plain(String(v), 120)}`).join(' · ');
  const sign = c.facts.find((f) => f.sign)?.text || c.fit[0] || '';
  return {
    content: `**Great job${cheer ? `, ${cheer}` : ''}!** A call is booked with **${plain(c.name, 80)}**${b.when ? `: ${whenWords(b.when)}` : ''}.${team ? `\n${team}: everything for the call is in the brief.` : ''}`,
    embeds: [{
      title: `Call with ${plain(c.name, 100)}`, url: callUrl(c, tenantId, now), color: 0xff7300,
      description: [
        `**When:** ${b.when ? `${whenWords(b.when)} (South African time)` : 'not in the calendar yet'}`,
        `**Who is coming:** ${plain(b.who.join(', ') || [c.contact.name, c.contact.role].filter(Boolean).join(', ') || c.contact.email || 'see the calendar', 300)}`,
        `**How it started:** ${plain(story(c, tenantId), 300)}`,
        said ? `**They told us:** ${said}` : '',
        sign ? `**Why them:** ${plain(sign, 200)}` : '',
        '',
        `${link(callUrl(c, tenantId, now), 'Open the call brief')} · ${link(viewUrl(c, tenantId, now), 'The research')}`,
      ].filter((x, i, all) => x || all[i - 1]).join('\n').slice(0, 3900),
      footer: { text: `Booked ${bookedWhere(b.by)} · ${peopleOf(c.size) || 'size not known'}${c.city ? ` · ${c.city}` : ''}`.slice(0, 300) },
    }],
    allowed_mentions: { parse: [], users: [...new Set([...(s.bot?.cheer || []), ...(s.bot?.brief || [])])].slice(0, 20) },
  };
}

/** Asked an hour after the call: how did it go? */
export function howCard(c: Company, tenantId = currentTenantId(), now = Date.now()): Record<string, unknown> {
  const s = settings(tenantId);
  const team = tags(s.bot?.brief) || tags(s.bot?.cheer);
  const b = c.booked!;
  return {
    content: `${team ? `${team} ` : ''}**How did the call with ${plain(c.name, 80)} go?**${askReady(s) ? ' Pick one, and the pipeline stays right.' : ` Say so on the B2B page: ${page(tenantId)}`}`,
    embeds: [{ title: plain(c.name, 120), url: callUrl(c, tenantId, now), color: 0x0a1733, description: `${b.when ? `Call on ${whenWords(b.when)}` : 'The call'} · ${link(callUrl(c, tenantId, now), 'The call brief')}` }],
    components: [{ type: 1, components: [{ type: 3, custom_id: `b2b:call:${c.id}`, placeholder: 'How did it go?', min_values: 1, max_values: 1, options: CALL_RESULTS.map((r) => ({ label: r.label, value: r.id, description: r.hint })) }] }],
    allowed_mentions: { parse: [], users: [...new Set([...(s.bot?.brief || []), ...(s.bot?.cheer || [])])].slice(0, 20) },
  };
}

/** What came of the call: the stage follows. */
export function noteResult(c: Company, what: CallResultKind, by: string, tenantId = currentTenantId(), now = Date.now(), note = ''): Company {
  const when = c.booked?.when ? ` on ${dayWords(c.booked.when)}` : '';
  c.result = { at: now, by, what, ...(note ? { note } : {}) };
  if (what === 'going_ahead') setStage(c, 'won');
  else if (what === 'next_step') setStage(c, 'qualified', { summary: `Next step agreed on the call${when} (${by}).` });
  else if (what === 'not_now') setStage(c, 'lost', { lostReason: `Not now, after the call${when}` });
  else if (what === 'not_for_them') setStage(c, 'lost', { lostReason: `Not for them, after the call${when}` });
  else setStage(c, 'qualified', { summary: `Did not come to the call${when}: book it again.` });
  saveCompany(c, tenantId);
  log('system', 'lms', `B2B: the call with ${c.name}: ${CALL_RESULTS.find((r) => r.id === what)?.label} (${by}).`);
  return c;
}

/** Someone said how the call went, in Discord. */
export function onCallResult(i: Interaction, tenantId = currentTenantId(), now = Date.now()): Record<string, unknown> {
  const s = settings(tenantId);
  if (!s.bot || i.channel_id !== s.bot.channelId) return quiet('This only works in the B2B channel.');
  const user = i.member?.user || i.user;
  const name = plain(i.member?.nick || user?.global_name || user?.username || 'someone', 60);
  const may = [...(s.bot.brief || []), ...(s.bot.cheer || []), ...(s.bot.who || [])];
  if (may.length && !may.includes(String(user?.id || ''))) return quiet(`Only the people on the call say how it went. You can see it on the B2B page: ${page(tenantId)}`);
  const c = getCompany(String(i.data?.custom_id || '').slice('b2b:call:'.length), tenantId);
  const what = String((Array.isArray(i.data?.values) ? i.data!.values : [])[0] || '') as CallResultKind;
  const r = CALL_RESULTS.find((x) => x.id === what);
  if (!c || !r) return quiet('Thuso does not know that one any more.');
  noteResult(c, what, `${name} in Discord`, tenantId, now);
  const cheer = what === 'going_ahead' ? ` **A new client. Great job${tags(s.bot.cheer) ? `, ${tags(s.bot.cheer)}` : ''}!**` : '';
  return { type: 7, data: { content: `**${plain(c.name, 80)}: ${r.label}** (${name}).${cheer}`, embeds: [{ title: plain(c.name, 120), url: callUrl(c, tenantId, now), color: what === 'going_ahead' ? 0xff7300 : 0x0a1733, description: `${r.hint}. ${link(callUrl(c, tenantId, now), 'The call brief')}` }], components: [], allowed_mentions: { parse: [] } } };
}

/* ── The pump ─────────────────────────────────────────────────────────────── */

const writing = new Set<string>();

/** Each minute: the brief for a new booking (one at a time), the good news once it is written, and an hour after a call, how it went. */
export async function pumpBooked(tenantId = currentTenantId(), now = Date.now()): Promise<number> {
  const s = settings(tenantId);
  const discord = askReady(s) || isDiscordHook(s.discordWebhook);
  const list = companies(tenantId).filter((c) => c.booked && !c.booked.cancelledAt);
  let n = 0;
  const next = list.find((c) => !c.brief && (c.booked!.briefTries || 0) < 3 && now - c.booked!.at < 7 * DAY);
  if (next && aiReady() && !writing.has(tenantId)) {
    writing.add(tenantId);
    try { await writeBrief(next, tenantId, now); } finally { writing.delete(tenantId); }
  }
  for (const c of list) {
    const b = c.booked!;
    // The good news waits for the brief, a quarter of an hour at most.
    if (!b.cheeredAt && (c.brief || (b.briefTries || 0) >= 3 || !aiReady() || now - b.at > 15 * 60_000)) {
      if (!discord || now - b.at > 2 * DAY || await toChannel(tenantId, bookedCard(c, tenantId, now))) { b.cheeredAt = now; saveCompany(c, tenantId); n++; }
      continue;
    }
    // An hour after the call (three days after a booking with no time), in office hours, once.
    const due = b.when ? b.when + 3_600_000 : b.at + 3 * DAY;
    if (b.cheeredAt && !c.result && !b.askedAt && now >= due && now - due < 14 * DAY && isWeekday(now) && sastHour(now) >= 8 && sastHour(now) < 17 && c.stage === 'call_booked') {
      if (!discord || await toChannel(tenantId, howCard(c, tenantId, now))) { b.askedAt = now; saveCompany(c, tenantId); n++; }
    }
  }
  return n;
}
