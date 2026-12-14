import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { currentTenantId } from '@/lib/auth/tenantContext';
import { derivedHost, isAutomatic, replyText } from '@/lib/email/watch';
import { safeReason } from '@/lib/engine/problems';
import { aiReady } from './ask';
import { postList, postNote } from './discord';
import { bounced, draftNext, handleReply, keepWarm, pumpSend } from './outreach';
import { discover, idealCandidates, research } from './research';
import { writable, type Candidate, type Company, type RunState } from './types';
import { postCalls } from './calls';
import { secondStep } from './second';
import { postWatch, watchStep } from './watch';
import { postAsk } from './ask-discord';
import { pumpBooked } from './booked';
import { checkCalendars } from './calendar';
import { askReady, blockedReason, closedOn, companies, countCompany, dayName, domainOf, isWeekday, isWorkday, log, notWorking, missingForResearch, pool, room, runState, sastDay, sastHour, saveCompany, savePool, saveRun, settings, spend } from './store';

/* The day.
 *
 * Every weekday morning Thuso looks for companies, a small step at a time (a
 * search for new names, then one company after another), so a restart only
 * loses one step and the budget is checked before every cent. When the day's
 * companies are done it puts the best on the list and posts them in the B2B
 * channel. The rest of the pump sends what is due, reads the outreach
 * mailbox and keeps the interested warm. */

/** The most one step may cost: a step only starts when there is room for it. */
/** Five searches for names, and up to five more to look up the websites of those named without one. */
const DISCOVER_USD = 0.12;
const RESEARCH_USD = 0.06;
/** The most "Find 5 now" may cost for each one asked for. About one company in three that is looked at is good
 *  enough (a look costs about 6 cents, a search for names about 10), so a good one costs about 25 cents. */
const ASKED_USD = 0.25;
/** Kept back from research, so answering someone who wrote never waits for next month. */
const reserve = (budget: number) => Math.min(1, budget * 0.05);

const busy = new Set<string>();

/** Why it is not looking for companies now, or ''. */
export function researchBlocked(tenantId = currentTenantId(), now = Date.now()): string {
  const s = settings(tenantId);
  const run = runState(tenantId);
  if (!aiReady()) return 'The AI is not connected on this server.';
  const missing = missingForResearch(s);
  if (missing.length) return `Tell Thuso ${missing.join(' and ')} first.`;
  const r = room(tenantId, now);
  if (r.month < RESEARCH_USD + reserve(s.budgetUsd)) return `This month's $${s.budgetUsd} is spent. It carries on next month, or when you raise the limit.`;
  if (run.extra > 0) return '';
  if (!s.researchOn) return 'Daily research is switched off.';
  if (!isWeekday(now) && !closedOn(now, tenantId)) return 'It looks for companies on weekdays.';
  if (!isWorkday(now, tenantId)) return notWorking(now, tenantId);
  if (run.day === sastDay(now) && run.done) return 'Done for today.';
  if (sastHour(now) < s.hour) return `It starts at ${String(s.hour).padStart(2, '0')}:00.`;
  if (r.today < RESEARCH_USD) return 'Today\'s share of the budget is spent.';
  return '';
}

/** Why a company was left out before it was scored, in a few words (to count them). */
export function shortWhy(why: string): string {
  if (/sells training|staff itself/i.test(why)) return 'sells training or staffing';
  if (/too big/i.test(why)) return 'too big';
  if (/website is not theirs/i.test(why)) return 'website not theirs';
  if (/could be checked/i.test(why)) return 'nothing on a page could be checked';
  if (/never-contact|already here|ideal companies|learn from it only|part of/i.test(why)) return 'already known or on a list';
  if (/no usable answer/i.test(why)) return 'no usable answer';
  return 'not a fit';
}

/** "Find 5 now" stopped: why, once. */
function endFind(run: RunState, why: string, now: number) {
  if (run.find && !run.find.ended) { run.find.ended = why; run.find.endedAt = now; }
}

