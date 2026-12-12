import { currentTenantId } from '@/lib/auth/tenantContext';
import { safeReason } from '@/lib/engine/problems';
import { aiReady, ask } from './ask';
import { secondDue, secondEmails, workingDaysSince } from './calls';
import { draftProblems, isBackup, mayNotWrite, retryDue, writeFirst } from './outreach';
import { readSite } from './pages';
import { addressesOn, atDomain } from './research';
import { blockedReason, companies, isWorkday, log, room, saveCompany, settings } from './store';
import { generalAddress, secondOn, type Company, type Contact } from './types';

/* The second person at a company.
 *
 * POPIA lets us ask each person once. When the first person says nothing for
 * a few working days (Settings: 3), one other person at the same company is
 * asked once: an address written on its own pages (kept from the research, or
 * read again from its website, which costs nothing). Two people a company at
 * most, each asked once. Their email is written like any first email and
 * asked about in Discord the same way; a few working days after it goes, a
 * person calls. Nobody else there, or the team says no: the call list, as
 * before. An answer or a "no" from either person, or the stop link, ends it
 * for the whole company. */

/** Not OK'd in Discord or on the page in this many working days: given up, so the company is called instead. */
const OK_WITHIN = 3;

/** Anyone written to at any company (or about to be), and the first person here: never the second person. */
function taken(tenantId: string): Set<string> {
  const all = companies(tenantId).filter((x) => x.contactedAt);
  return new Set(all.flatMap((x) => [x.contact.email, x.second?.first.email || '', ...x.thread.map((m) => m.to || '')]).filter(Boolean).map((e) => e.toLowerCase()));
}

const person = (x: { email: string; source: string }): Contact => ({ name: '', role: '', email: x.email, phone: '', source: x.source });

/** One other person to ask once: from the research, else its own pages read again (free), else the AI opens its
 *  contact page (a fraction of a cent) when its site cannot be read from here. Null when there is nobody else. */
export async function findSecond(c: Company, tenantId = currentTenantId(), now = Date.now()): Promise<Contact | null> {
  const no = taken(tenantId);
  no.add(c.contact.email.toLowerCase());
  const fresh = (list: Contact[]) => list.find((x) => x.email && !no.has(x.email.toLowerCase()) && atDomain(x.email, c.domain)) || null;
  const kept = fresh(c.others || []);
  if (kept) return kept;
  if (!c.website) return null;
  // Never sales@ or support@ (rank 4): nobody there decides on training or passes it on.
  const site = await readSite(c.website, 6).catch(() => new Map<string, string>());
  const read = fresh(addressesOn({ pages: site }, c.domain, '', '').filter((x) => x.rank < 4).map(person));
  if (read || site.size) return read;
  if (!aiReady() || room(tenantId, now).month < 0.05) return null;
  const a = await ask({
    system: 'You read a company\'s own website for the email addresses written on it.',
    prompt: `Open ${c.website} and then its contact page (two pages at most). List every email address written on them.\nJSON only: {"emails": []}`,
    kind: 'read', fetches: 2, pageTokens: 3000, maxTokens: 600,
  });
  return fresh(addressesOn(a, c.domain, '', '').filter((x) => x.rank < 4).map(person));
}

/** Not writing to the second person after all: the first stays the one we asked, and a person calls. */
export function skipSecond(c: Company, why: string, tenantId = currentTenantId()): Company {
  if (!c.second || !secondOn(c)) return c;
  const unsent = secondEmails(c).filter((m) => m.status !== 'sent');
  if (secondEmails(c).some((m) => m.status === 'sent')) return c;
  c.thread = c.thread.filter((m) => !unsent.includes(m));
  c.second.skipped = why.slice(0, 160);
  c.contact = { ...c.second.first };
  log('system', 'info', `B2B: no email to a second person at ${c.name} (${why}). It goes to the call list.`);
  return saveCompany(c, tenantId);
}

