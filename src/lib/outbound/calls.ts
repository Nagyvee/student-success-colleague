import { currentTenantId } from '@/lib/auth/tenantContext';
import { getAcademyContext } from '@/lib/auth/accounts';
import { callCards, postCards } from './discord';
import { handleReply, stopFor } from './outreach';
import { companies, isWorkday, log, runState, sastDay, sastHour, saveCompany, saveRun, settings } from './store';
import { peopleOf, secondOn, type CallOutcome, type Company, type OutboundSettings } from './types';

/* No answer to the one email: a person calls.
 *
 * We may write to a person once before they answer, so a silence is not
 * followed by another email to them. After a few working days (Settings: 3)
 * one other person at the company is asked once (second.ts), when its own
 * pages give another address; a few working days after that, or at once when
 * there is nobody else, the company is on the B2B page's "Call them" list,
 * and in the B2B channel each weekday morning: its number (from its own pages, so nobody looks it up),
 * who we wrote to and when, the sign that made us write, and what to say. The
 * person who calls says what came of it: interested (Thuso emails what was
 * offered, and the conversation carries on), call again in a month, no answer
 * (again in two working days, three times at most), not interested (never
 * again), or a wrong number. */

const DAY = 86_400_000;

/** Working days (Monday to Friday, South Africa, less public holidays and a break in Settings) after `from`'s day, up to and including `now`'s. */
export function workingDaysSince(from: number, now = Date.now()): number {
  let n = 0;
  for (let t = from + DAY; sastDay(t) <= sastDay(now); t += DAY) if (isWorkday(t)) n++;
  return n;
}

/** The moment `days` working days from now have passed (the start of that working day, 07:00). */
export function afterWorkingDays(days: number, now = Date.now()): number {
  let t = now;
  for (let left = days; left > 0;) { t += DAY; if (isWorkday(t)) left--; }
  return Date.parse(`${sastDay(t)}T05:00:00Z`);
}

type Timing = Pick<OutboundSettings, 'callAfterDays'> & Partial<Pick<OutboundSettings, 'secondAfterDays'>>;

/** Is one other person at the company to be looked for now? Asked once, no answer, nobody called yet, the days have passed. */
export function secondDue(c: Company, s: Partial<Pick<OutboundSettings, 'secondAfterDays'>>, now = Date.now()): boolean {
  if (!s.secondAfterDays || c.second || c.stage !== 'contacted' || c.consent !== 'asked' || !c.contactedAt) return false;
  if (c.thread.some((m) => m.who === 'them') || c.call?.last) return false;
  return workingDaysSince(c.contactedAt, now) >= s.secondAfterDays;
}

/** The email to the second person, written (and perhaps sent) since they were found. */
export const secondEmails = (c: Company) => (c.second ? c.thread.filter((m) => m.who === 'us' && m.kind === 'first' && m.second) : []);

/** A second person may still be asked, or their email has not gone yet: the call waits. */
export function waitsForSecond(c: Company, s: Partial<Pick<OutboundSettings, 'secondAfterDays'>>): boolean {
  if (secondOn(c)) return !secondEmails(c).some((m) => m.status === 'sent');
  return Boolean(s.secondAfterDays) && !c.second && !c.call?.last;
}

/** Is it someone to call now? Asked once (and a second person too, when there was one), no answer, a number to call,
 *  and the days have passed since the last of those emails. */
export function callDue(c: Company, s: Timing, now = Date.now()): boolean {
  if (!s.callAfterDays || c.stage !== 'contacted' || c.consent !== 'asked' || !c.contactedAt) return false;
  if (!c.contact.phone || c.thread.some((m) => m.who === 'them') || c.call?.done) return false;
  if (waitsForSecond(c, s)) return false;
  if (c.call?.due) return c.call.due <= now;
  return workingDaysSince(c.contactedAt, now) >= s.callAfterDays;
}

/** Who was emailed and when: "Monday 7 December to info@acme.co.za, then Thursday 10 December to hr@acme.co.za". */
export function emailedWhom(c: Company, now = Date.now()): string {
  const to = c.contact.email || 'them';
  if (!c.second || !secondEmails(c).some((m) => m.status === 'sent')) return `${day(c.second?.firstAt || c.contactedAt || now)} to ${c.second ? c.second.first.email || to : to}`;
  return `${day(c.second.firstAt)} to ${c.second.first.email}, then ${day(c.contactedAt || now)} to ${to}`;
}

/** Everyone to call now, the longest waiting first. */
export function dueCalls(tenantId = currentTenantId(), now = Date.now()): Company[] {
  const s = settings(tenantId);
  return companies(tenantId).filter((c) => callDue(c, s, now)).sort((a, b) => (a.call?.due || a.contactedAt || 0) - (b.call?.due || b.contactedAt || 0));
}

