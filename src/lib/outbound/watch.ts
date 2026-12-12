import { currentTenantId } from '@/lib/auth/tenantContext';
import { getAcademyContext } from '@/lib/auth/accounts';
import { aiReady, ask, jsonOf } from './ask';
import { postCards, watchCards } from './discord';
import { signAt, signsOf, seenIn } from './research';
import { httpLink, ideals, isWorkday, log, room, runState, sastDay, sastHour, saveIdeals, saveRun, settings, told } from './store';
import { ownerOf, type IdealCompany, type WatchItem } from './types';

/* Once a week, a look at each of the team's own companies (the Dream 100 and
 * the team's lists, "learn from it only"): one web search for news, job
 * adverts or announcements about that company itself since the last look,
 * that show one of our signs. Anything new is kept on the company (the Ideal
 * companies tab) and goes to the B2B channel once a day, under whoever on the
 * team owns it. The companies are spread over the working week; each look
 * costs about a cent and a half, inside the month's limit, and research for
 * new companies goes first each day. */

const DAY = 86_400_000;
const WEEK = 7 * DAY;
/** About what one look costs (one search and its results). */
export const WATCH_USD = 0.015;
const str = (v: unknown, max = 300) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** The line without its own publication date at the end ("… allowance Nov 2026", "… platform 2026-11-27"): the card
 *  shows the date once. Only that date: "starting January 2027" stays. */
export function withoutDate(text: string, date: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return text;
  const [, y, mo, d] = m;
  const mon = `${MONTHS[Number(mo) - 1]}[a-z]*\\.?`;
  const day = `0?${Number(d)}(?:st|nd|rd|th)?`;
  const when = `(?:${y}-${mo}-${d}|${day}\\s+${mon},?\\s+${y}|${mon}\\s+${day},?\\s+${y}|${mon}\\s+${y}|${day}\\/${mo}\\/${y})`;
  const said = `(?:(?:posted|published|announced|dated|on|in)\\s+)?${when}`;
  return text.replace(new RegExp(`[\\s,;:–-]*(?:\\(${said}\\)|${said})\\s*\\.?$`, 'i'), '').trim() || text;
}

const STOP = new Set(['with', 'from', 'that', 'this', 'their', 'they', 'them', 'have', 'into', 'about', 'same', 'also', 'again', 'what', 'which', 'will', 'been', 'were', 'than', 'more', 'some', 'other']);
const gist = (t: string) => new Set((t.toLowerCase().match(/[a-z0-9]+/g) || []).filter((w) => (w.length >= 4 || /\d/.test(w)) && !STOP.has(w)));

/** The same happening told twice (the same advert on two job sites): nearly all the shorter line's words are in the other. */
export function sameNews(a: string, b: string): boolean {
  const x = gist(a), y = gist(b);
  const [small, big] = x.size <= y.size ? [x, y] : [y, x];
  if (small.size < 4) return a.trim().toLowerCase() === b.trim().toLowerCase();
  let n = 0;
  for (const w of small) if (big.has(w)) n++;
  return n / small.size >= 0.8;
}

/** The team's own companies: the ones marked "learn from it only". */
export const watched = (tenantId = currentTenantId()): IdealCompany[] => ideals(tenantId).filter((x) => x.use === 'pattern');

/** The one to look at next: never looked at first, then the longest ago, once a week at most. */
export function nextToWatch(tenantId = currentTenantId(), now = Date.now()): IdealCompany | null {
  return watched(tenantId).filter((x) => !x.watch || x.watch.checkedAt <= now - WEEK + DAY / 2)
    .sort((a, b) => (a.watch?.checkedAt || 0) - (b.watch?.checkedAt || 0))[0] || null;
}

