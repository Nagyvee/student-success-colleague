import { currentTenantId } from '@/lib/auth/tenantContext';
import { safeReason } from '@/lib/engine/problems';
import { mayRead } from './pages';
import { calendarList, companies, log, runState, saveCompany, saveRun, settings } from './store';
import { callAtOf, markBooked } from './booked';
import { readCalendly } from './calendly';
import type { Company } from './types';

/* Calls booked with the team, found in the team's calendars.
 *
 * Whatever the booking link is (Google's booking page, Calendly, Cal.com,
 * Microsoft Bookings), the booking ends up as an event in someone's calendar,
 * with the person who booked as a guest. Thuso reads those calendars through
 * their secret iCal address, every ten minutes, and a guest from a company we
 * wrote to is a call booked. Nothing else in the calendar is kept. */

const SAST = 2 * 3_600_000;
const MAX_BYTES = 6_000_000;

/** One event, as much as Thuso needs of it. `companyId`: the company our booking link named (Calendly). `from`: where it was read. */
export interface CalEvent { uid: string; start: number; summary: string; cancelled: boolean; people: { name: string; email: string }[]; organizer: string; text: string; companyId?: string; from?: 'Calendly' }

/** "Doe, Jane" stays one name: a colon or semicolon inside quotes is not the end. */
function cut(line: string): { name: string; params: Record<string, string>; value: string } | null {
  let quoted = false;
  let colon = -1;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') quoted = !quoted;
    else if (line[i] === ':' && !quoted) { colon = i; break; }
  }
  if (colon < 1) return null;
  const [name, ...rest] = line.slice(0, colon).split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/);
  const params: Record<string, string> = {};
  for (const p of rest) { const eq = p.indexOf('='); if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, ''); }
  return { name: name.toUpperCase(), params, value: line.slice(colon + 1) };
}

const unescape = (v: string) => v.replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');

/** How far a time zone is from UTC at that moment (South Africa's when the zone is not known). */
function offsetOf(tz: string, at: number): number {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(at)).map((x) => [x.type, x.value]));
    return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)) - at;
  } catch {
    return SAST;
  }
}

/** "20261215T080000Z", or a time in a zone, or a day: the moment it is. */
export function timeOf(value: string, tz = ''): number {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(value.trim());
  if (!m) return 0;
  const utc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0));
  if (m[7]) return utc;
  const zone = tz.replace(/^\/+/, '') || 'Africa/Johannesburg';
  return utc - offsetOf(zone, utc);
}

/** The events of an iCal file. */
export function readCalendar(ics: string): CalEvent[] {
  const lines = ics.replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '').split('\n');
  const out: CalEvent[] = [];
  let cur: CalEvent | null = null;
  let depth = 0;
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') { cur = { uid: '', start: 0, summary: '', cancelled: false, people: [], organizer: '', text: '' }; depth = 0; continue; }
    if (!cur) continue;
    // An alarm inside an event has lines of its own.
    if (/^BEGIN:/.test(line)) { depth++; continue; }
    if (/^END:/.test(line) && depth) { depth--; continue; }
    if (line === 'END:VEVENT') { if (cur.start) out.push(cur); cur = null; continue; }
    if (depth) continue;
    const p = cut(line);
    if (!p) continue;
    const mail = p.value.replace(/^mailto:/i, '').trim().toLowerCase();
    if (p.name === 'UID') cur.uid = p.value.trim().slice(0, 300);
    else if (p.name === 'DTSTART') cur.start = timeOf(p.value, p.params.TZID || '');
    else if (p.name === 'SUMMARY') cur.summary = unescape(p.value).slice(0, 300);
    else if (p.name === 'STATUS') cur.cancelled = /cancel/i.test(p.value);
    else if (p.name === 'DESCRIPTION') cur.text = unescape(p.value).slice(0, 4000);
    else if (p.name === 'ORGANIZER') cur.organizer = mail;
    else if (p.name === 'ATTENDEE' && /@/.test(mail)) cur.people.push({ name: unescape(p.params.CN || '').replace(/^"|"$/g, '').slice(0, 80), email: mail.slice(0, 160) });
  }
  return out;
}