/** Writes the second person's one email (again, when it was Thuso's plain backup). It waits for a person like any first email. */
export async function draftSecond(c: Company, again = false, tenantId = currentTenantId()): Promise<Company> {
  if (!secondOn(c) || mayNotWrite(c, 'first', tenantId)) return c;
  const before = secondEmails(c).find((x) => x.status === 'draft' || x.status === 'ready');
  if (before && !again) return c;
  const was = before ? `${before.subject}\n${before.text}` : '';
  const m = await writeFirst(c);
  // It may have been answered, stopped or skipped while the email was being written; or a person changed the one there.
  if (!secondOn(c) || mayNotWrite(c, 'first', tenantId)) return c;
  if (before && (before.backup === '' || `${before.subject}\n${before.text}` !== was || !c.thread.includes(before))) return c;
  m.second = true;
  if (m.backup) m.tries = (before?.tries || 1) + (before && isBackup(before) ? 1 : 0);
  if (!settings(tenantId).checkFirst && !draftProblems(m.subject, m.text, 'first').length && !m.backup) m.status = 'ready';
  const old = secondEmails(c).filter((x) => x.status === 'draft' || x.status === 'ready');
  c.thread = [...c.thread.filter((x) => !old.includes(x)), m];
  return saveCompany(c, tenantId);
}

const busy = new Set<string>();

/** One step, called by the pump: give up on emails not OK'd in time, write one that is due, or look for the next second person. */
export async function secondStep(tenantId = currentTenantId(), now = Date.now()): Promise<string> {
  const s = settings(tenantId);
  // Not on a public holiday or in a break: nobody is there to read it.
  if (!s.secondAfterDays || busy.has(tenantId) || !isWorkday(now, tenantId)) return '';
  busy.add(tenantId);
  try {
    const all = companies(tenantId);
    for (const c of all) {
      if (secondOn(c) && c.second && !secondEmails(c).some((m) => m.status === 'sent') && workingDaysSince(c.second.at, now) >= OK_WITHIN) skipSecond(c, `its email was not OK'd within ${OK_WITHIN} working days`, tenantId);
    }
    // Their email: written now (the AI writes it), or again when it is Thuso's plain backup.
    const may = all.filter((c) => secondOn(c) && !mayNotWrite(c, 'first', tenantId));
    const write = may.find((c) => !secondEmails(c).some((m) => m.status !== 'failed'));
    const again = write ? undefined : may.find((c) => secondEmails(c).some((m) => retryDue(m, now)));
    if (write || again) {
      const c = (write || again)!;
      await draftSecond(c, Boolean(again), tenantId);
      return `wrote to the second person at ${c.name}`;
    }
    // The longest waiting first. One that may no longer be written to (put on the never-contact list since) is called instead.
    const due = all.filter((c) => secondDue(c, s, now)).sort((a, b) => (a.contactedAt || 0) - (b.contactedAt || 0))[0];
    if (!due) return '';
    const stop = blockedReason(due, tenantId, due.id);
    if (stop && !stop.startsWith('already here')) {
      due.second = { first: { ...due.contact }, firstAt: due.contactedAt!, at: now, none: stop };
      saveCompany(due, tenantId);
      return `nobody else at ${due.name}: ${stop}`;
    }
    const first = { ...due.contact };
    let who: Contact | null = null;
    let failed = '';
    try { who = await findSecond(due, tenantId, now); } catch (e) { failed = safeReason((e as Error).message); log('system', 'error', `B2B: Thuso could not look for a second person at ${due.name}: ${failed}`); }
    if (!secondDue(due, s, now)) return '';
    if (!who) {
      // Nobody else, or the look failed: the call is never held up for it.
      due.second = { first, firstAt: due.contactedAt!, at: now, none: failed ? `its pages could not be read (${failed})`.slice(0, 160) : 'no other address on its own pages' };
      saveCompany(due, tenantId);
      log('system', 'info', `B2B: no answer from ${due.name}, and its pages give no one else to ask. It goes to the call list.`);
      return `nobody else at ${due.name}`;
    }
    due.second = { first, firstAt: due.contactedAt!, at: now };
    // The company's number stays: it is the one the team calls.
    due.contact = { ...who, phone: first.phone || who.phone };
    saveCompany(due, tenantId);
    const was = first.name || (generalAddress(first.email) ? 'the general inbox' : first.email);
    log('system', 'info', `B2B: no answer from ${was} at ${due.name}. Thuso writes once to ${who.name || who.email}, someone else there.`);
    return `found ${who.email} at ${due.name}`;
  } finally {
    busy.delete(tenantId);
  }
}
