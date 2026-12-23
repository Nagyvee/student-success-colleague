import { tenantDoc } from './tenantDoc';
import { currentTenantId } from '@/lib/auth/tenantContext';

/* What is broken right now, and what was.
 *
 * Whatever sends or reads (WhatsApp, email, the mailbox, the dialer, the AI)
 * says when it failed and when it worked. A problem is open from its first
 * failure until it works again. One that may pass by itself (a timeout) only
 * counts once it has lasted; one that cannot (a refused key, an unpaid plan)
 * counts at once. The daily report, the Lead Nurturing page and the Discord
 * alerts read it from here, so a thing that stopped is never just a low
 * number. */

export type ProblemKey = 'disk' | 'cpu' | 'memory' | 'server' | 'whatsapp' | 'whatsapp_connect' | 'whatsapp_answer' | 'email' | 'mailbox' | 'leads' | 'leads_tabs' | 'ai' | 'voice_notes' | 'voice';

interface Kind { what: string; was: string; fix: string; critical: boolean; graceMs: number }
const MIN = 60_000;

/** What each one is called, what to do about it, and how long it may last before it counts. Most important first. */
export const KINDS: Record<ProblemKey, Kind> = {
  // First, the server itself (serverHealth.ts): when it struggles, everything else fails with it. Its storage filled
  // up on 21 December 2026; on 22–23 December something on it held the CPU at 100%. Only the three are named.
  disk: { what: 'The server\'s storage is almost full', was: 'The server\'s storage was almost full', fix: 'Thuso already removed its own old files. On the server, run deploy\\windows\\free-space.ps1 -Apply (it removes only what is safe) and send the list it prints of the biggest folders.', critical: true, graceMs: 0 },
  cpu: { what: 'The server\'s CPU is overloaded', was: 'The server\'s CPU was overloaded', fix: 'Something on the server is using nearly all of its CPU, so Thuso slows down and its emails, replies, AI and WhatsApp time out. On the server, open Task Manager and sort by CPU. The accounts are fine: don\'t change keys or passwords.', critical: true, graceMs: 0 },
  memory: { what: 'The server is running out of memory', was: 'The server ran low on memory', fix: 'Something on the server is using nearly all of its memory, so everything on it slows down. On the server, open Task Manager and sort by Memory. The accounts are fine: don\'t change keys or passwords.', critical: true, graceMs: 0 },
  server: { what: 'Several services are failing at once: probably the server', was: 'Several services failed at once', fix: 'When everything fails together, the cause is the server or its internet connection, not the accounts: don\'t change keys, passwords or billing. On the server, open Task Manager → Performance and check the CPU, memory and storage. If they look fine, ask the hosting company about the server\'s connection.', critical: true, graceMs: 0 },
  whatsapp: { what: 'WhatsApp follow-ups are not going out', was: 'WhatsApp follow-ups stopped', fix: 'In ManyChat, check the subscription and billing, and Settings → WhatsApp. Then press "Check ManyChat" in Thuso (Channels & API).', critical: true, graceMs: 30 * MIN },
  whatsapp_answer: { what: 'WhatsApp answers are not reaching leads who wrote', was: 'WhatsApp answers did not reach leads', fix: 'Answer them in ManyChat, and check its subscription and Settings → WhatsApp.', critical: true, graceMs: 30 * MIN },
  whatsapp_connect: { what: 'Thuso cannot use the ManyChat account', was: 'Thuso could not use ManyChat', fix: 'In ManyChat, check the subscription and billing, and that the API key is still the one in Thuso.', critical: true, graceMs: 45 * MIN },
  email: { what: 'Emails are not going out', was: 'Emails stopped', fix: 'Check the sending mailbox: its password, its daily limit, and that the server can reach it.', critical: true, graceMs: 20 * MIN },
  leads: { what: 'New leads are not coming in', was: 'New leads stopped coming in', fix: 'Check that the dialer works and that its API key in Thuso is still right.', critical: true, graceMs: 15 * MIN },
  mailbox: { what: 'Replies to our emails are not being read', was: 'Replies were not read', fix: 'Check the mailbox sign-in and that IMAP is on. Until then, answer replies by hand.', critical: true, graceMs: 20 * MIN },
  ai: { what: 'The AI is not writing', was: 'The AI stopped writing', fix: 'Check the AI account: its credit and its API key. Saved messages still go; personal ones use simple wording.', critical: true, graceMs: 30 * MIN },
  voice_notes: { what: 'Voice notes on WhatsApp are not being written out', was: 'Voice notes were not written out', fix: 'Check the Deepgram key (DEEPGRAM_API_KEY on the server) and its credit. Until then, people who send a voice note are asked to type it.', critical: false, graceMs: 30 * MIN },
  leads_tabs: { what: 'The other lead tabs (TikTok, WhatsApp) cannot be read', was: 'The other lead tabs could not be read', fix: 'Check that the sheet is still shared.', critical: false, graceMs: 15 * MIN },
  voice: { what: 'New videos have no recorded voice', was: 'New videos had no recorded voice', fix: 'Check the voice account: its credit and its key.', critical: false, graceMs: 30 * MIN },
};
const ORDER = Object.keys(KINDS) as ProblemKey[];