/** One step of research. Returns what it did ('' when there is nothing to do). */
export async function researchStep(tenantId = currentTenantId(), now = Date.now()): Promise<string> {
  if (busy.has(tenantId)) return '';
  const s = settings(tenantId);
  const run = runState(tenantId);
  const today = sastDay(now);
  if (run.day !== today) { Object.assign(run, { day: today, researched: 0, kept: 0, done: false, dry: 0, posted: false }); saveRun(tenantId); }
  const stop = researchBlocked(tenantId, now);
  const ended = run.researched > 0 && !run.posted && (run.done || /spent|Done/.test(stop));
  if (stop) { if (ended) await finishDay(tenantId, now, /spent/.test(stop) ? 'budget reached' : ''); run.doing = ''; return ''; }
  // "Find 5 now" has its own limit, so a click never costs more than it said.
  if (run.extra > 0 && run.stopAt !== undefined && spend(tenantId, now).usd >= run.stopAt) {
    endFind(run, `it reached the $${((run.find?.asked || 5) * ASKED_USD).toFixed(2)} limit for one search`, now);
    Object.assign(run, { extra: 0, looks: 0, stopAt: undefined, dry: 0, doing: '' }); saveRun(tenantId);
    return 'the limit for this search';
  }
  const extra = run.extra > 0;
  const r = room(tenantId, now);
  if (!extra && run.researched >= s.perDay) { run.done = true; saveRun(tenantId); await finishDay(tenantId, now); return 'done'; }
  busy.add(tenantId);
  try {
    let list = pool(tenantId).filter((x) => (x.from === 'ideal' || x.sign) && !blockedReason(x, tenantId));
    if (!list.length) list = idealCandidates(tenantId);
    if (!list.length) {
      const left = extra ? r.month : r.today;
      if (run.dry >= 3 || left < DISCOVER_USD) {
        // Nobody new after a few different searches: enough for now (each one costs).
        if (run.dry >= 3) run.lastFind = `Nobody new in three different searches. ${run.lastFind || ''}`.trim();
        if (extra) endFind(run, run.dry >= 3 ? 'three different searches found nobody new' : 'this month\'s budget is spent', now);
        if (extra) { run.extra = 0; run.looks = 0; } else { run.done = true; await finishDay(tenantId, now, run.dry >= 3 ? 'no more new names found' : 'budget reached'); }
        run.dry = 0; run.doing = ''; saveRun(tenantId);
        return 'nobody new';
      }
      run.doing = 'Looking for new companies'; saveRun(tenantId);
      const found = await discover(run.angle, tenantId);
      run.angle++;
      run.dry = found.length ? 0 : run.dry + 1;
      if (extra && run.find && run.lastFind) run.find.searches = [...(run.find.searches || []), run.lastFind].slice(-12);
      savePool(found, tenantId);
      run.doing = ''; run.lastError = ''; saveRun(tenantId);
      return `found ${found.length}`;
    }
    const cand: Candidate = list[0];
    savePool(list.slice(1).filter((x) => x.from === 'research'), tenantId);
    run.doing = `Reading about ${cand.name}`; saveRun(tenantId);
    const out = await research(cand, tenantId);
    countCompany(tenantId);
    run.researched++;
    run.dry = 0;
    const good = Boolean(out.company && writable(out.company, s));
    if (extra) {
      run.looks = (run.looks ?? run.extra) - 1;
      if (good) run.extra--;
      // Counted, so the search can say what it found and why the rest were not good enough.
      const t = run.find;
      if (t) {
        t.looked++;
        if (!out.company) t.left[shortWhy(out.why)] = (t.left[shortWhy(out.why)] || 0) + 1;
        else if (good) t.good++;
        else if (out.company.score < s.minScore) { t.low++; if (!out.company.facts.some((f) => f.sign)) t.noSign++; }
        else t.noAddress++;
        const said = !out.company ? out.why : good || out.company.score < s.minScore ? out.company.scoreWhy : 'good, but no email address on its own pages';
        t.seen = [...(t.seen || []), { name: out.company?.name || cand.name, score: out.company?.score || 0, why: said.slice(0, 200), good }].slice(-40);
      }
      if (run.extra <= 0) endFind(run, `it found all ${t?.asked || 'it was asked for'}`, now);
      else if (run.looks <= 0) endFind(run, `it looked at ${t?.looked || 'the most'} companies, the most for one search`, now);
      if (run.looks <= 0 || run.extra <= 0) { run.extra = 0; run.looks = 0; }
    }
    if (out.company) {
      out.company.foundAt = now;
      if (extra && good) out.company.listedOn = today;
      saveCompany(out.company, tenantId);
      if (good) run.kept++;
    } else {
      // Looked at and not for us: kept, so it is not found again tomorrow.
      saveCompany({ ...nothing(cand, out.why) }, tenantId);
    }
    run.doing = ''; run.lastError = ''; saveRun(tenantId);
    return !out.company ? `left out ${cand.name}: ${out.why}` : good ? `kept ${out.company.name}` : `not good enough: ${out.company.name}`;
  } catch (e) {
    run.doing = '';
    run.lastError = safeReason((e as Error).message);
    run.lastErrorAt = now;
    // An error is never a loop: three in a row end the day (and any extra ones).
    run.dry++;
    if (run.dry >= 3) { if (run.extra > 0) endFind(run, `it stopped on an error: ${run.lastError}`, now); run.done = true; run.extra = 0; run.looks = 0; run.dry = 0; }
    saveRun(tenantId);
    log('system', 'error', `B2B research stopped on an error: ${run.lastError}`);
    return '';
  } finally {
    busy.delete(tenantId);
  }
}

