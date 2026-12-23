import type { NurtureStats } from './types';
import { tenantDoc } from '@/lib/engine/tenantDoc';
import { getState } from '@/lib/engine/store';
import { listRecords } from '@/lib/data/records';
import { LEADS_SOURCE_ID, rowTime } from '@/lib/data/sources';
import type { DataRecord } from '@/lib/types';
import { currentTenantId } from '@/lib/auth/tenantContext';
import { meta } from './store';
import { discordWebhook, isDiscordHook } from './qualify';
import { UNKNOWN_CHANNEL, leadChannel } from './channel';
import { KINDS, SERVER_KEYS, fixedProblems, unreached, openProblems, safeReason, type Problem } from '@/lib/engine/problems';
import { silentWhatsApps, whatsappDay } from './whatsapp';
import { noUsableNumber, numberToCall } from './askNumber';
import { getAcademyContext, getTenantIntegrations } from '@/lib/auth/accounts';

/* The Admissions daily report, in the team's Discord channel.
 *
 * Every weekday at 17:00 (South African time) Thuso posts what happened in
 * nurturing since its previous report, in numbers, three to a row: new leads
 * (and where they came from; someone who enquired earlier and was only now
 * given to Thuso is counted on their own, not as new), qualified and replied;
 * emails, WhatsApps and unsubscribes; opens, clicks, quizzes and videos; and
 * where things stand now. No names: they are in the dialer. Whatever is
 * broken comes first, in red: who it stops, since when and what to do. No report on Saturday or Sunday, so Monday's covers Friday 17:00
 * to Monday 17:00. If the server is down at 17:00, the report goes when it is
 * back. Counters (emails, opens, clicks...) are compared with a snapshot taken
 * at the previous report; everything else is read from the leads' own dates. */

const SAST_MS = 2 * 3_600_000; // South Africa: UTC+2 all year
export const REPORT_HOUR = 17;

type ReportState = { lastAt: number; stats: NurtureStats | null; /** Where the last report began. */ prevAt?: number };
const reportDoc = tenantDoc<ReportState>('nurture-report', () => ({ lastAt: 0, stats: null }));

const isWeekday = (t: number) => { const d = new Date(t + SAST_MS).getUTCDay(); return d !== 0 && d !== 6; };

/** The most recent weekday 17:00 (South African time) at or before `now`. */
export function lastReportSlot(now = Date.now()): number {
  const d = new Date(now + SAST_MS);
  let slot = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), REPORT_HOUR) - SAST_MS;
  for (let i = 0; i < 9; i++) {
    if (slot <= now && isWeekday(slot)) return slot;
    slot -= 86_400_000;
  }
  return slot;
}