/** About the machine, not an account. The team hears when one of these is over even if the alert that it began never
 *  got out (the server was too busy to send it), with what to look at first next time. */
export const SERVER_KEYS: ReadonlySet<ProblemKey> = new Set<ProblemKey>(['disk', 'cpu', 'memory', 'server']);

/** What to look at first when the server is the cause. */
export const NEXT_TIME = 'when several things fail at once, look at the server first: its CPU, memory and storage (on the server, Task Manager → Performance). The accounts, keys and billing are almost never the cause then.';

/** Each service, in a few words. */
export const SERVICE_LABEL: Partial<Record<ProblemKey, string>> = {
  email: 'sending emails', mailbox: 'reading replies', ai: 'the AI', whatsapp_connect: 'ManyChat', whatsapp: 'WhatsApp follow-ups',
  whatsapp_answer: 'WhatsApp answers', leads: 'the dialer', voice_notes: 'voice notes', voice: 'video voices', leads_tabs: 'the lead tabs',
};

/** No answer, or the connection dropped: what the server's trouble looks like from Thuso (not an account saying no). */
const UNREACHED = /time(?:d)? ?out|aborted|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ESOCKET|EAI_AGAIN|ENOTFOUND|socket|network|connection|did not answer|\bTLS\b|fetch failed/i;

export interface Problem {
  key: ProblemKey; critical: boolean;
  /** The last reason given, safe to show the team. */
  why: string;
  firstAt: number; lastAt: number; times: number;
  /** It cannot pass by itself: it counts at once. */
  sure: boolean;
  /** Who was affected. */
  people: string[];
  fixedAt?: number;
  /** When the team was told (Discord), and told it works again. */
  toldAt?: number; toldFixedAt?: number;
}

interface Doc { open: Partial<Record<ProblemKey, Problem>>; past: Problem[]; told: Partial<Record<ProblemKey, number>> }
const doc = tenantDoc<Doc>('problems', () => ({ open: {}, past: [], told: {} }));

const STALE_MS = 3 * 86_400_000;