const nothing = (c: Candidate, why: string): Company => ({
  id: `co_${c.domain.replace(/[^a-z0-9]/g, '_')}`.slice(0, 80), name: c.name, domain: c.domain, website: c.website, what: '', sector: '', city: '', province: '', size: '', employees: null, facts: [], fit: [], concerns: why, service: '', magnetId: '', like: [],
  contact: { name: '', role: '', email: '', phone: '', source: '' }, score: 0, scoreWhy: why, stage: 'rejected', from: c.from, foundAt: Date.now(), listedOn: '', decidedBy: 'Thuso', consent: 'none', notes: '', said: {}, summary: '', nurtured: 0, thread: [], updatedAt: Date.now(),
});

/** The best of today's go on the list, and to the B2B channel. Yesterday's unanswered ones stay on the page. */
export async function finishDay(tenantId = currentTenantId(), now = Date.now(), note = ''): Promise<number> {
  const run = runState(tenantId);
  if (run.posted) return 0;
  const s = settings(tenantId);
  const today = sastDay(now);
  const best = companies(tenantId).filter((c) => c.stage === 'found' && sastDay(c.foundAt) === today && writable(c, s)).sort((a, b) => b.score - a.score || Number(Boolean(b.contact.email)) - Number(Boolean(a.contact.email))).slice(0, s.showPerDay);
  for (const c of best) { c.listedOn = today; saveCompany(c, tenantId); }
  run.posted = true;
  saveRun(tenantId);
  const sp = spend(tenantId, now);
  log('system', 'info', `B2B: looked at ${run.researched} companies today; ${best.length} on the list${note ? ` (${note})` : ''}.`);
  // Asked about in Discord at the hour in Settings, with their emails written: not a list here as well.
  if ((best.length || note) && !askReady(s)) await postList(best, { found: run.researched, spent: sp.usd, budget: s.budgetUsd, note }, tenantId);
  return best.length;
}

/** "Find 5 now": this many good ones on top of the daily ones (they go straight on the list), looking at six times as many at most. */
export function findNow(n: number, tenantId = currentTenantId(), now = Date.now()): { ok: boolean; detail: string } {
  const run = runState(tenantId);
  const before = run.extra;
  run.extra = Math.max(1, Math.min(20, Math.round(n) || 5));
  const stop = researchBlocked(tenantId, now);
  if (stop) { run.extra = before; saveRun(tenantId); return { ok: false, detail: stop }; }
  run.looks = Math.min(60, run.extra * 6);
  const most = run.extra * ASKED_USD;
  run.stopAt = spend(tenantId, now).usd + most;
  run.dry = 0;
  run.find = { asked: run.extra, started: now, looked: 0, good: 0, low: 0, noSign: 0, noAddress: 0, left: {} };
  saveRun(tenantId);
  return { ok: true, detail: `Looking for ${run.extra} good ones now, in up to ${run.looks} companies, for about $${most.toFixed(2)} at most. They appear here one by one.` };
}

/* ── The outreach mailbox ─────────────────────────────────────────────────── */

const FREE = /(^|\.)(gmail|googlemail|outlook|hotmail|live|yahoo|icloud|me|webmail|mweb|telkomsa|vodamail|absamail)\./;

/** A subject without its "RE:", "FW:" and "[External]" in front, to compare with ours. */
export function topicOf(subject: string): string {
  let t = String(subject || '').toLowerCase().replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 8; i++) {
    const next = t.replace(/^(\[[^\]]{1,30}\]|\((external|ext)\)|(re|fw|fwd|aw|tr|wg|sv|vs|antw)\s*(\[\d+\])?\s*:)\s*/i, '');
    if (next === t) break;
    t = next;
  }
  return t;
}

