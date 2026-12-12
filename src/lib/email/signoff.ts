/**
 * Who signs an email, said once.
 *
 * A sender called "Student Success Team" whose office is "Student Success" used to sign
 * "Student Success Team / Student Success · Melsoft Academy". When the name already says
 * the office, the sign-off is one line: "Student Success Team · Melsoft Academy".
 * A person keeps two lines: "Bongani / Student Success · Melsoft Academy".
 */

const clean = (s: string | undefined | null) => String(s || '').replace(/\s+/g, ' ').trim();
const says = (whole: string, part: string) => !part || whole.toLowerCase().includes(part.toLowerCase());
const escHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export interface SignOff {
  /** The name, in bold in HTML. */
  name: string;
  /** What follows the name: the office and academy, or only the academy. '' when the name says it all. */
  rest: string;
  /** True when the rest goes on the same line as the name (the name already says the office). */
  oneLine: boolean;
}

export function signOff(name: string, office: string, academy: string): SignOff {
  let n = clean(name);
  const o = clean(office);
  const a = clean(academy);
  if (!n) n = o || a;
  if (says(n, o) || says(o, n)) {
    const who = o.length > n.length ? o : n;
    return { name: who, rest: says(who, a) ? '' : a, oneLine: true };
  }
  return { name: n, rest: [o, says(n, a) || says(o, a) ? '' : a].filter(Boolean).join(' · '), oneLine: false };
}

/** "Warm regards," and the sign-off lines, for plain-text emails. */
export function signOffText(name: string, office: string, academy: string): string {
  const s = signOff(name, office, academy);
  if (!s.rest) return `Warm regards,\n${s.name}`;
  return `Warm regards,\n${s.name}${s.oneLine ? ` · ${s.rest}` : `\n${s.rest}`}`;
}

/** The name and what follows it, as HTML to sit under "Warm regards,". */
export function signOffHtml(name: string, office: string, academy: string): string {
  const s = signOff(name, office, academy);
  const bold = `<b style="color:#0a1733">${escHtml(s.name)}</b>`;
  if (!s.rest) return bold;
  return s.oneLine
    ? `${bold}<span style="color:#5b6478;font-size:13px"> &middot; ${escHtml(s.rest)}</span>`
    : `${bold}<br/><span style="color:#5b6478;font-size:13px">${escHtml(s.rest)}</span>`;
}

/** How the sender is named in a sentence: "the Student Success Team at Melsoft Academy", "Bongani from Student Success at Melsoft Academy". */
export function signerPhrase(name: string, office: string, academy: string): string {
  const s = signOff(name, office, academy);
  const who = /\bteam$/i.test(s.name) && !/^the\b/i.test(s.name) ? `the ${s.name}` : s.name;
  const a = clean(academy);
  if (s.oneLine) return a && !says(s.name, a) ? `${who} at ${a}` : who;
  const o = clean(office);
  return `${who}${o ? ` from ${o}` : ''}${a && !says(s.name, a) && !says(o, a) ? ` at ${a}` : ''}`;
}

/**
 * A written email may already carry the old two-line sign-off (the model copies what it was told).
 * Swap it for the one-line form so the office is never said twice.
 */
export function fixSignOff(text: string, name: string, office: string, academy: string): string {
  const n = clean(name);
  const o = clean(office);
  const a = clean(academy);
  const s = signOff(n, o, a);
  if (!s.oneLine || !n || !o) return text;
  const q = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const double = new RegExp(`${q(n)}[ \\t]*\\n[ \\t]*${q(o)}(?:[ \\t]*(?:·|&middot;|-|,|\\|)[ \\t]*${q(a)})?`, 'gi');
  return text.replace(double, s.rest ? `${s.name} · ${s.rest}` : s.name);
}
