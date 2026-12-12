import { currentTenantId } from '@/lib/auth/tenantContext';
import { getAcademyContext } from '@/lib/auth/accounts';
import { parseCsv } from '@/lib/lms/sheet';
import { ask, jsonOf, type Answer } from './ask';
import { around, readPage, readSite } from './pages';
import { CALL_RESULTS, generalAddress, REJECT_REASONS, type Candidate, type Company, type Contact, type Fact, type IdealCompany, type OutboundSettings } from './types';
import { avoidList, blankCompany, blockedReason, companies, domainOf, httpLink, ideals, nameKey, nid, runState, saveIdeals, saveRun, saveSettings, theirOwnSite, told } from './store';

/* Finding companies that look like our ideal ones.
 *
 *   readIdeals   the list people paste or upload (a company per line)
 *   learnIdeals  what those companies have in common, as words people can edit
 *   discover     a few web searches for new companies like them, small ones
 *                first, learning from what people said no to
 *   research     one company: its own site, read here, and one search when it
 *                looks good
 *
 * Nothing the AI says is taken on trust: a fact must come from a page that was
 * really opened, and an email address must be written on one of them. */

const str = (v: unknown, max = 200) => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\s+/g, ' ').trim().slice(0, max) : '');
const list = (v: unknown, n = 6, max = 200) => (Array.isArray(v) ? v.map((x) => str(x, max)).filter(Boolean).slice(0, n) : []);
const split = (v: string) => v.split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean);
/** A few words, never cut inside one. */
const brief = (v: unknown, max: number) => { const t = str(v, 2000); return t.length <= max ? t : t.slice(0, max + 1).replace(/\s+\S*$/, ''); };

/* ── Our ideal companies ──────────────────────────────────────────────────── */

const COLS: Record<string, RegExp> = {
  name: /^(company|company name|name|organisation|organization|business|client)$/i, domain: /^(website|web ?site|domain|url|web)$/i, sector: /^(sector|industry|type)$/i,
  size: /^(size|employees|staff|headcount|people)$/i, province: /^(province|region|location|city|area)$/i, note: /^(note|notes|comment|why)$/i, use: /^(use|contact|status)$/i,
};

/** A pasted or uploaded list (CSV, tabs, or one name per line). "ok to contact" in a use column lets Thuso contact them too. */
export function readIdeals(raw: string): IdealCompany[] {
  const body = raw.replace(/^﻿/, '').trim();
  if (!body) return [];
  const top = body.split(/\r?\n/).slice(0, 8).join('\n');
  const rows = top.includes('\t') ? body.split(/\r?\n/).map((l) => l.split('\t')) : top.includes(';') && !top.includes(',') ? body.split(/\r?\n/).map((l) => l.split(';')) : parseCsv(body);
  const head = rows[0].map((h) => Object.keys(COLS).find((k) => COLS[k].test(h.trim())) || '');
  const named = head.includes('name');
  const out: IdealCompany[] = [];
  const seen = new Set<string>();
  for (const r of named ? rows.slice(1) : rows) {
    const get = (k: string) => (named ? str(r[head.indexOf(k)], 200) : '');
    const name = named ? get('name') : str(r[0], 200);
    // Without headings: the first thing that looks like an address is the website.
    const domain = domainOf(named ? get('domain') : r.slice(1).find((x) => theirOwnSite(domainOf(x))) || '');
    const key = domain || nameKey(name);
    if (!name || !key || seen.has(key)) continue;
    seen.add(key);
    out.push({ id: nid('id'), name, domain, sector: get('sector') || (named ? '' : str(r.slice(1).find((x) => x && !domainOf(x)), 80)), size: get('size'), province: get('province'), note: get('note'), use: /ok|research|yes/i.test(get('use')) ? 'research' : 'pattern' });
    if (out.length >= 1000) break;
  }
  return out;
}

/** Adds a list to what is there (the same company is not added twice; a new row fills in what was missing). */
export function addIdeals(raw: string): { added: number; total: number } {
  const all = ideals().slice();
  let added = 0;
  for (const x of readIdeals(raw)) {
    const same = all.find((y) => (x.domain && y.domain === x.domain) || nameKey(y.name) === nameKey(x.name));
    if (!same) { all.push(x); added++; continue; }
    for (const k of ['domain', 'sector', 'size', 'province', 'note'] as const) if (!same[k] && x[k]) same[k] = x[k];
    if (x.use === 'research') same.use = 'research';
  }
  saveIdeals(all);
  return { added, total: all.length };
}