/** Whose answer is this: the one it replies to, the same address, a colleague at the same company, or (from
 *  anywhere, for someone our email was forwarded to) our own subject, when only one company had it. */
export function companyFor(o: { from: string; refs: string[]; subject?: string }, tenantId = currentTenantId()): Company | null {
  const asked = companies(tenantId).filter((c) => c.contactedAt);
  const from = o.from.toLowerCase();
  const domain = domainOf(from.split('@')[1]);
  const topic = topicOf(o.subject || '');
  const bySubject = topic.length >= 12 ? asked.filter((c) => c.thread.some((m) => m.who === 'us' && m.status === 'sent' && topicOf(m.subject) === topic)) : [];
  return asked.find((c) => c.thread.some((m) => m.messageId && o.refs.includes(m.messageId)))
    || asked.find((c) => c.contact.email === from || c.second?.first.email === from)
    || (domain && !FREE.test(`${domain}.`) ? asked.find((c) => c.domain === domain) : undefined)
    || (bySubject.length === 1 ? bySubject[0] : null);
}

const mailBusy = new Set<string>();

/** Reads new mail in the outreach mailbox (never the Admissions one). The first look only notes where it is. */
export async function readMailbox(tenantId = currentTenantId(), now = Date.now()): Promise<number> {
  const s = settings(tenantId);
  const st = runState(tenantId).mail;
  const host = s.imapHost || derivedHost(s.smtpHost);
  if (!host || !s.smtpUser || !s.smtpPass || mailBusy.has(tenantId) || !companies(tenantId).some((c) => c.contactedAt)) return 0;
  mailBusy.add(tenantId);
  const client = new ImapFlow({ host, port: 993, secure: true, auth: { user: s.smtpUser, pass: /gmail|google/i.test(host) ? s.smtpPass.replace(/\s+/g, '') : s.smtpPass }, logger: false, socketTimeout: 30_000, greetingTimeout: 15_000 });
  let n = 0;
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX', { readOnly: true });
    try {
      const box = client.mailbox && typeof client.mailbox === 'object' ? client.mailbox : null;
      const validity = String(box?.uidValidity ?? '');
      const next = Number(box?.uidNext ?? 1);
      if (!st.lastUid || st.uidValidity !== validity) { st.uidValidity = validity; st.lastUid = Math.max(0, next - 1); }
      else if (next - 1 > st.lastUid) {
        for await (const msg of client.fetch(`${st.lastUid + 1}:${Math.min(next - 1, st.lastUid + 20)}`, { uid: true, source: true }, { uid: true })) {
          if (!msg.uid || msg.uid <= st.lastUid) continue;
          st.lastUid = msg.uid;
          if (!msg.source) continue;
          const mail = await simpleParser(msg.source);
          const from = (mail.from?.value?.[0]?.address || '').toLowerCase();
          if (!from || from === s.smtpUser.toLowerCase()) continue;
          const body = mail.text || (typeof mail.html === 'string' ? mail.html.replace(/<[^>]+>/g, ' ') : '');
          if (isAutomatic(mail)) {
            // Our email came back: they were never reached.
            if (/mailer-daemon|postmaster/i.test(from) && /undeliver|failure|failed|not found|does ?n.t exist|550|5\.1\.1/i.test(`${mail.subject} ${body.slice(0, 2000)}`)) {
              const gone = companies(tenantId).find((c) => c.stage === 'contacted' && c.contact.email && body.toLowerCase().includes(c.contact.email));
              if (gone) bounced(gone);
            }
            continue;
          }
          const refs = [mail.inReplyTo, ...(Array.isArray(mail.references) ? mail.references : mail.references ? [mail.references] : [])].filter((x): x is string => Boolean(x));
          const c = companyFor({ from, refs, subject: String(mail.subject || '') }, tenantId);
          const text = replyText(body);
          if (!c || !text) continue;
          await handleReply(c, { text, subject: String(mail.subject || '').slice(0, 160), from, name: mail.from?.value?.[0]?.name || '', messageId: mail.messageId, at: mail.date?.getTime() }, tenantId);
          n++;
        }
      }
    } finally { lock.release(); }
    await client.logout().catch(() => {});
    st.lastError = '';
  } catch (e) {
    st.lastError = safeReason((e as Error & { responseText?: string }).responseText || (e as Error).message);
    try { client.close(); } catch { /* already closed */ }
  } finally {
    st.lastCheck = now;
    saveRun(tenantId);
    mailBusy.delete(tenantId);
  }
  return n;
}

