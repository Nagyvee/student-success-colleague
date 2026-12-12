import { getAcademyContext, listTenantIds } from '@/lib/auth/accounts';
import { withTenant } from '@/lib/auth/tenantContext';
import { bootReady } from '@/lib/engine/automation';
import { callUrl } from '@/lib/outbound/booked';
import { compose, isBackup, readView } from '@/lib/outbound/outreach';
import { getCompany, sastDay } from '@/lib/outbound/store';
import { a, day, esc, footer, host, htmlPage as html, researchSections } from '@/lib/outbound/view-html';
import { secondEmails } from '@/lib/outbound/calls';
import { peopleOf, secondOn, type Company } from '@/lib/outbound/types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/* One company's research and its first email, for the team in Discord: it
 * opens without signing in, for a year, from a signed link. Reading it
 * changes nothing. Not for search engines. */

/** The email this page is about: the second person's, when one is being asked, else the first. */
const emailOf = (c: Company) => (secondOn(c) ? secondEmails(c).find((m) => m.status !== 'failed') : undefined) || c.thread.find((m) => m.kind === 'first' && m.who === 'us' && m.status !== 'failed');

function status(c: Company): string {
  const first = secondOn(c) ? secondEmails(c).find((m) => m.status !== 'failed') : c.thread.find((m) => m.kind === 'first' && m.who === 'us');
  if (secondOn(c) && c.second && c.consent !== 'no') {
    const lead = `No answer from ${c.second.first.name || c.second.first.email} since ${day(c.second.firstAt)}, so one other person there is asked, once.`;
    if (!first) return `${lead} Their email is being written.`;
    if (first.status === 'sent') return `${lead} It went on ${day(first.at)}.${c.thread.some((m) => m.who === 'them') ? ' They have answered: see Thuso.' : ''}`;
    if (isBackup(first)) return `${lead} This email is Thuso's plain backup, not yet written for them: Thuso asks the AI again.`;
    return `${lead} ${first.status === 'ready' ? `OK'd${first.by ? ` by ${first.by}` : ''}: it goes on a weekday between 08:30 and 16:30.` : 'Waiting for an OK: tick it in the B2B channel in Discord, or OK it in Thuso.'}`;
  }
  if (c.stage === 'rejected') return `Not for us${c.decidedBy ? ` (${c.decidedBy})` : ''}.`;
  if (c.consent === 'no') return 'They asked us not to write.';
  if (c.booked && !c.booked.cancelledAt) return 'A call is booked with them: see the call brief.';
  if (first?.status === 'sent') return `The first email went on ${day(first.at)}.${c.thread.some((m) => m.who === 'them') ? ' They have answered: see Thuso.' : ''}`;
  if (first && first.status !== 'failed' && isBackup(first)) return "This email is Thuso's plain backup, not yet written for them: Thuso asks the AI again, and it comes back to Discord once it is.";
  if (first?.status === 'ready') return `OK'd${first.by ? ` by ${first.by}` : ''}: it goes on a weekday between 08:30 and 16:30.`;
  if (first?.status === 'draft') return 'Waiting for an OK: tick it in the B2B channel in Discord, or OK it in Thuso.';
  return 'Its first email is not written yet.';
}

function view(c: Company): string {
  const first = emailOf(c);
  const e = first ? compose(c, first) : null;
  // Their own stop link is in every email: here it is only named, so nobody stops them by trying it.
  const mail = e ? e.text.split(e.stop).join('[their link to stop our emails]') : '';
  const meta = [c.sector, [c.city, c.province].filter(Boolean).join(', '), peopleOf(c.size)].filter(Boolean).join(' · ');
  const who = [c.contact.name, c.contact.role].filter(Boolean).join(', ');
  return `<header><div class="w"><h1>${esc(c.name)}</h1><div class="meta"><span class="score">${c.score}/10</span>${esc(meta)}</div>${c.website ? `<div class="meta">${a(c.website, host(c.website))}</div>` : ''}</div></header>
<main class="w">
<section><p class="status">${esc(status(c))}${c.booked && !c.booked.cancelledAt ? ` ${a(callUrl(c), 'The call brief')}` : ''}</p>${c.what ? `<p>${esc(c.what)}</p>` : ''}${c.scoreWhy ? `<p class="src">Why ${c.score}/10: ${esc(c.scoreWhy)}</p>` : ''}</section>
${researchSections(c)}
<section><h2>Who it goes to</h2><p>${esc(who || 'The company')}${c.contact.email ? ` · ${esc(c.contact.email)}` : ' · no address yet'}${c.contact.source && /^https?:/.test(c.contact.source) ? ` <span class="src">(found on ${a(c.contact.source, host(c.contact.source))})</span>` : ''}</p></section>
${e ? `<section><h2>${secondOn(c) ? 'The email to the second person' : 'The first email'}</h2><p class="subj">${esc(e.subject)}</p><div class="mail">${esc(mail)}</div></section>` : ''}
</main>`;
}

export async function GET(_req: Request, { params }: { params: Promise<{ token: string }> }) {
  const t = readView((await params).token);
  if (!t || !listTenantIds().includes(t.tenantId)) return html('Link not found', '<main class="w"><section><h2>This link does not work</h2><p>It may be more than a year old. Open the company in Thuso instead.</p></section></main>', 404);
  await bootReady(t.tenantId);
  return withTenant(t.tenantId, () => {
    const c = getCompany(t.id);
    const academy = getAcademyContext().academyName;
    if (!c) return html('Not found', '<main class="w"><section><h2>This company is not in Thuso any more</h2></section></main>', 404);
    return html(`${c.name}: research`, `${view(c)}${footer(academy, sastDay())}`);
  });
}