/** A reason the whole team may read: no keys, tokens, links or addresses in it, and short. */
export function safeReason(why: string): string {
  // An API's answer in JSON: its message is what a person can read.
  const said = /"message"\s*:\s*"((?:[^"\\]|\\.)+)"/.exec(String(why || ''))?.[1];
  return String(said || why || '')
    .replace(/https?:\/\/\S+/gi, '(link)')
    .replace(/[^\s@"<>]+@[^\s@"<>]+\.[^\s@"<>]+/g, '(address)')
    .replace(/\b(?:sk|pk|zad)[-_][\w*.-]{6,}|\bbearer\s+\S+/gi, '(key)')
    .replace(/[A-Za-z0-9_-]{28,}/g, '(…)')
    .replace(/\s+/g, ' ').trim().slice(0, 220);
}

const counts = (p: Problem) => p.sure || p.lastAt - p.firstAt >= KINDS[p.key].graceMs;

/** Something failed. `sure`: it will not pass by itself. */
export function noteProblem(key: ProblemKey, o: { why: string; sure?: boolean; person?: string; critical?: boolean }, tenantId = currentTenantId(), now = Date.now()): void {
  const d = doc.get(tenantId);
  const old = d.open[key];
  // The last failure was days ago, and nothing was tried since: a new problem, not the same one.
  const prev = old && now - old.lastAt < STALE_MS ? old : undefined;
  const critical = o.critical ?? KINDS[key].critical;
  const p: Problem = prev || { key, critical, why: '', firstAt: now, lastAt: now, times: 0, sure: false, people: [] };
  p.critical = p.critical || critical;
  p.why = safeReason(o.why) || p.why || 'no reason was given';
  p.lastAt = now;
  p.times++;
  p.sure = p.sure || Boolean(o.sure);
  const who = (o.person || '').trim().slice(0, 60);
  if (who && !p.people.includes(who)) p.people = [...p.people, who].slice(-20);
  d.open[key] = p;
  doc.save(tenantId);
}

/** It works: the problem, if there was one, is over. */
export function noteFine(key: ProblemKey, tenantId = currentTenantId(), now = Date.now()): void {
  const d = doc.get(tenantId);
  const p = d.open[key];
  if (!p) return;
  delete d.open[key];
  if (counts(p)) d.past = [...d.past, { ...p, fixedAt: now }].slice(-40);
  doc.save(tenantId);
}

/** It was switched off: neither broken nor put right. */
export function dropProblem(key: ProblemKey, tenantId = currentTenantId()): void {
  const d = doc.get(tenantId);
  if (!d.open[key]) return;
  delete d.open[key];
  doc.save(tenantId);
}

/** Is it failing now (counted yet or not)? */
export const isFailing = (key: ProblemKey, tenantId = currentTenantId()): boolean => Boolean(doc.get(tenantId).open[key]);

/** What is broken now, the most important first. */
export function openProblems(tenantId = currentTenantId(), now = Date.now()): Problem[] {
  const d = doc.get(tenantId);
  const list = ORDER.map((k) => d.open[k]).filter((p): p is Problem => Boolean(p && counts(p) && now - p.lastAt < STALE_MS));
  // Nothing goes out because the account cannot be used: said once.
  return list.some((p) => p.key === 'whatsapp') ? list.filter((p) => p.key !== 'whatsapp_connect') : list;
}

/** A service that failed because it could not be reached (not because its account said no). */
export const unreached = (p: Pick<Problem, 'key' | 'why'>): boolean => Boolean(SERVICE_LABEL[p.key]) && UNREACHED.test(p.why);

/** Services failing now because they could not be reached. Three at once is the server, not three accounts. */
export function failedTogether(tenantId = currentTenantId(), now = Date.now()): ProblemKey[] {
  return openProblems(tenantId, now).filter(unreached).map((p) => p.key);
}

/** Everything that was failing at some point between `from` and `to` (and lasted), once each, the most important first. */
export function problemsBetween(from: number, to: number, tenantId = currentTenantId()): Problem[] {
  const d = doc.get(tenantId);
  const all = [...Object.values(d.open), ...d.past].filter((p): p is Problem => Boolean(p && counts(p) && p.firstAt <= to && (p.fixedAt || p.lastAt) >= from));
  return ORDER.map((k) => all.find((p) => p.key === k)).filter((p): p is Problem => Boolean(p));
}

/** What broke and works again, in a window. */
export function fixedProblems(from: number, to: number, tenantId = currentTenantId()): Problem[] {
  const list = doc.get(tenantId).past.filter((p) => (p.fixedAt || 0) > from && (p.fixedAt || 0) <= to);
  return list.some((p) => p.key === 'whatsapp') ? list.filter((p) => p.key !== 'whatsapp_connect') : list;
}

const AGAIN_MS = 2 * 3_600_000;

/** What the team has not been told yet: critical problems that broke, and ones they were told about that work again
 *  (the server's, also when its alert never got out). One that comes and goes is told at most every two hours. */
export function untold(tenantId = currentTenantId(), now = Date.now()): { broke: Problem[]; fixed: Problem[] } {
  const d = doc.get(tenantId);
  return {
    broke: openProblems(tenantId, now).filter((p) => p.critical && !p.toldAt && now - (d.told[p.key] || 0) >= AGAIN_MS
      // Told already that the account cannot be used: the same thing.
      && !(p.key === 'whatsapp' && d.open.whatsapp_connect?.toldAt)),
    fixed: d.past.filter((p) => (p.toldAt || SERVER_KEYS.has(p.key)) && !p.toldFixedAt && now - (p.fixedAt || 0) < 86_400_000),
  };
}

/** The team was told about it. */
export function markTold(p: Problem, tenantId = currentTenantId(), now = Date.now()): void {
  const d = doc.get(tenantId);
  if (p.fixedAt) p.toldFixedAt = now;
  else { p.toldAt = now; d.told[p.key] = now; }
  doc.save(tenantId);
}