/* ── A break ──────────────────────────────────────────────────────────────── */

/** The first day of a break (Settings): the team is told once in Discord, and first emails not sent yet are let go,
 *  to be written again (and OK'd again) after it, so nothing written in December goes out in January. */
export async function startBreak(tenantId = currentTenantId(), now = Date.now()): Promise<number> {
  const s = settings(tenantId);
  const run = runState(tenantId);
  if (!closedOn(now, tenantId) || run.breakTold === s.closedFrom) return 0;
  run.breakTold = s.closedFrom;
  saveRun(tenantId);
  let n = 0;
  for (const c of companies(tenantId)) {
    const unsent = c.thread.filter((m) => m.kind === 'first' && (m.status === 'draft' || m.status === 'ready'));
    if (!unsent.length) continue;
    c.thread = c.thread.filter((m) => !unsent.includes(m));
    saveCompany(c, tenantId);
    n++;
  }
  const until = s.openOn ? ` until ${dayName(s.openOn)}` : '';
  log('system', 'info', `B2B: closed for the break${until}.${n ? ` ${n} first ${n === 1 ? 'email' : 'emails'} not sent yet will be written again after it.` : ''}`);
  await postNote(`B2B is closed for the break from today${until}: no research, no first emails, no second person, no call list. Anyone who writes to us still gets an answer.${n ? ` ${n} first ${n === 1 ? 'email' : 'emails'} not sent yet will be written again after the break, and asked about here then.` : ''}`, tenantId).catch(() => null);
  return n;
}

/* ── The pump ─────────────────────────────────────────────────────────────── */

const last = new Map<string, { research: number; draft: number; send: number; mail: number; warm: number; calls?: number; watch?: number; ask?: number; cal?: number; booked?: number; second?: number }>();

/** Called every few seconds by the always-on pump; does nothing until someone switched something on. */
export async function pumpOutbound(tenantId = currentTenantId(), now = Date.now()): Promise<void> {
  const t = last.get(tenantId) || { research: 0, draft: 0, send: 0, mail: 0, warm: 0 };
  last.set(tenantId, t);
  const s = settings(tenantId);
  const run = runState(tenantId);
  if (s.closedFrom && run.breakTold !== s.closedFrom) await startBreak(tenantId, now).catch(() => 0);
  if ((s.researchOn || run.extra > 0) && now - t.research >= 10_000) { t.research = now; void researchStep(tenantId, now).catch(() => { /* on the page */ }); }
  if (now - t.draft >= 8_000) { t.draft = now; void draftNext(tenantId).catch(() => null); }
  // No answer from the first person: one other person at the company, found and written to (a step at a time).
  if (s.secondAfterDays && now - (t.second || 0) >= 20_000) { t.second = now; void secondStep(tenantId, now).catch(() => ''); }
  if (s.sendingOn && now - t.send >= 60_000) { t.send = now; await pumpSend(tenantId, now).catch(() => 0); }
  // Someone asked may answer long after sending was switched off.
  if (now - t.mail >= 60_000) { t.mail = now; await readMailbox(tenantId, now).catch(() => 0); }
  if (s.sendingOn && now - t.warm >= 3_600_000) { t.warm = now; await keepWarm(tenantId, now).catch(() => 0); }
  // No answer to the one email: the companies to call, in the B2B channel each weekday morning.
  if (now - (t.calls || 0) >= 300_000) { t.calls = now; await postCalls(tenantId, now).catch(() => 0); }
  // The day's first emails, asked about in the B2B channel with lists to tick (each weekday from the hour in Settings).
  if (now - (t.ask || 0) >= 60_000) { t.ask = now; await postAsk(tenantId, now).catch(() => 0); }
  // Calls booked: found in the team's calendars, cheered with everything for the call, and asked about after it.
  if ((s.calendars || s.calendlyToken) && now - (t.cal || 0) >= 600_000) { t.cal = now; await checkCalendars(tenantId, now).catch(() => 0); }
  if (now - (t.booked || 0) >= 60_000) { t.booked = now; await pumpBooked(tenantId, now).catch(() => 0); }
  // The team's own companies: one weekly look at a time, after the day's research; what was new, once a day.
  if (s.watchOn && now - (t.watch || 0) >= 15_000) { t.watch = now; void watchStep(tenantId, now).then(() => postWatch(tenantId, now)).catch(() => 0); }
}