/** What the ideal companies have in common, in words (people can change them). */
export async function learnIdeals(): Promise<{ ok: boolean; detail: string }> {
  const all = ideals();
  if (all.length < 3) return { ok: false, detail: 'Add at least three ideal companies first.' };
  const s = told();
  // A list without details: a few are looked up.
  const bare = all.filter((x) => !x.sector).length > all.length / 2;
  const a = await ask({
    system: `You study the ideal clients of ${getAcademyContext().academyName}, a South African technology academy that sells training to companies. ${s.services ? `What it sells: ${s.services}` : ''}`,
    prompt: `These are companies it would love to have as clients:\n${all.slice(0, 300).map((x) => `- ${[x.name, x.domain, x.sector, x.size, x.province, x.note].filter(Boolean).join(' | ')}`).join('\n')}\n\n${bare ? 'Most have no details: look up to five of the ones you do not know. ' : ''}Say what they have in common, so someone could find more companies like them. Many may be large: also say what a smaller company of the same kind (${s.sizeMin} to ${s.sizeMax} people) looks like. End with one JSON object in a code block: {"profile": "120 words at most: the kinds of business, how they work, the roles they employ in numbers, why they would train people", "sectors": ["up to 8 sectors"], "searchIdeas": ["up to 12 short web searches that would find South African companies like these"]}`,
    kind: 'find', searches: bare ? 5 : 0, maxTokens: 5000, effort: 'medium',
  });
  const j = jsonOf<Record<string, unknown>>(a);
  const profile = str(j?.profile, 1500);
  if (!profile) return { ok: false, detail: 'The AI gave no usable answer. Try again.' };
  saveSettings({ profile, searchIdeas: list(j?.searchIdeas, 12, 160), ...(s.sectors.trim() ? {} : { sectors: list(j?.sectors, 8, 60).join(', ') }) });
  return { ok: true, detail: `Read ${Math.min(300, all.length)} companies. What they have in common is in Settings, where you can change it.` };
}

/* ── New companies ────────────────────────────────────────────────────────── */

const SIGNALS = [
  'advertising for juniors, interns, learners or graduates', 'running or announcing learnerships or skills programmes', 'growing: new branches, contracts, clients or funding',
  'hiring software, data, IT support or cybersecurity people', 'moving to new systems or going digital',
  'its B-BBEE certificate expires in the next six months or has just expired, or it publishes its skills development spend',
];

/** Its B-BBEE certificate, as the AI read it, checked here: a sign when it expires within six months or expired in the last two.
 *  The fact points at the certificate, which must be a page that was really opened. */
export function certFact(v: unknown, s: OutboundSettings, opened: (url: string) => boolean, now = Date.now()): { cert: { level: string; expires: string; url: string } | null; fact: Fact | null } {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const url = httpLink(o.url);
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(str(o.expires));
  if (!url || !m || !opened(url)) return { cert: null, fact: null };
  const when = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 21, 59);
  if (!Number.isFinite(when)) return { cert: null, fact: null };
  const level = str(o.level, 30).replace(/^level\s*/i, '');
  const cert = { level, expires: m[0], url };
  const days = (when - now) / 86_400_000;
  const sign = signsOf(s).find((x) => /b-?bb?ee/i.test(x)) || '';
  if (!sign || days > 183 || days < -60) return { cert, fact: null };
  const on = new Date(when).toLocaleDateString('en-ZA', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Johannesburg' });
  return { cert, fact: { text: `Its B-BBEE certificate${level ? ` (Level ${level})` : ''} ${days >= 0 ? `expires on ${on}` : `expired on ${on}`}, so its next verification, and the skills spend that counts towards it, is coming up`, url, sign } };
}

export const signsOf = (s: OutboundSettings) => (s.signals.trim() ? s.signals.split(/\n+/).map((x) => x.trim()).filter(Boolean) : SIGNALS);
/** The sign with this number (or said in its own words), or ''. */
export const signAt = (s: OutboundSettings, v: unknown): string => {
  const t = str(v).toLowerCase();
  const n = /^\D{0,6}(\d{1,2})\b/.exec(t);
  return (n ? signsOf(s)[Number(n[1]) - 1] : t.length > 8 ? signsOf(s).find((x) => x.toLowerCase().startsWith(t.slice(0, 40))) : '') || '';
};

/** Who we look for, the same words for both steps. */
function wanted(s: OutboundSettings): string {
  return [
    s.services && `What we sell: ${s.services}`,
    s.about && `About us: ${s.about}`,
    s.ideal && `Our ideal company: ${s.ideal}`,
    s.profile && `What our ideal companies have in common: ${s.profile}`,
    `Signs that they may need us now:\n${signsOf(s).map((x, i) => `${i + 1}. ${x}`).join('\n')}`,
    s.sectors && `Sectors: ${s.sectors}`,
    s.provinces && `Places: ${s.provinces}`,
    `Size: ${s.sizeMin} to ${s.sizeMax} employees (a smaller company decides faster; leave out large groups and their brands)`,
  ].filter(Boolean).join('\n');
}

