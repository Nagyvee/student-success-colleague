import { httpLink } from './store';
import type { Company } from './types';

/* The pages the team opens from Discord without signing in (a company's
 * research, a call's brief): the same look, Melsoft's colours, never indexed. */

export const esc = (t: string) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const a = (url: string, words: string) => { const u = httpLink(url); return u ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer nofollow">${esc(words)}</a>` : esc(words); };
export const host = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return 'the page'; } };
export const day = (t: number) => new Date(t).toLocaleDateString('en-ZA', { day: 'numeric', month: 'long', timeZone: 'Africa/Johannesburg' });

const CSS = `*{box-sizing:border-box}body{margin:0;font-family:Inter,system-ui,-apple-system,"Segoe UI",Arial,sans-serif;background:#0a1733;color:#e8edfb;line-height:1.6}
header{background:linear-gradient(135deg,#0a1733,#5e0743);padding:34px 18px 30px}.w{max-width:760px;margin:0 auto}
h1{font-size:30px;line-height:1.2;margin:0 0 6px;color:#fff}h2{font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#ff9a4d;margin:0 0 10px}
.meta{color:#c9d3f0;font-size:15px}.score{display:inline-block;background:#ff7300;color:#0a1733;font-weight:800;border-radius:10px;padding:2px 10px;margin-right:8px}
main{padding:8px 18px 40px}section{background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.1);border-radius:16px;padding:18px 20px;margin:16px 0}
ul,ol{margin:0;padding-left:20px}li{margin:0 0 8px}a{color:#ffb37a}.src{font-size:13px;color:#9fb0d8}.sign{color:#fff;font-weight:600}
.warn{color:#ffcf99}.status{font-weight:600;color:#fff}.mail{background:#fff;color:#1b253b;border-radius:12px;padding:16px 18px;white-space:pre-wrap;font-size:15px}
.subj{font-weight:700;margin:0 0 10px;color:#fff}footer{color:#8d9cc4;font-size:13px;text-align:center;padding:0 18px 30px}
.big{font-size:18px;color:#fff;font-weight:600;margin:0}.key{border-color:rgba(255,115,0,.55);background:rgba(255,115,0,.08)}
dl{margin:0;display:grid;grid-template-columns:max-content 1fr;gap:6px 16px}dt{color:#9fb0d8}dd{margin:0}
.msg{border-left:3px solid rgba(255,255,255,.2);padding:2px 0 2px 14px;margin:0 0 16px;white-space:pre-wrap}.msg.them{border-left-color:#ff7300}.msg b{display:block;color:#fff;font-size:13px;margin-bottom:4px}
.pair b{color:#fff}`;

export function htmlPage(title: string, body: string, status = 200) {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>${CSS}</style></head><body>${body}</body></html>`, {
    status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' },
  });
}

/** What Thuso read about them: the signs, why they would train with us, the certificate, what is worth knowing. */
export function researchSections(c: Company): string {
  const signs = c.facts.filter((f) => f.sign);
  const rest = c.facts.filter((f) => !f.sign);
  const fact = (f: Company['facts'][number], strong: boolean) => `<li><span class="${strong ? 'sign' : ''}">${esc(f.text)}</span> <span class="src">${a(f.url, host(f.url))}</span></li>`;
  return `${signs.length ? `<section><h2>Why now</h2><ul>${signs.map((f) => fact(f, true)).join('')}</ul></section>` : ''}
${c.fit.length || c.service ? `<section><h2>Why they would train with us</h2><ul>${c.fit.map((x) => `<li>${esc(x)}</li>`).join('')}${c.service ? `<li>What we would offer first: ${esc(c.service)}</li>` : ''}</ul></section>` : ''}
${c.bbbee?.expires ? `<section><h2>B-BBEE</h2><p>${c.bbbee.level ? `${esc(c.bbbee.level)}. ` : ''}The certificate runs out on ${esc(c.bbbee.expires)}. ${c.bbbee.url ? a(c.bbbee.url, 'The certificate') : ''}</p></section>` : ''}
${c.concerns ? `<section><h2>Worth knowing</h2><p class="warn">${esc(c.concerns)}</p></section>` : ''}
${rest.length ? `<section><h2>Also read</h2><ul>${rest.map((f) => fact(f, false)).join('')}</ul></section>` : ''}
${c.like.length ? `<section><h2>Like our companies</h2><p>${esc(c.like.join(', '))}</p></section>` : ''}`;
}

export const footer = (academy: string, today: string) => `<footer>Prepared by Thuso for the ${esc(academy)} team on ${esc(today)}. Please do not pass this link on.</footer>`;