/** "Wednesday 25 November", as it is said. */
const day = (t: number) => new Intl.DateTimeFormat('en-ZA', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Africa/Johannesburg' }).formatToParts(new Date(t)).filter((p) => p.type !== 'literal').map((p) => p.value).join(' ');

/** What the caller needs, in a few lines: who, what we wrote and when, why them, and how to start. */
export function callBrief(c: Company, tenantId = currentTenantId()): { opener: string; lines: string[] } {
  const s = settings(tenantId);
  const first = c.thread.find((m) => m.kind === 'first' && m.status === 'sent');
  const offer = s.magnets.find((m) => m.id === c.magnetId) || s.magnets.find((m) => m.on && m.when === 'open');
  // Ask for whoever we know by name: the second person, or the first.
  const named = c.contact.name ? c.contact : c.second?.first.name ? c.second.first : c.contact;
  const who = named.name ? `${named.name}${named.role ? ` (${named.role})` : ''}` : 'whoever looks after training or HR';
  const sign = c.facts.find((f) => f.sign) || c.facts[0];
  const academy = getAcademyContext(tenantId).academyName;
  const firstName = named.name.split(/\s+/)[0] || '';
  return {
    opener: `Hi${firstName ? ` ${firstName}` : ''}, it's [your name] from ${academy}. I emailed you on ${day((named === c.second?.first ? c.second.firstAt : c.contactedAt) || Date.now())}${offer ? ` about ${offer.name.replace(/^the /i, 'our ')}: may I send it to you?` : ': is now a good time for two minutes?'}`,
    lines: [
      `Ask for: ${who}`,
      `Emailed ${emailedWhom(c)}${first ? `: "${first.subject}"` : ''}`,
      ...(sign ? [`Why them: ${sign.text}`] : []),
      [c.what, [c.city, peopleOf(c.size)].filter(Boolean).join(' · ')].filter(Boolean).join(' '),
      ...(c.call?.last ? [`Last call: ${c.call.last.outcome.replace('_', ' ')} (${c.call.last.by}, ${day(c.call.last.at)})${c.call.last.note ? `: ${c.call.last.note}` : ''}`] : []),
    ].filter(Boolean),
  };
}

/** What came of a call. Interested: Thuso emails what was offered, and the conversation carries on by email. */
export async function noteCall(c: Company, outcome: CallOutcome, by: string, note = '', tenantId = currentTenantId(), now = Date.now()): Promise<Company> {
  const call = { ...(c.call || { tries: 0 }) };
  const clean = note.replace(/\s+/g, ' ').trim().slice(0, 400);
  call.last = { at: now, by: by.slice(0, 80), outcome, note: clean };
  call.tries = (call.tries || 0) + 1;
  delete call.due;
  if (outcome === 'no_answer') {
    if (call.tries >= 3) call.done = 'no answer to three calls';
    else call.due = afterWorkingDays(2, now);
  } else if (outcome === 'later') {
    call.due = now + 30 * DAY;
    call.tries = Math.max(0, call.tries - 1);
  } else {
    call.done = outcome === 'interested' ? 'interested' : outcome === 'not_interested' ? 'not interested' : 'wrong number';
  }
  c.call = call;
  if (outcome === 'wrong_number') c.contact = { ...c.contact, phone: '' };
  saveCompany(c, tenantId);
  log('system', 'lms', `B2B: ${by} called ${c.name}: ${outcome.replace('_', ' ')}${clean ? ` (${clean})` : ''}.`);
  if (outcome === 'not_interested') stopFor(c, `said no on a call with ${by}`);
  // Yes on the phone: the conversation carries on by email, from what they said.
  if (outcome === 'interested') await handleReply(c, { text: `[A phone call with ${by}] They are interested: please send what we offered.${clean ? ` ${clean}` : ''}`, subject: 'Our phone call', from: `phone call (${by})`, at: now }, tenantId);
  return c;
}

/** Each weekday morning, the companies to call in the B2B channel (once a day). */
export async function postCalls(tenantId = currentTenantId(), now = Date.now()): Promise<number> {
  const s = settings(tenantId);
  const run = runState(tenantId);
  if (!s.callAfterDays || !isWorkday(now, tenantId) || sastHour(now) < Math.max(8, s.hour) || run.callPostedDay === sastDay(now)) return 0;
  const due = dueCalls(tenantId, now);
  run.callPostedDay = sastDay(now);
  saveRun(tenantId);
  if (!due.length) return 0;
  const rows = due.slice(0, 40).map((c) => {
    const first = c.thread.find((m) => m.kind === 'first' && m.status === 'sent');
    const sign = c.facts.find((f) => f.sign) || c.facts[0];
    return {
      name: c.name, phone: c.contact.phone,
      who: c.contact.name ? [c.contact.name, c.contact.role].filter(Boolean).join(', ') : c.second?.first.name ? [c.second.first.name, c.second.first.role].filter(Boolean).join(', ') : 'whoever looks after training or HR',
      // Discord shows no addresses here: when, and to how many people.
      emailed: `emailed ${c.second && secondEmails(c).some((m) => m.status === 'sent') ? `${day(c.second.firstAt)}, and someone else there ${day(c.contactedAt || now)}` : day(c.contactedAt || now)}${first ? `: "${first.subject}"` : ''}`, why: sign?.text || '',
    };
  });
  await postCards(`📞 **${due.length} compan${due.length === 1 ? 'y' : 'ies'} to call today**: no answer to our email after ${s.callAfterDays} working days${s.secondAfterDays ? ' (nor from a second person there, where there was one)' : ''}.${s.callsWith ? ` For ${s.callsWith}.` : ''}${due.length > 40 ? ` The first 40 are here; the rest are on the page.` : ''}`, callCards(rows, tenantId), tenantId);
  return due.length;
}