/** What people said no and yes to lately, and what came of our emails and calls: fewer and more like those. */
export function lessons(all: Company[]): string {
  const no = new Map<string, string[]>();
  for (const c of all.filter((x) => x.stage === 'rejected' && x.rejectReason).sort((a, b) => (b.decidedAt || 0) - (a.decidedAt || 0)).slice(0, 40)) no.set(c.rejectReason!, [...(no.get(c.rejectReason!) || []), c.name]);
  const yes = all.filter((x) => x.decidedAt && x.stage !== 'rejected' && x.stage !== 'found').sort((a, b) => (b.decidedAt || 0) - (a.decidedAt || 0)).slice(0, 12).map((x) => `${x.name}${x.sector ? ` (${x.sector})` : ''}`);
  // What the companies themselves did: the strongest lesson there is.
  const latest = (xs: Company[], n: number) => [...xs].sort((a, b) => (b.lastAt || b.updatedAt || 0) - (a.lastAt || a.updatedAt || 0)).slice(0, n);
  const who = (x: Company) => { const sign = x.facts.find((f) => f.sign)?.sign; const about = [x.sector, sign && `sign: ${sign}`].filter(Boolean).join('; '); return `${x.name}${about ? ` (${about})` : ''}`; };
  const cut = (t: string) => t.replace(/\s+/g, ' ').trim().slice(0, 140);
  const lost = (x: Company) => x.stage === 'lost' && x.result && (x.result.what === 'not_now' || x.result.what === 'not_for_them');
  const outcome = [
    ['Became clients', latest(all.filter((x) => x.stage === 'won'), 10).map(who)],
    ['Booked a call with us', latest(all.filter((x) => x.booked && !x.booked.cancelledAt && x.stage !== 'won' && !lost(x)), 10).map(who)],
    ['Wrote back interested', latest(all.filter((x) => x.consent === 'yes' && !x.booked && (x.stage === 'talking' || x.stage === 'qualified')), 10).map(who)],
    ['Said no to our email', latest(all.filter((x) => x.stage === 'lost' && /^said no/i.test(x.lostReason || '')), 10).map((x) => `${who(x)}${x.summary ? `: ${cut(x.summary)}` : ''}`)],
    ['After a call, it went nowhere', latest(all.filter(lost), 10).map((x) => `${who(x)}: ${CALL_RESULTS.find((r) => r.id === x.result!.what)?.label}${x.result!.note ? `, ${cut(x.result!.note)}` : ''}`)],
  ].filter(([, names]) => names.length).map(([label, names]) => `${label}: ${(names as string[]).join('; ')}.`);
  return [
    ...[...no].map(([why, names]) => `Our team said no to ${names.slice(0, 6).join(', ')}: ${why}.`),
    yes.length ? `Our team said yes to ${yes.join(', ')}.` : '',
    ...(outcome.length ? ["What came of our emails and calls. Find more like the companies that wrote back, booked a call or became clients. One company's no is not a rule: steer away from a kind of company only when several said no for the same reason.", ...outcome] : []),
  ].filter(Boolean).join('\n');
}

/* Where each kind of sign is written down. A search for the sign alone finds the big names (all known, or too
 * big); these are the places where companies of 20 to 200 people show it. */
const WHERE: [RegExp, string][] = [
  [/b-?bb?ee/i, 'B-BBEE certificates that companies publish on their own websites (often a PDF, from a QSE or EME), issued about a year ago, so they run out soon'],
  [/junior|intern|graduate/i, 'job adverts that name the employer (its own careers page, or a job board where the company itself advertises, never a recruiter) for junior, intern or graduate posts'],
  [/learnership|skills programme/i, "a company's own news or careers page announcing a learnership or skills programme, local news, and industry bodies' news that names the employers"],
  [/system|digital/i, "software suppliers' and their South African partners' customer stories and case studies (Sage, SAP Business One, Microsoft Dynamics, Odoo, Acumatica, Syspro, Zoho) about a South African company that went live with a new system"],
  [/software|data|IT support|cyber/i, 'job adverts that name the employer for IT support, developer, data or cybersecurity posts, at companies that are not IT firms or recruiters'],
  [/grow|branch|contract|funding|expan/i, 'business news and press releases about a new branch, office, plant or warehouse, a large contract or new funding (Bizcommunity, ITWeb, TechCentral, Engineering News, Ventureburn, local business news)'],
];
/** Where this sign is written down, or ''. */
export const whereFor = (sign: string) => WHERE.find(([re]) => re.test(sign))?.[1] || '';

/** A different place, sector and sign to look at each time, so the searches do not find the same companies. */
function angleParts(s: OutboundSettings, n: number): { text: string; sign: string } {
  const sectors = split(s.sectors), places = split(s.provinces), signs = signsOf(s);
  // With search ideas every other look is one of them; the rest go round every sector, place and sign in turn
  // (counted by themselves, so no sector, place or sign is skipped).
  const ideas = s.searchIdeas.length > 0;
  const m = ideas ? Math.floor(n / 2) : n;
  const at = <T,>(xs: T[], i: number) => (xs.length ? xs[((i % xs.length) + xs.length) % xs.length] : undefined);
  // Each moves on every time, and shifts by one when the list before it comes round, so all of them meet.
  const sign = at(signs, m) || '';
  const sector = at(sectors, m + Math.floor(m / Math.max(1, signs.length)));
  const place = at(places, m + Math.floor(m / Math.max(1, sectors.length))) || 'South Africa';
  if (ideas && n % 2 === 1) return { text: `${at(s.searchIdeas, (n - 1) / 2)} (${place})`, sign: '' };
  return { text: [sector || 'companies like our ideal ones', `in ${place}`, sign].join(', '), sign };
}
export const angleOf = (s: OutboundSettings, n: number): string => angleParts(s, n).text;

/** Searches for new names in one step (the AI runs three at once; with fewer it gives up after one round). */
export const DISCOVER_SEARCHES = 5;

