import { getAcademyContext, listTenantIds } from '@/lib/auth/accounts';
import { withTenant } from '@/lib/auth/tenantContext';
import { bootReady } from '@/lib/engine/automation';
import { compose, isBackup, readView } from '@/lib/outbound/outreach';
import { getCompany, httpLink, sastDay } from '@/lib/outbound/store';
import { peopleOf, type Company } from '@/lib/outbound/types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/* One company's research and its first email, for the team in Discord: it
 * opens without signing in, for a year, from a signed link. Reading it
 * changes nothing. Not for search engines. */

const esc = (t: string) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const a = (url: string, words: string) => { const u = httpLink(url); return u ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer nofollow">${esc(words)}</a>` : esc(words); };
const host = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return 'the page'; } };
const day = (t: number) => new Date(t).toLocaleDateString('en-ZA', { day: 'numeric', month: 'long', timeZone: 'Africa/Johannesburg' });

const CSS = `*{box-sizing:border-box}body{margin:0;font-family:Inter,system-ui,-apple-system,"Segoe UI",Arial,sans-serif;background:#0a1733;color:#e8edfb;line-height:1.6}
header{background:linear-gradient(135deg,#0a1733,#5e0743);padding:34px 18px 30px}.w{max-width:760px;margin:0 auto}
h1{font-size:30px;line-height:1.2;margin:0 0 6px;color:#fff}h2{font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#ff9a4d;margin:0 0 10px}
.meta{color:#c9d3f0;font-size:15px}.score{display:inline-block;background:#ff7300;color:#0a1733;font-weight:800;border-radius:10px;padding:2px 10px;margin-right:8px}
main{padding:8px 18px 40px}section{background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.1);border-radius:16px;padding:18px 20px;margin:16px 0}
ul{margin:0;padding-left:20px}li{margin:0 0 8px}a{color:#ffb37a}.src{font-size:13px;color:#9fb0d8}.sign{color:#fff;font-weight:600}
.warn{color:#ffcf99}.status{font-weight:600;color:#fff}.mail{background:#fff;color:#1b253b;border-radius:12px;padding:16px 18px;white-space:pre-wrap;font-size:15px}
.subj{font-weight:700;margin:0 0 10px;color:#fff}footer{color:#8d9cc4;font-size:13px;text-align:center;padding:0 18px 30px}`;

function html(title: string, body: string, status = 200) {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>${CSS}</style></head><body>${body}</body></html>`, {
    status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' },
  });
}

function status(c: Company): string {
  const first = c.thread.find((m) => m.kind === 'first' && m.who === 'us');
  if (c.stage === 'rejected') return `Not for us${c.decidedBy ? ` (${c.decidedBy})` : ''}.`;
  if (c.consent === 'no') return 'They asked us not to write.';
  if (first?.status === 'sent') return `The first email went on ${day(first.at)}.${c.thread.some((m) => m.who === 'them') ? ' They have answered: see Thuso.' : ''}`;
  if (first && first.status !== 'failed' && isBackup(first)) return "This email is Thuso's plain backup, not yet written for them: Thuso asks the AI again, and it comes back to Discord once it is.";
  if (first?.status === 'ready') return `OK'd${first.by ? ` by ${first.by}` : ''}: it goes on a weekday between 08:30 and 16:30.`;
  if (first?.status === 'draft') return 'Waiting for an OK: tick it in the B2B channel in Discord, or OK it in Thuso.';
  return 'Its first email is not written yet.';
}

function view(c: Company): string {
  const first = c.thread.find((m) => m.kind === 'first' && m.who === 'us' && m.status !== 'failed');
  const e = first ? compose(c, first) : null;
  // Their own stop link is in every email: here it is only named, so nobody stops them by trying it.
  const mail = e ? e.text.split(e.stop).join('[their link to stop our emails]') : '';
  const meta = [c.sector, [c.city, c.province].filter(Boolean).join(', '), peopleOf(c.size)].filter(Boolean).join(' · ');
  const signs = c.facts.filter((f) => f.sign);
  const rest = c.facts.filter((f) => !f.sign);
  const fact = (f: Company['facts'][number], strong: boolean) => `<li><span class="${strong ? 'sign' : ''}">${esc(f.text)}</span> <span class="src">${a(f.url, host(f.url))}</span></li>`;
  const who = [c.contact.name, c.contact.role].filter(Boolean).join(', ');
  return `<header><div class="w"><h1>${esc(c.name)}</h1><div class="meta"><span class="score">${c.score}/10</span>${esc(meta)}</div>${c.website ? `<div class="meta">${a(c.website, host(c.website))}</div>` : ''}</div></header>
<main class="w">
<section><p class="status">${esc(status(c))}</p>${c.what ? `<p>${esc(c.what)}</p>` : ''}${c.scoreWhy ? `<p class="src">Why ${c.score}/10: ${esc(c.scoreWhy)}</p>` : ''}</section>
${signs.length ? `<section><h2>Why now</h2><ul>${signs.map((f) => fact(f, true)).join('')}</ul></section>` : ''}
${c.fit.length || c.service ? `<section><h2>Why they would train with us</h2><ul>${c.fit.map((x) => `<li>${esc(x)}</li>`).join('')}${c.service ? `<li>What we would offer first: ${esc(c.service)}</li>` : ''}</ul></section>` : ''}
${c.bbbee?.expires ? `<section><h2>B-BBEE</h2><p>${c.bbbee.level ? `${esc(c.bbbee.level)}. ` : ''}The certificate runs out on ${esc(c.bbbee.expires)}. ${c.bbbee.url ? a(c.bbbee.url, 'The certificate') : ''}</p></section>` : ''}
${c.concerns ? `<section><h2>Worth knowing</h2><p class="warn">${esc(c.concerns)}</p></section>` : ''}
${rest.length ? `<section><h2>Also read</h2><ul>${rest.map((f) => fact(f, false)).join('')}</ul></section>` : ''}
${c.like.length ? `<section><h2>Like our companies</h2><p>${esc(c.like.join(', '))}</p></section>` : ''}
<section><h2>Who it goes to</h2><p>${esc(who || 'The company')}${c.contact.email ? ` · ${esc(c.contact.email)}` : ' · no address yet'}${c.contact.source && /^https?:/.test(c.contact.source) ? ` <span class="src">(found on ${a(c.contact.source, host(c.contact.source))})</span>` : ''}</p></section>
${e ? `<section><h2>The first email</h2><p class="subj">${esc(e.subject)}</p><div class="mail">${esc(mail)}</div></section>` : ''}
</main>`;
}

export async function GET(_req: Request, { params }: { params: Promise<{ token: string }> }) {
  const t = readView((await params).token);
  if (!t || !listTenantIds().includes(t.tenantId)) return html('Link not found', '<main class="w"><section><h2>This link does not work</h2><p>It may be older than 30 days. Open the company in Thuso instead.</p></section></main>', 404);
  await bootReady(t.tenantId);
  return withTenant(t.tenantId, () => {
    const c = getCompany(t.id);
    const academy = getAcademyContext().academyName;
    if (!c) return html('Not found', '<main class="w"><section><h2>This company is not in Thuso any more</h2></section></main>', 404);
    return html(`${c.name}: research`, `${view(c)}<footer>Prepared by Thuso for the ${esc(academy)} team on ${esc(sastDay())}. Please do not pass this link on.</footer>`);
  });
}
