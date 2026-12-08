import { getAcademyContext, listTenantIds } from '@/lib/auth/accounts';
import { withTenant } from '@/lib/auth/tenantContext';
import { bootReady } from '@/lib/engine/automation';
import { conversation, unknowns, whenWords } from '@/lib/outbound/booked';
import { readView, viewUrl } from '@/lib/outbound/outreach';
import { getCompany, sastDay, settings } from '@/lib/outbound/store';
import { CALL_RESULTS, peopleOf, type Company } from '@/lib/outbound/types';
import { a, day, esc, footer, host, htmlPage as html, researchSections } from '@/lib/outbound/view-html';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/* Everything for a call a company booked with us, for the people on it: when,
 * who is coming, how it started, what they told us, Thuso's notes for the call
 * and the research. It opens without signing in, from a signed link (the same
 * one as the research). Reading it changes nothing. Not for search engines. */

const list = (items: string[], tag: 'ul' | 'ol' = 'ul') => (items.length ? `<${tag}>${items.map((x) => `<li>${esc(x)}</li>`).join('')}</${tag}>` : '');
const names = (v: string) => v.split(/[,;\n]+/).map((x) => x.trim().replace(/^@/, '')).filter((x) => x && !/^\d{17,20}$/.test(x)).join(', ');

function status(c: Company): string {
  const b = c.booked;
  if (c.result) return `${CALL_RESULTS.find((r) => r.id === c.result!.what)?.label || 'Done'}: said by ${c.result.by} on ${day(c.result.at)}.`;
  if (!b) return 'No call is booked with them yet.';
  if (b.cancelledAt) return `The call was cancelled (seen on ${day(b.cancelledAt)}).`;
  return `Booked ${b.by === 'the calendar' ? 'in the calendar' : `by ${b.by}`} on ${day(b.at)}.${b.movedFrom ? ` Moved from ${whenWords(b.movedFrom)}.` : ''}`;
}

/** How we got here, oldest first. */
function story(c: Company): string[] {
  const theirs = c.thread.filter((m) => m.who === 'them');
  return [
    `Found by Thuso on ${day(c.foundAt)}${c.score ? `, ${c.score}/10` : ''}.`,
    c.decidedAt && c.decidedBy ? `OK'd by ${c.decidedBy} on ${day(c.decidedAt)}.` : '',
    c.contactedAt ? `Our first email went on ${day(c.contactedAt)}.` : '',
    ...theirs.map((m) => `They wrote back on ${day(m.at)}.`),
    c.qualifiedAt ? `Ready for a call on ${day(c.qualifiedAt)}.` : '',
    c.booked ? `The call was booked on ${day(c.booked.at)}${c.booked.when ? ` for ${whenWords(c.booked.when)}` : ''}.` : '',
    c.result ? `${CALL_RESULTS.find((r) => r.id === c.result!.what)?.label} (${c.result.by}, ${day(c.result.at)}).` : '',
  ].filter(Boolean);
}