export const seenIn = (a: Pick<Answer, 'urls'>, url: string) => { const u = httpLink(url); return Boolean(u) && [...a.urls].some((x) => httpLink(x).replace(/[#?].*$/, '').replace(/\/$/, '') === u.replace(/[#?].*$/, '').replace(/\/$/, '')); };
const hostSeen = (a: Answer, domain: string) => [...a.urls].some((x) => domainOf(x) === domain || domainOf(x).endsWith(`.${domain}`));

/** The words that tell this company from another ("Lesco" in "Lesco Manufacturing (Pty) Ltd"). */
const tellWords = (name: string) => nameKey(name).split(' ').filter((x) => x.length > 2 && !/^(the|and|group|holdings?|company|services?|solutions?|south|africa|african|international|consulting|technologies|technology|systems)$/.test(x));
const isNamed = (text: string, name: string) => { const t = text.slice(0, 60_000).toLowerCase(); const w = tellWords(name); return (w.length ? w.slice(0, 2) : nameKey(name).split(' ')).every((x) => t.includes(x)); };

/** A name that says it sells training or people (an academy, a college, a recruiter): left out before anything is paid for. */
export const SELLER_NAME = /\b(academy|academies|training|trainers?|institute|college|colleges|university|school|schools|e-?learning|learning|tutors?|tutoring|recruit\w*|staffing|personnel|placements?|labour|headhunt\w*|skills)\b/i;

const FITS ='where a page shows one of the signs, in about the last year (a website, when given, is the company\'s own: never a directory, job board, news or social page). Being the right size or sector is not a sign, and nor is a page about a whole industry that only names it in passing. Best of all: AI, new systems, technical hiring, or a learnership in IT, data or digital work. A company that sells AI or software is only a fit when it is hiring or training its own people. Leave out recruiters and staffing firms, anyone who sells training, universities, government and South African offices of foreign groups';

/** Companies we do not know yet: a short search, and the lists it turned up, read here. */
export async function discover(angle: number, tenantId = currentTenantId()): Promise<Candidate[]> {
  const s = told(tenantId);
  // Everyone already looked at, on our lists or never to be contacted: all of them, so no search is spent finding them again.
  const known = [...new Set([...companies(tenantId).sort((a, b) => b.foundAt - a.foundAt).slice(0, 400).map((c) => c.name), ...ideals(tenantId).map((x) => x.name), ...s.avoid.split(/\n+/).map((x) => x.trim()).filter(Boolean)])].map((x) => x.slice(0, 60));
  const system = `You find companies that could become clients of ${getAcademyContext(tenantId).academyName}, a South African academy. You only list real companies you read about here.`;
  const about = `${wanted(s)}\n${lessons(companies(tenantId))}`;
  const look = angleParts(s, angle);
  const where = whereFor(look.sign);
  const a = await ask({
    system,
    prompt: `${about}\n\nLook at: ${look.text}${where ? `\nWhere to find it: ${where}.` : ''}\n\nSearch the web (South African companies only): up to ${DISCOVER_SEARCHES} searches, each a different way in (other words, a town, a trade, a kind of page). List up to 15 companies ${FITS}, and every company named here (we know them already, or our team is talking to them): ${known.join('; ') || 'none yet'}. When the obvious names are all here, look further: smaller, regional or less known ones. Also give up to three pages from the results that name many South African companies with such a sign (learnership and graduate lists, news roundups, award and employer lists): they are read next.\n\nA company whose website you did not see is still listed: leave "website" empty and it is looked up next.\n\nEnd with one JSON object in a code block: {"companies": [{"name": "", "website": "its own site, https://…, or \\"\\"", "sign": the number of the sign it shows, "why": "one line: what the page says, and when", "url": "the page you read it on"}], "lists": ["page address"]}`,
    kind: 'find', searches: DISCOVER_SEARCHES, maxTokens: 4000,
  });
  const out: Candidate[] = [];
  // Why names were not kept, so a search that ends with nobody new can say why.
  const not = { taken: 0, sign: 0, site: 0, page: 0, sells: 0 };
  let named = 0;
  // Named with a sign on a page that was checked, but without a website of its own in the results: looked up next.
  const homeless: { x: Record<string, unknown>; url: string; name: string }[] = [];
  const add = (x: Record<string, unknown>, url: string, again = false) => {
    const name = str(x?.name, 120);
    if (!name) return;
    if (!again) named++;
    // Its name says it sells training or people: never a client, so not worth a paid look.
    if (SELLER_NAME.test(name)) { not.sells++; return; }
    const website = httpLink(x?.website) || (domainOf(str(x?.website)) ? `https://${domainOf(str(x?.website))}/` : '');
    const domain = domainOf(website);
    const sign = signAt(s, x?.sign);
    if (!sign) { not.sign++; return; }
    if (!theirOwnSite(domain)) {
      if (again || blockedReason({ name, domain: '' }, tenantId)) { not.site++; return; }
      if (!homeless.some((h) => nameKey(h.name) === nameKey(name)) && !out.some((y) => nameKey(y.name) === nameKey(name))) homeless.push({ x, url, name });
      return;
    }
    if (out.some((y) => y.domain === domain || nameKey(y.name) === nameKey(name)) || blockedReason({ name, domain }, tenantId)) { not.taken++; return; }
    out.push({ name, website, domain, why: str(x?.why, 300), url, from: 'research', sign });
  };
  const rows = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]).slice(0, 25) : []);
  const j = jsonOf<{ companies?: unknown; lists?: unknown }>(a);
  for (const x of rows(j?.companies)) {
    const url = httpLink(x?.url);
    // It must have come up in the searches: its own site, or the page that names it.
    if (hostSeen(a, domainOf(str(x?.website))) || seenIn(a, url)) add(x, url);
    else if (str(x?.name)) { named++; not.page++; }
  }
  // The lists that came up, read here: one page may name ten.
  const lists: { url: string; text: string }[] = [];
  for (const url of list(j?.lists, 3, 500).map(httpLink)) if (url && seenIn(a, url)) { const text = await readPage(url, 16_000); if (text.length > 400) lists.push({ url, text }); }
  if (lists.length) {
    const b = await ask({
      system,
      prompt: `${about}\n\nPages that name companies:\n${lists.map((l, i) => `=== PAGE ${i + 1}\n${l.text}`).join('\n\n')}\n\nList up to 25 South African companies from these pages ${FITS}. A website that is not on the page is given only when you are sure of it; otherwise leave "website" empty and it is looked up next. Leave out every company named here: ${known.join('; ') || 'none yet'}.\n\nEnd with one JSON object in a code block: {"companies": [{"name": "as the page writes it", "website": "https://…", "sign": the number of the sign it shows, "why": "one line: what the page says, and when", "page": the number of the page}]}`,
      kind: 'find', maxTokens: 4000,
    });
    for (const x of rows(jsonOf<{ companies?: unknown }>(b)?.companies)) {
      const l = lists[Math.round(Number(x?.page)) - 1];
      // Really on that page.
      if (l && isNamed(l.text, str(x?.name, 120))) add(x, l.url);
      else if (str(x?.name)) { named++; not.page++; }
    }
  }
  // Their websites, looked up by name: kept when a search result is the site, or when the site, opened here, names
  // the company (research checks that again, page by page).
  if (homeless.length) {
    const want = homeless.slice(0, DISCOVER_SEARCHES);
    not.site += homeless.length - want.length;
    const c = await ask({
      system,
      prompt: `Find the official website of each of these South African companies:\n${want.map((h, i) => `${i + 1}. ${h.name}${str(h.x?.why) ? ` (${str(h.x?.why, 140)})` : ''}`).join('\n')}\n\nSearch the web for each by name. Give a website only when a search result shows it is that company's own site (not a directory, job board, news or social page, and not another company with a similar name), otherwise "".\n\nEnd with one JSON object in a code block: {"sites": [{"n": 1, "website": "https://…"}]}`,
      kind: 'find', searches: Math.min(DISCOVER_SEARCHES, want.length), maxTokens: 1500,
    });
    const sited = new Set<number>();
    for (const r of rows(jsonOf<{ sites?: unknown }>(c)?.sites)) {
      const n = Math.round(Number(r?.n)) - 1;
      const site = httpLink(r?.website);
      if (!want[n] || sited.has(n) || !site || !theirOwnSite(domainOf(site))) continue;
      if (!hostSeen(c, domainOf(site)) && !isNamed(await readPage(site, 30_000), want[n].name)) continue;
      sited.add(n);
      add({ ...want[n].x, website: site }, want[n].url, true);
    }
    not.site += want.length - sited.size;
  }
  const run = runState(tenantId);
  run.lastFind = !j ? `${look.text}: the AI gave no answer Thuso could read${a.stop === 'max_tokens' ? ' (it was cut off)' : ''}`
    : !named ? `${look.text}: no companies came up` : [`${look.text}: ${named} names, ${out.length} new`, not.taken && `${not.taken} already looked at or on the team's lists`, not.sells && `${not.sells} selling training or staff, by their name`, not.sign && `${not.sign} without a sign`, not.site && `${not.site} without a website of their own`, not.page && `${not.page} not on a page that could be checked`].filter(Boolean).join(', ');
  saveRun(tenantId);
  return out.slice(0, 40);
}

/** Ideal companies marked "research" that were not looked at yet. */
export function idealCandidates(tenantId = currentTenantId()): Candidate[] {
  return ideals(tenantId).filter((x) => x.use === 'research' && x.domain && !blockedReason({ name: x.name, domain: x.domain }, tenantId))
    .map((x) => ({ name: x.name, website: `https://${x.domain}/`, domain: x.domain, why: x.note || 'On our list of ideal companies.', url: '', from: 'ideal' as const }));
}

/** "about 80", "50-100", "1 200 employees" → a number to compare (the middle of a range). */
export function headcount(v: string): number | null {
  const nums = v.replace(/(\d)[ , ](?=\d{3}\b)/g, '$1').match(/\d+(?:\.\d+)?\s*k?/gi)?.map((x) => (/k/i.test(x) ? parseFloat(x) * 1000 : parseFloat(x))).filter((x) => x > 0 && x < 5e6) || [];
  if (!nums.length) return null;
  return Math.round(nums.length > 1 ? (nums[0] + nums[1]) / 2 : nums[0]);
}

const EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
const EMAILS = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi;
// Never written to: no one reads them, or they are there for another purpose (a POPIA request, a complaint).
const NEVER = /^(no-?reply|do-?not-?reply|postmaster|abuse|webmaster|hostmaster|privacy|popia|paia|dpo|information\.?officer|complaints?|unsubscribe|bounces?|mailer-daemon|whistle\w*|ethics|fraud|tip-?offs?|legal)@/i;
const PEOPLE = /^(hr|h\.r|humanresources|human\.resources|people|talent|careers?|recruit\w*|jobs|cvs?|vacanc\w*|training|learning|l-?and-?d|ld|skills|learnerships?|bursar\w*|internships?|graduates?|hrd)([._-][a-z0-9]+)?@/i;
const SELLING = /^(sales|marketing|support|service\w*|accounts?|billing|orders?|quotes?|bookings?|media|press|pr|helpdesk|tech\w*)([._-][a-z0-9]+)?@/i;
const unmask = (t: string) => t.toLowerCase().replace(/\s*[[(]\s*at\s*[\])]\s*/g, '@').replace(/\s*[[(]\s*dot\s*[\])]\s*/g, '.');

// A South African number as pages write it: +27 11 555 1234, (011) 555-1234, 0861 123 456.
const PHONE = /(?:\+27[\s.-]?\(?0?\)?|\b0)(?:\(?\d{2}\)?[\s.-]?\d{3}[\s.-]?\d{4}|8[06]\d[\s.-]?\d{3}[\s.-]?\d{3})\b/g;
const digits = (v: string) => v.replace(/\D/g, '').replace(/^27/, '0');

/** A number to call them on, from their own pages (the contact page first): the one the AI read when it is really there. */
export function bestPhone(a: Pick<Answer, 'pages'>, said: string): string {
  const pages = [...a.pages].sort(([x], [y]) => Number(/contact/i.test(y)) - Number(/contact/i.test(x)));
  const all = pages.flatMap(([, t]) => t.match(PHONE) || []).map((x) => x.replace(/\s+/g, ' ').trim());
  const want = digits(said);
  if (want.length >= 10 && all.some((x) => digits(x) === want)) return said;
  return all.find((x) => digits(x).length === 10) || '';
}

/** Every address its own pages give, best first: the named person's, then HR or careers, then info@, then anyone
 *  else's, and sales@ or support@ last (rank 4). */
export function addressesOn(a: Pick<Answer, 'pages'>, domain: string, person: string, said: string): { email: string; source: string; rank: number }[] {
  const own = (d: string) => Boolean(domain) && (d === domain || d.endsWith(`.${domain}`) || domain.endsWith(`.${d}`));
  const words = person.toLowerCase().split(/\s+/).filter((x) => x.length > 2);
  const found: { email: string; source: string; rank: number }[] = [];
  for (const [url, text] of a.pages) {
    const ours = own(domainOf(url));
    for (const raw of unmask(text).match(EMAILS) || []) {
      const email = raw.replace(/^[._-]+|[._-]+$/g, '');
      const at = email.split('@')[1] || '';
      if (NEVER.test(email) || /\.(png|jpe?g|gif|svg|webp|css|js)$/.test(at) || found.some((x) => x.email === email)) continue;
      // Another site's address only counts when the AI named it from the company's own pages.
      if (!ours && email !== said) continue;
      const local = email.split('@')[0];
      const rank = (words.some((w) => local.includes(w)) ? 0 : PEOPLE.test(email) ? 1 : generalAddress(email) && !SELLING.test(email) ? 2 : SELLING.test(email) ? 4 : 3) + (own(at) ? 0 : 0.5) + (email === said ? -0.1 : 0);
      found.push({ email, source: url, rank });
    }
  }
  return found.sort((x, y) => x.rank - y.rank);
}

/** The best address its own pages give: the named person's, then HR or careers, then info@, and sales@ only when nothing else is there. */
export function bestAddress(a: Pick<Answer, 'pages'>, domain: string, person: string, said: string): { email: string; source: string } {
  const best = addressesOn(a, domain, person, said)[0];
  return best ? { email: best.email, source: best.source } : { email: '', source: '' };
}

/** The most other people kept for a company. */
const OTHERS = 3;

/** An address at the company's own domain (or one of its own subdomains): a partner's or supplier's on its page is not someone there. */
export const atDomain = (email: string, domain: string): boolean => { const d = (email.split('@')[1] || '').toLowerCase(); return Boolean(domain) && (d === domain || d.endsWith(`.${domain}`)); };

/**
 * The other people its own pages give an address for (never the one written to, never sales@ or support@): the
 * ones the AI named first, with their name and role, then the other addresses. Each is really on one of its pages.
 */
export function otherPeople(a: Pick<Answer, 'pages'>, domain: string, first: string, named: unknown): Contact[] {
  const on = addressesOn(a, domain, '', '').filter((x) => x.rank < 4 && x.email !== first.toLowerCase() && atDomain(x.email, domain));
  const out: Contact[] = [];
  for (const x of (Array.isArray(named) ? named : []).slice(0, 6) as Record<string, unknown>[]) {
    const email = (str(x?.email, 120).match(EMAIL)?.[0] || '').toLowerCase();
    const at = on.find((y) => y.email === email);
    if (at && !out.some((y) => y.email === email)) out.push({ name: str(x?.name, 80), role: str(x?.role, 80), email, phone: '', source: at.source });
  }
  for (const x of on) if (!out.some((y) => y.email === x.email)) out.push({ name: '', role: '', email: x.email, phone: '', source: x.source });
  return out.slice(0, OTHERS);
}
/** Is this address really written on a page we read? ("info (at) acme.co.za" counts.) */
export function onAPage(a: Pick<Answer, 'pages'>, email: string): string {
  const want = email.toLowerCase();
  for (const [url, text] of a.pages) if (text.toLowerCase().replace(/\s*[[(]\s*at\s*[\])]\s*/g, '@').replace(/\s*[[(]\s*dot\s*[\])]\s*/g, '.').includes(want)) return url;
  return '';
}

/** What is asked about a company, and how it is scored. */
const answerIn = (open: { id: string }[]) => `End with one JSON object in a code block:
{"name": "as they write it", "what": "what they do, one sentence", "sector": "what it really does, in two or three words", "city": "", "province": "", "employees": "the number only, as the source says: 'about 80' or '50-100', or ''", "facts": [{"text": "one specific, recent fact, the strongest first", "sign": the number of the sign it shows, or 0 when it shows none (its size, offices, age or products show none), "url": "the page it is on"}], "fit": ["up to 3 reasons they would train people with us"], "concerns": "what speaks against it, one short sentence, or ''", "service": "what we would offer first, in two to six words", "sellsTraining": true when it sells training, runs an academy for others, or is a recruiter or staffing firm, else false, "magnet": "${open.map((x) => x.id).join('" or "') || ''}", "like": ["up to 2 of our ideal companies it resembles"], "contact": {"name": "who decides on training (HR, L&D, operations or the owner), if a page names them", "role": "", "email": "their address or the company's general one (HR or info rather than sales), only if it is written on a page", "phone": ""}, "others": [{"name": "", "role": "", "email": "up to 2 other people there who may decide on training or pass it on (HR, a manager, a director), only with an address written on a page; [] when there are none"}], "score": 1-10, "scoreWhy": "one line", "bbbee": {"level": "only from a B-BBEE certificate you opened, else leave this object empty", "expires": "YYYY-MM-DD it expires", "url": "the certificate's address"}}
Score: 8 or more for a strong sign in the last year (AI, new systems, technical hiring, or a learnership in IT, data or digital work), the right size and someone to write to; 7 for a strong sign and the right size; 6 for any other clear sign in the last year. A sign is about this company itself (its own pages, or news or an advert about it), never a guide or list about its whole industry. A size nobody publishes lowers nothing, unless something shows it is far outside ours. 5 or less when it only fits on paper or the sign is older; 4 or less when training is decided abroad or by a bigger group, or its own training department does it all. If the website does not work or it is not a South African company, answer {"score": 0, "scoreWhy": "why"}.`;

/** Worth a paid search to check it. */
const PROMISING = 4;

/** One company, researched. Null when it is not for us (with why). */
export async function research(cand: Candidate, tenantId = currentTenantId()): Promise<{ company: Company | null; why: string }> {
  const stop = blockedReason(cand, tenantId);
  if (stop) return { company: null, why: stop };
  const s = told(tenantId);
  const open = s.magnets.filter((x) => x.on && x.when === 'open');
  const like = ideals(tenantId).slice(0, 80).map((x) => x.name);
  const system = `You research one company for the sales team of ${getAcademyContext(tenantId).academyName}, a South African academy. Short, factual, commercial. Every fact carries the address of the page it is on. Today is ${new Date().toISOString().slice(0, 10)}.`;
  // Where its sign was seen came up in a real search (or is a page read here): what it said there counts, with that
  // address, even when the page cannot be opened again (job boards shut readers out).
  const seenAt = cand.from === 'research' && cand.url ? cand.url : '';
  const about = `${wanted(s)}\n${open.length ? `What we can offer for free first: ${open.map((x) => `${x.name} [${x.id}]${x.about ? `: ${x.about}` : ''}`).join('; ')}` : ''}\n\nThe company: ${cand.name} (${cand.website}). ${cand.why}${seenAt ? ` (seen today in a web search, on ${seenAt}: a fact from it gives that address, with how old the page is)` : ''}\n${like.length ? `Our ideal companies, to compare: ${like.join(', ')}.` : ''}`;
  // Its site, read here and sent once; where it was named, when that is another page.
  const found: { cert?: string } = {};
  const site = await readSite(cand.website, 6, found);
  if (site.size && ![...site].some(([url, text]) => isNamed(`${url} ${text}`, cand.name)) && cand.from !== 'ideal') return { company: null, why: 'that website is not theirs' };
  // Where its sign was seen (a job board, a news page): read here, or else opened by the AI. Without it the sign
  // cannot be checked, and a company without a checked sign never scores above 5.
  const signPage = cand.url && domainOf(cand.url) !== cand.domain ? cand.url : '';
  let signRead = false;
  if (site.size && signPage) { const t = around(await readPage(signPage, 60_000), tellWords(cand.name)[0] || cand.name); if (t) { site.set(signPage, t); signRead = true; } }
  const openSign = signPage && !signRead ? `\n\nAlso open this page, where it was named, and use what it says about ${cand.name}: ${signPage}` : '';
  // Its B-BBEE certificate (a PDF, mostly): opened by the AI for its level and the day it expires.
  const openCert = found.cert ? `\n\nIts B-BBEE certificate is here: ${found.cert}. Open it and give its level and the day it expires in "bbbee".` : '';
  const toOpen = Number(Boolean(openSign)) + Number(Boolean(openCert));
  let a: Answer;
  let j: Record<string, unknown> | null;
  let cert: unknown;
  if (site.size) {
    a = await ask({ system, prompt: `${about}\n\nPages read today:\n${[...site].map(([url, text]) => `=== ${url}\n${text}`).join('\n\n')}${openSign}${openCert}\n\n${answerIn(open)}`, kind: 'read', maxTokens: 3000, ...(toOpen ? { fetches: toOpen, pageTokens: 3000 } : {}) });
    for (const [url, text] of site) { a.pages.set(url, text); a.urls.add(url); }
    j = jsonOf<Record<string, unknown>>(a);
    cert = j?.bbbee;
    if (j && j.sellsTraining !== true && Number(j.score) >= PROMISING) {
      // Good so far: one search for what its own pages do not say.
      const b = await ask({ system, prompt: `${about}\n\nWhat its website says:\n${JSON.stringify(j)}\n\nSearch the web once for what that leaves open: how many people it has in South Africa, whether it belongs to a bigger group, and what it did in the last year. Then give the whole answer again, corrected: keep the facts above that still hold, with their pages, and the contact.\n\n${answerIn(open)}`, kind: 'read', searches: 1, maxTokens: 3500 });
      for (const u of b.urls) a.urls.add(u);
      for (const [u, t] of b.pages) a.pages.set(u, t);
      j = jsonOf<Record<string, unknown>>(b) || j;
    }
  } else {
    // A site that cannot be read from here: the AI opens it, two pages at most.
    a = await ask({ system, prompt: `${about}\n\nOpen its website first (two pages at most)${signPage ? `, and the page where it was named (${signPage})` : ''}, then search once for what it did in about the last year and its size.\n\n${answerIn(open)}`, kind: 'read', searches: 1, fetches: signPage ? 3 : 2, maxTokens: 4000 });
    j = jsonOf<Record<string, unknown>>(a);
  }
  if (!j) return { company: null, why: `the AI gave no usable answer${a.stop === 'max_tokens' ? ' (it was cut off)' : ''}` };
  let score = Math.max(0, Math.min(10, Math.round(Number(j.score) || 0)));
  const opened = (url: string) => seenIn(a, url) || a.pages.has(url) || (Boolean(seenAt) && seenIn({ urls: new Set([seenAt]) }, url));
  const facts: Fact[] = (Array.isArray(j.facts) ? j.facts as Record<string, unknown>[] : [])
    .map((f) => ({ text: str(f?.text, 300), url: httpLink(f?.url), sign: signAt(s, f?.sign) })).filter((f) => f.text && opened(f.url));
  // The certificate, checked here (the date decides, not the AI): a sign of its own when it is due.
  const bee = certFact(j.bbbee || cert, s, opened);
  if (bee.fact) facts.unshift(bee.fact);
  // One that shows a sign comes first: it is what an email starts with.
  facts.sort((x, y) => Number(Boolean(y.sign)) - Number(Boolean(x.sign)));
  facts.splice(6);
  if (score < 1) return { company: null, why: str(j.scoreWhy, 160) || 'not a fit' };
  if (j.sellsTraining === true && cand.from !== 'ideal') return { company: null, why: 'it sells training or staff itself' };
  if (!facts.length) return { company: null, why: 'nothing about it could be checked on a page' };
  const size = brief(str(j.employees).split(/[(;]/)[0], 40).trim();
  const employees = headcount(size);
  // Right on paper is not a reason to write: without a sign on a page it is never one of the best.
  if (!facts.some((f) => f.sign)) score = Math.min(score, 5);
  // Small first: one far too big is left out (unless it is on our own list).
  if (cand.from !== 'ideal' && employees && employees > s.sizeMax * 1.5) return { company: null, why: `too big (${size})` };
  if (cand.from !== 'ideal' && employees && employees > s.sizeMax) score = Math.min(score, 6);
  if (cand.from !== 'ideal' && employees && employees < s.sizeMin) score = Math.min(score, 5);
  const c = (j.contact || {}) as Record<string, unknown>;
  const pick = bestAddress(a, cand.domain, str(c.name, 80), (str(c.email, 120).match(EMAIL)?.[0] || '').toLowerCase());
  const name = str(j.name, 120) || cand.name;
  const company = blankCompany({
    name, domain: cand.domain, website: cand.website, from: cand.from, what: str(j.what, 300), sector: str(j.sector, 80), city: brief(str(j.city).split(/[(;]/)[0], 40).trim(), province: str(j.province, 60), size, employees,
    facts, fit: list(j.fit, 3, 200), concerns: brief(j.concerns, 240), service: brief(str(j.service).split(/[(;:]/)[0], 60).trim(), magnetId: open.some((x) => x.id === j.magnet) ? String(j.magnet) : open[0]?.id || '',
    like: list(j.like, 2, 120).filter((x) => like.some((y) => nameKey(y) === nameKey(x))),
    contact: { name: str(c.name, 80), role: str(c.role, 80), email: pick.email, phone: bestPhone(a, str(c.phone, 40)), source: pick.source }, score, scoreWhy: str(j.scoreWhy, 240),
    // Who else there could be asked, if the first person says nothing (from the same pages: nothing more is paid for).
    others: pick.email ? otherPeople(a, cand.domain, pick.email, j.others) : [],
    ...(bee.cert ? { bbbee: bee.cert } : {}),
  });
  return { company, why: '' };
}

export const isRejectReason = (v: unknown): v is string => typeof v === 'string' && (REJECT_REASONS as readonly string[]).includes(v);