/** One look at one company. Returns what was new (each really in the search results, never seen before). */
export async function watchOne(x: IdealCompany, tenantId = currentTenantId(), now = Date.now()): Promise<WatchItem[]> {
  const s = told(tenantId);
  const sinceAt = x.watch?.checkedAt ? x.watch.checkedAt - 3 * DAY : now - 45 * DAY;
  const since = new Date(sinceAt).toISOString().slice(0, 10);
  // What the team was already told about it: not news again, on any page.
  const already = (x.watch?.found || []).slice(0, 8).map((i) => i.text);
  const a = await ask({
    system: `You keep an eye on one company for the sales team of ${getAcademyContext(tenantId).academyName}, a South African academy that trains people in technology. Short and factual. Today is ${new Date(now).toISOString().slice(0, 10)}.`,
    prompt: `The company: ${x.name}${x.domain ? ` (${x.domain})` : ''}, in South Africa.\n${s.services ? `What we sell: ${s.services}\n` : ''}\nSearch the web once for news, job adverts or announcements about this company itself, published since ${since}. The signs we look for:\n${signsOf(s).map((t, i) => `${i + 1}. ${t}`).join('\n')}\n\nList only what ${x.name} itself did or announced about its own business or its own people, published since ${since}, that shows one of the signs: hiring, a graduate, internship or learnership programme of its own, training its own staff, new systems or AI it brings into its own work, a restructuring, merger or closure that changes its people's roles, its B-BBEE certificate.\nLeave out: opinions, speeches, interviews, and events it hosted or spoke at; products, services, training or AI it sells or gives to others (customers, government, the public: that makes it a competitor of ours, not a client); investments in what it sells; results that change nothing for its people; news about its industry or about another company with a similar name. Each happening once, even when several pages show it (the same advert on two job sites is one item).${already.length ? `\nAlready told to our team, so leave these out, whichever page shows them:\n${already.map((t) => `- ${t}`).join('\n')}` : ''}\nNothing new is a fine answer.\nEnd with one JSON object in a code block: {"items": [{"text": "what happened, in one plain line, without the date", "sign": the number of the sign, "url": "the page it is on", "date": "YYYY-MM-DD it was published", "talk": "what our team could offer them because of it, in under ten words, from what we sell"}]}`,
    kind: 'watch', searches: 1, maxTokens: 1500,
  });
  const seen = new Set(x.watch?.seen || []);
  const rows = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]).slice(0, 8) : []);
  const items: WatchItem[] = [];
  for (const r of rows(jsonOf<{ items?: unknown }>(a)?.items)) {
    const url = httpLink(r?.url);
    const sign = signAt(s, r?.sign);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(str(r?.date)) ? str(r?.date) : '';
    // The date is shown once, from "date": not again at the start or end of the line.
    const text = withoutDate(str(r?.text, 240).replace(/^\(?\d{1,2}\s+\w{3,9}\s+\d{4}\)?\s*[:-]\s*/, '').replace(/\s*\((?:[^()]*\b(?:19|20)\d{2}\b[^()]*)\)\s*\.?$/, '').trim(), date);
    const talk = str(r?.talk, 120);
    // Really in what the search found, new to us, and not older than the last look.
    if (!text || !sign || !url || !seenIn(a, url) || seen.has(url) || items.some((i) => i.url === url)) continue;
    // Told once: the same happening on another page (today, or in an earlier week) is not new.
    if ([...items, ...(x.watch?.found || [])].some((i) => sameNews(i.text, text))) continue;
    if (date && Date.parse(date) < sinceAt - 7 * DAY) continue;
    items.push({ text, sign, url, date, at: now, ...(talk ? { talk } : {}) });
  }
  x.watch = { checkedAt: now, seen: [...seen, ...items.map((i) => i.url)].slice(-40), found: [...items, ...(x.watch?.found || [])].slice(0, 12) };
  saveIdeals(ideals(tenantId), tenantId);
  return items;
}

/** One look, when it is time: weekdays from the research hour, after the day's research, a share of the list each day, inside the budget. */
export async function watchStep(tenantId = currentTenantId(), now = Date.now()): Promise<string> {
  const s = settings(tenantId);
  const run = runState(tenantId);
  if (!s.watchOn || !aiReady() || !isWorkday(now, tenantId) || sastHour(now) < s.hour) return '';
  // New companies first: the day's research (or a "Find 5 now") is done or off.
  if (run.doing || run.extra > 0 || (s.researchOn && !(run.day === sastDay(now) && run.done))) return '';
  if ((run.lastWatchAt || 0) > now - 45_000) return '';
  const r = room(tenantId, now);
  if (r.month < WATCH_USD * 20 || r.today < WATCH_USD) return '';
  // Spread over the week: a fifth of the list a day (and the ones not yet looked at at all).
  const list = watched(tenantId);
  const today = list.filter((x) => x.watch && sastDay(x.watch.checkedAt) === sastDay(now)).length;
  if (today >= Math.ceil(list.length / 5)) return '';
  const x = nextToWatch(tenantId, now);
  if (!x) return '';
  run.lastWatchAt = now;
  saveRun(tenantId);
  try {
    const items = await watchOne(x, tenantId, now);
    if (items.length) log('system', 'lms', `B2B: something new about ${x.name}: ${items[0].text}`);
    return items.length ? `new about ${x.name}: ${items.length}` : `nothing new about ${x.name}`;
  } catch (e) {
    // Looked at again next week, not in a loop.
    x.watch = { checkedAt: now, seen: x.watch?.seen || [], found: x.watch?.found || [] };
    saveIdeals(ideals(tenantId), tenantId);
    log('system', 'error', `B2B: the weekly look at ${x.name} did not work: ${(e as Error).message}`);
    return '';
  }
}

/** Once a day (from 16:00 on weekdays), what was new today, to the B2B channel, under whoever owns each company. */
export async function postWatch(tenantId = currentTenantId(), now = Date.now()): Promise<number> {
  const run = runState(tenantId);
  if (!isWorkday(now, tenantId) || sastHour(now) < 16 || run.watchPostedDay === sastDay(now)) return 0;
  run.watchPostedDay = sastDay(now);
  saveRun(tenantId);
  const fresh = watched(tenantId).flatMap((x) => (x.watch?.found || []).filter((i) => sastDay(i.at) === sastDay(now)).map((i) => ({ x, i })));
  if (!fresh.length) return 0;
  const by = new Map<string, typeof fresh>();
  // No owner in its note (the Dream 100): the people the B2B calls are with.
  const none = settings(tenantId).callsWith.trim() || 'Not assigned';
  for (const f of fresh) { const o = ownerOf(f.x.note) || none; by.set(o, [...(by.get(o) || []), f]); }
  const groups = [...by].sort(([a], [b]) => Number(a === none) - Number(b === none) || a.localeCompare(b))
    .map(([owner, fs]) => ({ owner, items: fs.map(({ x, i }) => ({ company: x.name, text: i.text, date: i.date, url: i.url, talk: i.talk })) }));
  await postCards(`🔭 **Something new about the team's companies** (${fresh.length}): a reason to get in touch now, under whoever owns each one.`, watchCards(groups, tenantId), tenantId);
  return fresh.length;
}