const when = (t: number) => new Date(t).toLocaleString('en-ZA', { timeZone: 'Africa/Johannesburg', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
const day = (t: number) => new Date(t).toLocaleDateString('en-ZA', { timeZone: 'Africa/Johannesburg', weekday: 'short', day: 'numeric', month: 'short' });
const stamp = (v: string | undefined) => { if (!v) return NaN; const n = Number(v); return Number.isFinite(n) && n > 1e11 ? n : Date.parse(v); };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export interface NurtureReport {
  title: string; description: string;
  fields: { name: string; value: string; inline?: boolean; tone?: 'bad' | 'warn' }[];
  /** What is broken now, in a line each (the report is red, and says it in the notification). */
  critical?: string[];
}

const DAY_MS = 86_400_000;

/** When a lead first enquired, as far as anything says: the form's own time, when the dialer (or Thuso) first had them. */
export function enquiredAt(r: Pick<DataRecord, 'fields' | 'firstSeenAt'>): number {
  const f = r.fields;
  const said = [rowTime(f), Date.parse(f.agent_dialer_first_seen || f.dialer_first_seen || ''), Date.parse(f.received_at || '')];
  return Math.min(r.firstSeenAt, ...said.filter((t) => Number.isFinite(t) && t > 1e12));
}

/** Who came to Thuso in a window: people who had just enquired, and older ones it was only now given
 *  (moved to a nurturing stage by the team, or rows a list already had). Never a sheet's old rows imported quietly. */
export function cameIn(recs: DataRecord[], from: number, to: number): { fresh: DataRecord[]; older: DataRecord[] } {
  const inWindow = (t: number) => Number.isFinite(t) && t > from && t <= to;
  const fresh: DataRecord[] = [];
  const older: DataRecord[] = [];
  for (const r of recs) {
    if (r.fields.preview === 'yes') continue;
    if (inWindow(r.firstSeenAt) && r.fields.imported_quietly !== 'yes') (r.firstSeenAt - enquiredAt(r) < DAY_MS ? fresh : older).push(r);
    else if (inWindow(Date.parse(r.fields.back_for_nurturing_at || ''))) older.push(r);
  }
  return { fresh, older };
}

/** "Instagram ads 35 · Facebook ads 12 · 3 other", the most first; the ones nobody recorded count as "not recorded". */
export function bySource(recs: DataRecord[], top = 3): string {
  const n = new Map<string, number>();
  for (const r of recs) { const c = leadChannel(r.fields); n.set(c, (n.get(c) || 0) + 1); }
  const lines = [...n].sort((x, y) => Number(x[0] === UNKNOWN_CHANNEL) - Number(y[0] === UNKNOWN_CHANNEL) || y[1] - x[1]);
  const rest = lines.slice(top).reduce((t, [, k]) => t + k, 0);
  return [...lines.slice(0, top).map(([c, k]) => `${c === UNKNOWN_CHANNEL ? 'not recorded' : c} ${k}`), ...(rest ? [`${rest} other`] : [])].join(' · ');
}

/** New leads, in numbers: how many, from where, and the older ones the team gave Thuso. */
function leadFields(recs: DataRecord[], from: number, to: number): NurtureReport['fields'] {
  const { fresh, older } = cameIn(recs, from, to);
  const value = [`**${fresh.length}**`, fresh.length ? bySource(fresh) : '', older.length ? `+ ${older.length} older, given to Thuso` : ''];
  return [{ name: '🆕 New leads', value: value.filter(Boolean).join('\n'), inline: true }];
}

/** Qualified leads in numbers: how many said yes, how many reached 8 points. Their names are in the dialer. */
function qualifiedField(list: DataRecord[]): NurtureReport['fields'][number] {
  const yes = list.filter((r) => r.fields.qualified_reason && r.fields.qualified_reason !== 'hot').length;
  const hot = list.length - yes;
  const detail = [yes ? `${yes} said yes` : '', hot ? `${hot} at 8 points` : ''].filter(Boolean).join(' · ');
  return { name: '🔥 Qualified', value: `**${list.length}**${detail ? `\n${detail}` : ''}`, inline: true };
}

/** As many whole lines as Discord takes in one box (1024 characters), then how many are left out. */
export function fitLines(lines: string[], max = 1024): string {
  const out: string[] = [];
  let size = 0;
  for (const [i, line] of lines.entries()) {
    const more = `…and ${lines.length - i} more`;
    const last = i === lines.length - 1;
    if (size + line.length + (last ? 0 : more.length + 1) > max) { out.push(more); break; }
    out.push(line);
    size += line.length + 1;
  }
  return out.join('\n');
}

const names = (list: string[], max = 8) => `${list.slice(0, max).join(', ')}${list.length > max ? ` and ${list.length - max} more` : ''}`;
const sentence = (t: string) => (/[.!?]$/.test(t) ? t : `${t}.`);

/** What is broken now (one red box each), and what is worth a look. */
function problemFields(recs: DataRecord[], from: number, to: number, wa: ReturnType<typeof whatsappDay>): { fields: NurtureReport['fields']; critical: string[] } {
  const inWindow = (t: number) => Number.isFinite(t) && t > from && t <= to;
  const open = openProblems(undefined, to);
  const fields: NurtureReport['fields'] = [];
  const critical: string[] = [];
  const box = (what: string, lines: string[]) => { critical.push(what); fields.push({ name: `🚨 CRITICAL: ${what}`, value: lines.filter(Boolean).join('\n').slice(0, 1024), tone: 'bad' }); };

  // The server struggling (its storage, CPU or memory, or everything at once): the services that fail now are probably not their accounts.
  const server = open.some((p) => SERVER_KEYS.has(p.key));
  for (const p of open.filter((x) => x.critical)) {
    const failed = p.key === 'whatsapp' ? wa.failed.map((x) => x.name) : p.people;
    box(KINDS[p.key].what, [
      `Since **${when(p.firstAt)}**${p.times > 1 && !SERVER_KEYS.has(p.key) ? ` (failed ${p.times} times, last ${when(p.lastAt)})` : ''}.`,
      `Why: ${sentence(p.why)}`,
      failed.length ? `Could not be sent to: ${names(failed)}.` : '',
      p.key === 'whatsapp' && wa.waiting ? `${plural(wa.waiting, 'lead is', 'leads are')} waiting for one.` : '',
      server && unreached(p) ? 'Probably the server, not the account: see the server above first.' : '',
      `What to do: ${KINDS[p.key].fix}`,
    ]);
  }
  // Someone said yes, and the sales team does not have them.
  const failed = recs.filter((r) => r.fields.qualified === 'yes' && r.fields.opted_out !== 'yes' && r.fields.dialer_in !== 'yes' && /^failed/.test(r.fields.dialer_status || '') && stamp(r.fields.qualified_at) > to - 14 * DAY_MS);
  // Refused for a number that is not a full one: nobody can call them, so it is not "call them now". Thuso asks them.
  // Told once, not every day: on the day Thuso emailed them for it (their lead card said so already when they
  // qualified), or, with no email address to ask, on the day they qualified.
  const noNumber = failed.filter((r) => noUsableNumber(r.fields) && inWindow(stamp(r.email ? r.fields.number_asked_at : r.fields.qualified_at)));
  const lost = failed.filter((r) => !noUsableNumber(r.fields));
  if (lost.length) box(`${plural(lost.length, 'qualified lead')} not in the dialer`, [
    names(lost.map((r) => `${r.name.slice(0, 60)}${r.phone ? ` (${r.phone})` : ''}`)) + '.',
    `Why: ${sentence(safeReason((lost[0].fields.dialer_status || '').replace(/^failed: ?/, '')))}`,
    'What to do: call them now. Thuso tries the dialer again every 30 minutes.',
  ]);

  const look: string[] = [];
  if (noNumber.length) {
    const asked = noNumber.filter((r) => r.email);
    const noEmail = noNumber.filter((r) => !r.email);
    const them = (n: number, all: number) => (n === all ? (n === 1 ? 'them' : 'them all') : String(n));
    look.push([
      `• ${plural(noNumber.length, 'qualified lead')} the dialer cannot take: no full cellphone number (${names(noNumber.map((r) => `${r.name.slice(0, 60)}, ${numberToCall(r) || 'none'}`), 5)}).`,
      asked.length ? `Thuso emailed ${them(asked.length, noNumber.length)} for their number; when they reply with it, they go to the dialer by themselves.` : '',
      noEmail.length ? `${names(noEmail.map((r) => r.name.slice(0, 60)), 5)}: no email address either, so only their form can tell you; if you find a number, add them in the dialer.` : '',
    ].filter(Boolean).join(' '));
  }
  const line = (p: Problem) => `• ${KINDS[p.key].what}, since ${when(p.firstAt)}: ${sentence(p.why)}${p.people.length ? ` (${names(p.people, 5)})` : ''} ${KINDS[p.key].fix}`;
  for (const p of open.filter((x) => !x.critical)) look.push(line(p));
  if (wa.failed.length && !open.some((p) => p.key === 'whatsapp')) look.push(`• WhatsApp could not be sent to ${names(wa.failed.map((x) => x.name))}: ${sentence(wa.failed[0].why)}`);
  if (wa.unsure && !open.some((p) => p.key === 'whatsapp')) look.push(`• ${plural(wa.unsure, 'WhatsApp')} ManyChat did not confirm: they may not have arrived.`);
  const silent = silentWhatsApps(to);
  if (silent) look.push(`• Nobody tapped or answered any of the last ${silent} WhatsApps. ManyChat takes a message even when WhatsApp does not deliver it: open one in ManyChat → Live Chat and see if it arrived.`);
  const mails = getState().inbox.filter((m) => m.error && inWindow(m.ts) && /admissions/i.test(m.dept || ''));
  if (mails.length) look.push(`• ${plural(mails.length, 'email')} could not be sent: ${names([...new Set(mails.map((m) => m.toName || 'someone'))], 6)}. Why: ${sentence(safeReason(mails[0].error || ''))}`);
  for (const p of fixedProblems(from, to)) look.push(`• ${KINDS[p.key].was} from ${when(p.firstAt)} to ${when(p.fixedAt || p.lastAt)}. Working again. (${p.why})`);
  if (look.length) fields.push({ name: '⚠️ Worth a look', value: fitLines(look.map((l) => l.slice(0, 480))), tone: 'warn' });
  return { fields, critical };
}

/** What happened in nurturing between `from` and `to`, as Discord embed fields. */
export function buildNurtureReport(from: number, to: number, base: NurtureStats | null): NurtureReport {
  const recs = listRecords(LEADS_SOURCE_ID).filter((r) => r.fields.preview !== 'yes');
  const inWindow = (t: number) => Number.isFinite(t) && t > from && t <= to;

  const emailed = recs.filter((r) => inWindow(stamp(r.fields.nurture_delivered_at))).length;
  const wa = whatsappDay(from, to, undefined, to);
  const problems = problemFields(recs, from, to, wa);
  const replied = recs.filter((r) => inWindow(stamp(r.fields.replied_at_ms)));
  const quizzes = recs.filter((r) => inWindow(stamp(r.fields.fit_at))).length;
  const qualified = recs.filter((r) => inWindow(stamp(r.fields.qualified_at)));
  const stopped = recs.filter((r) => inWindow(stamp(r.fields.opted_out_at))).length;

  const cur = meta().stats;
  const diff = (k: keyof NurtureStats) => Math.max(0, (cur[k] || 0) - (base?.[k] || 0));
  // Only emails that really left the server (previews kept while sending was off do not count).
  const sent = diff('delivered');

  // Being nurtured: the leads Thuso is working (emailed or engaged, or just in from the dialer). Old rows the dialer
  // holds for Thuso that nobody messaged are waiting, not being nurtured. (8 points qualifies a lead at once, so
  // nobody is hot and still here.)
  const here = recs.filter((r) => r.fields.opted_out !== 'yes' && r.fields.dialer_left !== 'yes' && r.fields.qualified !== 'yes');
  const started = (r: DataRecord) => Number(r.fields.nurture_count || 0) > 0 || Number(r.fields.engagement_score || 0) > 0;
  const nurturing = here.filter((r) => started(r) || (r.fields.dialer_row_id && r.fields.imported_quietly !== 'yes'));
  const waitingOld = here.filter((r) => !started(r) && r.fields.dialer_row_id && r.fields.imported_quietly === 'yes').length;
  const warm = nurturing.filter((r) => r.fields.engagement === 'warm').length;
  const st = getState();
  const waiting = (st.pendingOutreach || []).filter((p) => p.status === 'pending' && /^admissions\b/i.test(p.workflowName || '')).length;

  // Numbers only, three to a row: who came, what went out, what they did. Names are in the dialer and in Thuso.
  const waValue = [`**${wa.accepted}**`, wa.failed.length ? `${wa.failed.length} failed` : '', wa.unsure ? `${wa.unsure} not confirmed` : '', wa.pausedUntil ? `paused until ${when(wa.pausedUntil)}` : ''].filter(Boolean);
  const fields: NurtureReport['fields'] = [
    ...problems.fields,
    // Who came, and who is ready.
    ...leadFields(recs, from, to),
    qualifiedField(qualified),
    { name: '💬 Replied', value: `**${replied.length}**`, inline: true },
    // What went out. ManyChat only says it took a WhatsApp, not that it arrived.
    { name: '✉️ Emails sent', value: `**${sent}**${emailed ? `\nto ${plural(emailed, 'lead')}` : ''}`, inline: true },
    { name: '📱 WhatsApps', value: wa.on || waValue.length > 1 || wa.accepted ? waValue.join('\n') : 'off', inline: true, ...(wa.failed.length ? { tone: 'bad' as const } : {}) },
    { name: '🚫 Unsubscribed', value: `**${stopped}**`, inline: true },
    // What they did.
    { name: '👀 Opened', value: `**${diff('opens')}**`, inline: true },
    { name: '🔗 Clicked', value: `**${diff('clicks')}**`, inline: true },
    { name: '🧭 Quizzes · 🎬 Videos', value: `**${Math.max(quizzes, diff('quizzes'))}** · **${diff('videoViews')}**`, inline: true },
    { name: '📍 Right now, all leads', value: [`**${nurturing.length}** being nurtured`, `**${warm}** warming up`, waiting ? `**${waiting}** waiting for your approval` : '', waitingOld ? `${plural(waitingOld, 'old row')} not messaged` : ''].filter(Boolean).join(' · ') },
  ];

  return {
    title: `${problems.critical.length ? '🚨' : '📊'} Admissions · ${day(to)}`,
    description: `${getAcademyContext().academyName} · ${when(from)} to ${when(to)}`,
    fields,
    ...(problems.critical.length ? { critical: problems.critical } : {}),
  };
}

/** Discord takes 6000 characters in one card and refuses the whole of it above that: the long lists give way, the
 *  critical boxes never do. */
export function fitCard(report: NurtureReport, max = 5800): { name: string; value: string; inline?: boolean }[] {
  const fields = report.fields.map((f) => ({ ...f, name: f.name.slice(0, 256), value: f.value.slice(0, 1024) }));
  const size = () => report.title.length + report.description.length + fields.reduce((n, f) => n + f.name.length + f.value.length, 0);
  for (let over = size() - max; over > 0; over = size() - max) {
    const longest = fields.filter((f) => f.tone !== 'bad').sort((a, b) => b.value.length - a.value.length)[0];
    if (!longest || longest.value.length < 80) break;
    const lines = longest.value.split('\n');
    const shorter = lines.length > 1 ? fitLines(lines, Math.max(60, longest.value.length - over)) : longest.value.slice(0, Math.max(60, longest.value.length - over - 1));
    if (shorter.length >= longest.value.length) break;
    longest.value = shorter;
  }
  return fields.slice(0, 25).map(({ name, value, inline }) => ({ name, value, ...(inline ? { inline } : {}) }));
}

async function post(webhook: string, report: NurtureReport, preview: boolean): Promise<{ ok: boolean; error?: string }> {
  if (!isDiscordHook(webhook)) return { ok: false, error: 'Connect Discord first (Channels & API → Qualified leads).' };
  try {
    const res = await fetch(`${webhook}?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'Thuso',
        content: preview ? '🧪 A preview of the daily report (the real one posts every weekday at 17:00).' : report.critical?.length ? `🚨 **Critical:** ${report.critical.join('; ')}.`.slice(0, 1900) : undefined,
        allowed_mentions: { parse: [] },
        embeds: [{ title: report.title, description: report.description, color: report.critical?.length ? 0xd92d20 : 0x0a1733, fields: fitCard(report), timestamp: new Date().toISOString() }],
      }),
      signal: AbortSignal.timeout(10000),
    });
    return res.ok ? { ok: true } : { ok: false, error: `Discord answered HTTP ${res.status}.` };
  } catch (e) {
    return { ok: false, error: `Discord could not be reached: ${(e as Error).message}` };
  }
}

/** The daily report posts unless it was switched off (Channels & API → Qualified leads). */
export function reportSwitchedOn(tenantId = currentTenantId()): boolean {
  return getTenantIntegrations(tenantId).handoff?.reportOn !== false;
}

/** Called once a minute by the always-on pump: posts the report when a weekday's 17:00 has come. */
export async function maybeSendNurtureReport(tenantId = currentTenantId(), now = Date.now()): Promise<boolean> {
  const st = reportDoc.get(tenantId);
  const slot = lastReportSlot(now);
  // First time: start counting from the most recent slot (no report for the past).
  if (!st.lastAt) { reportDoc.set({ lastAt: slot, stats: { ...meta(tenantId).stats } }, tenantId); return false; }
  if (slot <= st.lastAt) return false;
  // Posting is a switch (Channels & API), on unless someone switched it off.
  const webhook = reportSwitchedOn(tenantId) ? discordWebhook(tenantId) : '';
  const report = buildNurtureReport(st.lastAt, now, st.stats);
  // Not posting (switched off, or no Discord): the window still moves on, so the first post is never a huge backlog.
  if (webhook) {
    const r = await post(webhook, report, false);
    if (!r.ok) { console.warn(`[thuso] daily report not posted: ${r.error}`); return false; }
  }
  reportDoc.set({ lastAt: now, stats: { ...meta(tenantId).stats }, prevAt: st.lastAt }, tenantId);
  return Boolean(webhook);
}

/** The report so far (since the last one), to look at in the app, and who came in during the one before, as counted
 *  now. Nothing is posted; the schedule does not move. */
export function previewNurtureReport(tenantId = currentTenantId(), now = Date.now()): { ok: true; detail: string; report: NurtureReport; last: NurtureReport | null } {
  const st = reportDoc.get(tenantId);
  const report = buildNurtureReport(st.lastAt || lastReportSlot(now), now, st.stats);
  // Only who came in: sends, opens and replies keep a lead's latest, so an earlier day cannot be counted again.
  const from = st.prevAt || (st.lastAt ? lastReportSlot(lastReportSlot(st.lastAt) - 1) : 0);
  const recs = listRecords(LEADS_SOURCE_ID);
  const last = st.lastAt && from < st.lastAt
    ? { title: 'Who came in during the last report', description: `From ${when(from)} to ${when(st.lastAt)}, counted again now.`, fields: leadFields(recs, from, st.lastAt) }
    : null;
  return { ok: true, detail: 'This is what the report says so far (nothing was posted).', report, last };
}

/** Post the report so far in Discord now (after checking the preview); the schedule does not move. */
export async function postNurtureReportNow(tenantId = currentTenantId()): Promise<{ ok: boolean; detail?: string; error?: string }> {
  const st = reportDoc.get(tenantId);
  const now = Date.now();
  const webhook = discordWebhook(tenantId);
  if (!webhook) return { ok: false, error: 'Connect Discord first (paste the webhook above and Save).' };
  const r = await post(webhook, buildNurtureReport(st.lastAt || lastReportSlot(now), now, st.stats), false);
  return r.ok ? { ok: true, detail: 'Posted in Discord.' } : { ok: false, error: r.error };
}