/** Free email providers: a guest from one is only matched by their own address, never by the provider. */
const FREE = /^(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|mac|aol|proton|protonmail|pm|mweb|telkomsa|vodamail|webmail|zoho|gmx|mail|rocketmail|lantic|absamail|iafrica|xsinet)\./i;

/** Every address in the event that is not ours: its guests, whoever organised it, and those its text names (Calendly writes the booker's there).
 *  Ours: our own addresses, and our company's domain (never a free mail provider's). */
function addresses(e: CalEvent, ours: Set<string>, oursEmails: Set<string> = new Set()): { email: string; name: string }[] {
  const inText = [...e.text.matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)].map((m) => ({ email: m[0].toLowerCase(), name: '' }));
  const all = [...e.people, ...(e.organizer ? [{ name: '', email: e.organizer }] : []), ...inText].filter((p) => !oursEmails.has(p.email) && !ours.has(p.email.split('@')[1]));
  return all.filter((p, i) => all.findIndex((x) => x.email === p.email) === i);
}

/** Our own people in these events: the mailbox, Calendly's hosts, and whoever organises most of a calendar's events (its owner). */
export function oursIn(events: CalEvent[], mailbox: string): { domains: Set<string>; emails: Set<string> } {
  const count = new Map<string, number>();
  for (const e of events) if (!e.from && e.organizer) count.set(e.organizer, (count.get(e.organizer) || 0) + 1);
  const owner = [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
  const emails = new Set([mailbox.toLowerCase(), owner, ...events.filter((e) => e.from === 'Calendly').map((e) => e.organizer)].filter((x) => x.includes('@')));
  return { emails, domains: new Set([...emails].map((x) => x.split('@')[1]).filter((d) => d && !FREE.test(d))) };
}

/** The company we wrote to that this event is with, if any. */
export function companyOf(e: CalEvent, list: Company[], ours: Set<string>, oursEmails: Set<string> = new Set()): Company | null {
  const people = addresses(e, ours, oursEmails);
  if (!people.length) return null;
  const written = list.filter((c) => c.contactedAt && c.consent !== 'no' && c.stage !== 'rejected');
  for (const p of people) {
    const domain = p.email.split('@')[1] || '';
    const c = written.find((x) => x.contact.email.toLowerCase() === p.email || x.thread.some((m) => m.who === 'them' && (m.by || '').toLowerCase().includes(p.email)))
      || (!FREE.test(domain) ? written.find((x) => x.domain && (domain === x.domain || domain.endsWith(`.${x.domain}`))) : undefined);
    if (c) return c;
  }
  return null;
}

/** Who is coming, in words: their names (or addresses) from that company. */
const comingFrom = (e: CalEvent, c: Company, ours: Set<string>, oursEmails: Set<string>) => addresses(e, ours, oursEmails)
  .filter((p) => p.email === c.contact.email.toLowerCase() || (c.domain && (p.email.endsWith(`@${c.domain}`) || p.email.endsWith(`.${c.domain}`))) || e.people.some((x) => x.email === p.email))
  .map((p) => (p.name && p.name.toLowerCase() !== p.email ? `${p.name} (${p.email})` : p.email)).slice(0, 6);

/** Replaced by the tests. */
export const calendarWeb = { get: async (url: string): Promise<{ ok: boolean; status: number; text: string }> => {
  const res = await fetch(url, { headers: { accept: 'text/calendar,text/plain;q=0.8' }, redirect: 'follow', signal: AbortSignal.timeout(20_000) });
  const text = (await res.text()).slice(0, MAX_BYTES);
  return { ok: res.ok, status: res.status, text };
} };

const busy = new Set<string>();

/** Reads Calendly and the calendars: a new call with a company we wrote to is a call booked; a moved or cancelled one is followed. */
export async function checkCalendars(tenantId = currentTenantId(), now = Date.now()): Promise<number> {
  const s = settings(tenantId);
  const urls = calendarList(s.calendars);
  const run = runState(tenantId);
  if (!urls.length && !s.calendlyToken) { if (run.calendar) { delete run.calendar; saveRun(tenantId); } return 0; }
  if (busy.has(tenantId)) return 0;
  busy.add(tenantId);
  let found = 0;
  try {
    const problems: string[] = [];
    const events: CalEvent[] = [];
    let scope = '';
    if (s.calendlyToken) {
      const r = await readCalendly(s.calendlyToken, s.bookingLink, now).catch((e) => ({ events: [] as CalEvent[], problem: `Calendly could not be read (${safeReason((e as Error).message)})`, scope: '' }));
      events.push(...r.events);
      if (r.problem) problems.push(r.problem);
      scope = r.scope;
    }
    for (const [i, url] of urls.entries()) {
      const name = urls.length > 1 ? `Calendar ${i + 1}` : 'The calendar';
      if (!mayRead(url)) { problems.push(`${name}'s address is not a public web address`); continue; }
      try {
        const r = await calendarWeb.get(url);
        if (!r.ok) { problems.push(`${name} could not be read (it said ${r.status}): copy its secret iCal address again`); continue; }
        if (!/BEGIN:VCALENDAR/.test(r.text)) { problems.push(`${name}'s address is not a calendar: use its secret address in iCal format`); continue; }
        events.push(...readCalendar(r.text));
      } catch (e) {
        problems.push(`${name} could not be read (${safeReason((e as Error).message)})`);
      }
    }
    // Our own people are never the company's.
    const { domains: ours, emails: oursEmails } = oursIn(events, s.smtpUser);
    const list = companies(tenantId);
    // Each call's company: the one our booking link named, or a guest from a company we wrote to. Nothing else is kept.
    const byCompany = new Map<string, { c: Company; evs: (CalEvent & { who: string[] })[] }>();
    for (const e of events.filter((x) => x.start > now - 86_400_000 && x.start < now + 92 * 86_400_000)) {
      const named = e.companyId ? list.find((x) => x.id === e.companyId && x.consent !== 'no' && x.stage !== 'rejected') : undefined;
      const c = named || companyOf(e, list, ours, oursEmails);
      if (!c) continue;
      const g = byCompany.get(c.id) || { c, evs: [] };
      g.evs.push({ ...e, who: comingFrom(e, c, ours, oursEmails) });
      byCompany.set(c.id, g);
    }
    const where = (e: CalEvent) => e.from || 'the calendar';
    for (const { c, evs } of byCompany.values()) {
      const live = evs.filter((e) => !e.cancelled && e.start >= now - 3_600_000).sort((a, b) => a.start - b.start);
      const b = c.booked && !c.booked.cancelledAt ? c.booked : null;
      const mine = b?.uid ? evs.find((e) => e.uid === b.uid) : undefined;
      const moved = (to: CalEvent & { who: string[] }) => {
        Object.assign(b!, { movedFrom: b!.when, when: to.start, uid: to.uid, askedAt: undefined, ...(to.who.length ? { who: to.who } : {}) });
        c.callAt = callAtOf(to.start);
        saveCompany(c, tenantId);
        log('system', 'info', `B2B: the call with ${c.name} moved in ${where(to)}.`);
      };
      if (b && mine) {
        // The same call, moved; or cancelled, unless it was moved to another time (Calendly cancels the old one and books a new one).
        if (!mine.cancelled) { if (Math.abs(mine.start - b.when) >= 60_000) moved(mine); continue; }
        const next = live.find((e) => e.uid !== b.uid);
        if (next) { moved(next); continue; }
        b.cancelledAt = now;
        if (c.stage === 'call_booked') c.stage = 'qualified';
        saveCompany(c, tenantId);
        log('system', 'info', `B2B: the call with ${c.name} was cancelled in ${where(mine)}.`);
        continue;
      }
      const e = live[0];
      if (!e) continue;
      // Said on the page first: the calendar gives it its time, and it is not cheered again.
      if (b && !b.uid && (!b.when || b.when > now - 3_600_000)) {
        Object.assign(b, { uid: e.uid, when: e.start, ...(e.who.length ? { who: e.who } : {}) });
        c.callAt = callAtOf(e.start);
        saveCompany(c, tenantId);
        continue;
      }
      // A new one: not while another call with them is still to come (or the same call, without a calendar's name for it).
      if (b && (b.when > now || Math.abs(b.when - e.start) < 60_000)) continue;
      markBooked(c, { when: e.start, who: e.who, by: where(e), uid: e.uid }, tenantId, now);
      found++;
    }
    run.calendar = { checkedAt: now, problem: problems.join('. '), events: events.length, ...(scope ? { scope } : {}) };
    saveRun(tenantId);
    return found;
  } finally {
    busy.delete(tenantId);
  }
}