function view(c: Company): string {
  const s = settings();
  const b = c.booked;
  const r = c.brief;
  const meta = [c.sector, [c.city, c.province].filter(Boolean).join(', '), peopleOf(c.size)].filter(Boolean).join(' · ');
  const team = names(s.briefWho) || s.callsWith;
  const gifts = s.magnets.filter((m) => m.on && m.link);
  const never = s.never.split(/\n+/).map((x) => x.trim()).filter(Boolean);
  const said = ([['They need', c.said.need], ['How many people', c.said.people], ['By when', c.said.timing], ['Budget', c.said.budget], ['Who decides', c.said.decider]] as const).filter(([, v]) => v);
  const notYet = !r ? ((b?.briefTries || 0) < 3 ? '<section><p class="status">Thuso is still writing its notes for this call. Open this page again in a few minutes.</p></section>' : '<section><p class="warn">Thuso could not write its notes for this call. The conversation and the research are below.</p></section>') : '';
  return `<header><div class="w"><h1>Call with ${esc(c.name)}</h1><div class="meta"><span class="score">${c.score}/10</span>${esc(meta)}</div>${b?.when ? `<div class="meta">${esc(whenWords(b.when))} (South African time)</div>` : ''}${c.website ? `<div class="meta">${a(c.website, host(c.website))}</div>` : ''}</div></header>
<main class="w">
<section><p class="status">${esc(status(c))}</p><dl>
<dt>When</dt><dd>${b?.when ? esc(whenWords(b.when)) : 'Not in the calendar yet'}</dd>
<dt>Who is coming</dt><dd>${esc(b?.who.join(', ') || [c.contact.name, c.contact.role].filter(Boolean).join(', ') || c.contact.email || 'See the calendar')}</dd>
${team ? `<dt>From our side</dt><dd>${esc(team)}</dd>` : ''}
<dt>We wrote to</dt><dd>${esc([c.contact.name, c.contact.role, c.contact.email].filter(Boolean).join(', ') || 'the company')}${c.contact.phone ? ` · ${esc(c.contact.phone)}` : ''}</dd>
</dl>${c.what ? `<p>${esc(c.what)}</p>` : ''}</section>
${notYet}
${r?.goal || r?.opener ? `<section class="key">${r.goal ? `<h2>The call in one line</h2><p class="big">${esc(r.goal)}</p>` : ''}${r.opener ? `<h2 style="margin-top:16px">Open with</h2><p>${esc(r.opener)}</p>` : ''}</section>` : ''}
${r?.agenda.length ? `<section><h2>25 minutes</h2>${list(r.agenda, 'ol')}</section>` : ''}
${r?.learn.length || unknowns(c).length ? `<section><h2>Find out</h2>${list(r?.learn || [])}${unknowns(c).length ? `<p class="src">Still not known: ${esc(unknowns(c).join(', '))}.</p>` : ''}</section>` : ''}
${r?.offer || gifts.length ? `<section><h2>What to offer</h2>${r?.offer ? `<p>${esc(r.offer)}</p>` : ''}${gifts.length ? `<p class="src">Free things to send after the call: ${gifts.map((g) => a(g.link, g.name)).join(' · ')}</p>` : ''}</section>` : ''}
${r?.worries.length ? `<section><h2>If they say</h2><ul>${r.worries.map((w) => `<li class="pair"><b>${esc(w.they)}</b><br/>${esc(w.we)}</li>`).join('')}</ul></section>` : ''}
${r?.avoid.length || never.length ? `<section><h2>Do not say</h2>${list(r?.avoid || [])}${never.length ? `<p class="src">Never, in any call or email: ${esc(never.join('; '))}.</p>` : ''}</section>` : ''}
${r?.next ? `<section class="key"><h2>Before the call ends, agree</h2><p class="big">${esc(r.next)}</p></section>` : ''}
${said.length || c.summary ? `<section><h2>What they told us</h2>${said.length ? `<dl>${said.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(String(v))}</dd>`).join('')}</dl>` : ''}${c.summary ? `<p>${esc(c.summary)}</p>` : ''}</section>` : ''}
<section><h2>How we got here</h2>${list(story(c), 'ol')}</section>
${conversation(c).length ? `<section><h2>The conversation</h2>${conversation(c).map((m) => `<div class="msg${m.who === 'them' ? ' them' : ''}"><b>${m.who === 'them' ? 'They wrote' : 'We wrote'}, ${esc(day(m.at))}${m.subject ? `: ${esc(m.subject)}` : ''}</b>${esc(m.text.slice(0, 3000))}</div>`).join('')}</section>` : ''}
${researchSections(c)}
<section><p class="src">${a(viewUrl(c), 'The research page')} · Thuso writes these notes only from the research and the conversation. Check anything that matters before you say it.</p></section>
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
    return html(`Call with ${c.name}`, `${view(c)}${footer(academy, sastDay())}`);
  });
}
