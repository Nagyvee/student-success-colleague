import type { DataRecord } from '@/lib/types';
import { getRecord, setRecordField } from '@/lib/data/records';
import { getTenantIntegrations } from '@/lib/auth/accounts';
import { currentTenantId } from '@/lib/auth/tenantContext';
import { liveAllowed, sendingPaused } from '@/lib/email/pause';
import { log as storeLog } from '@/lib/engine/store';

/** Lead nurturing is Admissions' work: its activity shows on that floor. */
const log: typeof storeLog = (actor, level, text, extra = {}) => storeLog(actor, level, text, { dept: 'admissions', ...extra });
import { leadProgramme } from './programmes';
import { leadProfile } from './profile';
import { UNKNOWN_CHANNEL, leadChannel } from './channel';
import { noteJourney } from './journey';
import { BAD_NUMBER } from './askNumber';

/* A qualified lead goes to the people who close.
 *
 * Nurturing exists to get a lead to say yes. The moment they do (they tap
 * "Yes, I want to enrol" or "Call me", Thabo reads "I want to sign up" in a
 * reply) or their actions add up to 8 points, Thuso:
 *   1. marks them qualified on their record (and stops the marketing emails
 *      once they have said yes: a person takes it from here),
 *   2. posts a short "call now" card in the team's Discord channel (who, why,
 *      their points and words; its title opens them in the dialer),
 *   3. adds them to the dialer as a new lead, with a brief in the notes
 *      (where they came from, what they want, how they would pay, what they
 *      did), so whoever calls knows the story before they dial.
 * The dialer rings real people, so it waits for Live Outreach like every
 * message does; Discord only reaches the team. */

export type QualifyReason = 'enrol' | 'call' | 'offer' | 'ready' | 'hot';

export const QUALIFY_REASON: Record<QualifyReason, { said: string; urgency: string; now: boolean }> = {
  enrol: { said: 'tapped "Yes, I want to enrol"', urgency: 'Call immediately', now: true },
  call: { said: 'asked us to call them', urgency: 'Call immediately', now: true },
  offer: { said: 'wants the offer', urgency: 'Call immediately', now: true },
  ready: { said: 'replied that they want to sign up', urgency: 'Call immediately', now: true },
  hot: { said: 'is hot: 8+ points from opening, clicking, the quiz and their video', urgency: 'Call today', now: false },
};

export { leadChannel } from './channel';

export interface QualifyInput {
  reason: QualifyReason;
  /** The message or offer it came from ("Black Friday: half price"). */
  detail?: string;
  /** What the lead typed on the confirmation page, or a summary of their reply. */
  note?: string;
  /** "Today, afternoon". */
  bestTime?: string;
  /** A number they gave us now (when it differs from the sheet). */
  phone?: string;
  /** The agent run that qualified them keeps going (Thabo still finishes his reply). */
  keepRunId?: string;
}

/** The source a lead is added to the dialer with: never a guess. */
const sourceFor = (f: Record<string, string>) => { const c = leadChannel(f); return c === UNKNOWN_CHANNEL ? 'Thuso' : c; };

const clean = (v: string | undefined, max = 200) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, max);

/** The brief the caller reads before dialling. Facts from the record only. `headline` replaces the first line
 *  (a lead a person gave to someone has not said yes). */
export function leadBrief(rec: Pick<DataRecord, 'name' | 'email' | 'phone' | 'fields'>, q: QualifyInput, headline?: string): string {
  const f = rec.fields;
  const programme = leadProgramme(f) || clean(f.programme || f.interest, 60) || 'not chosen yet';
  const profile: Record<string, string> = { ...leadProfile(f), ...(f.funding_said ? { funding_said: f.funding_said } : {}), ...(f.monthly_budget ? { monthly_budget: f.monthly_budget } : {}) };
  const did: string[] = [];
  if (Number(f.nurture_opens || 0)) did.push(`opened ${f.nurture_opens} email${f.nurture_opens === '1' ? '' : 's'}`);
  if (f.fit_done === 'yes' || f.fit_track) did.push(`took the career-fit quiz${f.fit_track ? ` (${clean(f.fit_track, 40)}${f.fit_programme ? `, best fit ${clean(f.fit_programme, 40)}` : ''})` : ''}`);
  if (/video/i.test(f.nurture_seen || '')) did.push('watched their programme video');
  if (f.last_clicked) did.push(`last opened "${clean(f.last_clicked, 60)}"`);
  if (f.voucher_code) did.push(`holds voucher ${f.voucher_code}${f.voucher_value ? ` (${clean(f.voucher_value, 30)})` : ''}`);
  const lines = [
    headline || `Thuso qualified: ${rec.name} ${QUALIFY_REASON[q.reason].said}${q.detail ? ` (${clean(q.detail, 80)})` : ''}. ${QUALIFY_REASON[q.reason].urgency}.`,
    `Programme: ${programme}${f.track ? ` (${clean(f.track, 20)})` : ''}`,
    `Paying: ${profile.funding_said || 'not said'}${profile.pay_preference ? ` · prefers ${profile.pay_preference}` : ''}${profile.monthly_budget ? ` · budget: ${profile.monthly_budget}` : ''}`,
    `Source: ${leadChannel(f).replace(UNKNOWN_CHANNEL, 'not recorded')}${f.campaign_name ? ` · ${clean(f.campaign_name, 60)}` : ''}${f.ad_name ? ` · ${clean(f.ad_name, 60)}` : ''}`,
    `Engagement: ${f.engagement_score || '0'} points${did.length ? ` · ${did.join(', ')}` : ''}`,
    q.bestTime ? `Best time to call: ${clean(q.bestTime, 60)}` : '',
    // Many chat on one number and take calls on another: the one they gave is the one to ring.
    q.phone && q.phone !== rec.phone ? `Number to call: ${clean(q.phone, 30)} (they gave it${f.number_given_how && q.phone === f.callback_phone ? ` ${clean(f.number_given_how, 60)}` : ''}). On sign-up: ${rec.phone || 'none'}.` : '',
    q.note ? `They said: "${clean(q.note, 400)}"` : f.last_reply ? `Their last reply: "${clean(f.last_reply, 300)}"` : '',
  ];
  return lines.filter(Boolean).join('\n');
}

/* The card in the team's Discord channel: short, so nothing important scrolls away. Who, why, the points and
 * (when they said yes) their own words; the title opens them in the dialer, where the full brief is in the notes. */

/** What a lead did, in a few words each, for the card ("took the quiz", "opened 2 emails"). */
export function didInShort(f: Record<string, string>, programme = ''): string[] {
  const out: string[] = [];
  const best = clean(f.fit_programme, 40);
  if (f.fit_done === 'yes' || f.fit_track) out.push(`took the quiz${best && best.toLowerCase() !== programme.toLowerCase() ? ` (best fit ${best})` : ''}`);
  if (/video/i.test(f.nurture_seen || '')) out.push('watched their video');
  const opens = Number(f.nurture_opens || 0);
  if (opens) out.push(`opened ${opens} email${opens === 1 ? '' : 's'}`);
  if (f.voucher_code) out.push('holds a voucher');
  return out;
}

export interface CardView {
  name: string;
  /** "asked us to call them"; "is hot" for 8 points. */
  said: string;
  hot: boolean;
  programme?: string;
  points: string;
  did: string[];
  bestTime?: string;
  /** Their own words (what they typed, or their last reply). */
  quote?: string;
  /** Who has them in the dialer ('' when nobody yet). */
  assignee?: string;
  inDialer: boolean;
  /** Not in the dialer: why, and the number to call from Discord. */
  outside?: { why: string; phone: string };
  /** The lead in the dialer. */
  url?: string;
}

/** A number a lead gave in a conversation, sent to their lead in the dialer: rung from now on, the old one kept in a note. */
export async function numberToDialer(rec: Pick<DataRecord, 'name' | 'fields'>, phone: string, how: string, tenantId = currentTenantId()): Promise<{ ok: boolean; error?: string }> {
  const s = handoffSettings(tenantId);
  const id = rec.fields.dialer_lead_id || '';
  if (!s.dialerUrl || !s.dialerKey || !/^[0-9a-f-]{36}$/i.test(id)) return { ok: false, error: 'not in the dialer' };
  try {
    const res = await fetch(`${s.dialerUrl}/api/v1/leads/${id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${s.dialerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone, phone_how: `they gave it to Thuso ${how}`.slice(0, 120) }),
      signal: AbortSignal.timeout(20000),
      cache: 'no-store',
    });
    const j = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; phone_error?: string };
    return res.ok && j.ok && !j.phone_error ? { ok: true } : { ok: false, error: j.phone_error || j.error || `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** The card itself: a title (linked to the dialer), one or two short lines, and where the rest is. */
export function leadCard(v: CardView): { title: string; url?: string; description: string; footer: string } {
  const facts = [v.programme, `${v.points || '0'} points${v.did.length ? `: ${v.did.join(', ')}` : ''}`, !v.hot && v.bestTime ? `best time: ${v.bestTime}` : ''];
  const lines = [facts.filter(Boolean).join(' · ')];
  if (!v.hot && v.quote) lines.push(`“${clean(v.quote, 160)}${v.quote.length > 160 ? '…' : ''}”`);
  if (v.outside) {
    // A number that is not a full one cannot be called from here either: Thuso asks them for it (askNumber.ts).
    lines.push(BAD_NUMBER.test(v.outside.why)
      ? `Not in the dialer: ${v.outside.phone || 'there is no number'}${v.outside.phone ? ' is not a full cellphone number' : ''}. Thuso emails them for it.`
      : `Not in the dialer (${clean(v.outside.why, 80)}): call ${v.outside.phone || 'them'} from here.`);
  }
  const first = (v.assignee || '').split(/\s+/)[0];
  const footer = !v.inDialer ? 'Thuso' : `${first ? `In ${first}’s leads` : 'In the dialer, not given to anyone yet'} · the full brief is in their notes`;
  return { title: `${v.name} ${v.said}`.slice(0, 250), ...(v.url ? { url: v.url } : {}), description: lines.join('\n').slice(0, 900), footer };
}

/** A dialer lead's own page, or '' when its id is not known. */
export const dialerLeadUrl = (dialerUrl: string, id?: string) => (dialerUrl && id && /^[\w-]{6,64}$/.test(id) ? `${dialerUrl.replace(/\/$/, '')}/leads/${id}` : '');

export interface Handoff {
  discordWebhook?: string;
  dialerUrl?: string;
  dialerKey?: string;
  /** Send qualified leads to the dialer (only when Live Outreach is on, because the dialer rings them). */
  dialerOn?: boolean;
  /** Post the Admissions daily report in Discord (weekdays 17:00). */
  reportOn?: boolean;
  /** Tell the team in Discord the moment something critical breaks, and when it works again. */
  alertsOn?: boolean;
  /** Tell the team when the server itself struggles (its CPU, memory or storage), and when it is over. On unless off. */
  serverAlertsOn?: boolean;
}

function handoffSettings(tenantId = currentTenantId()): Required<Pick<Handoff, 'discordWebhook' | 'dialerUrl' | 'dialerKey'>> & { dialerOn: boolean } {
  const h = getTenantIntegrations(tenantId).handoff || {};
  return {
    discordWebhook: (h.discordWebhook || process.env.DISCORD_LEADS_WEBHOOK || '').trim(),
    dialerUrl: (h.dialerUrl || process.env.DIALER_URL || '').trim().replace(/\/$/, ''),
    dialerKey: (h.dialerKey || process.env.DIALER_API_KEY || '').trim(),
    dialerOn: Boolean(h.dialerOn),
  };
}

/** The dialer's address and key (Settings, else DIALER_URL / DIALER_API_KEY), for reading and releasing leads. */
export function dialerConnection(tenantId = currentTenantId()): { url: string; key: string } {
  const s = handoffSettings(tenantId);
  return { url: s.dialerUrl, key: s.dialerKey };
}

/** Who in the sales team the dialer gave a lead to (their Discord ID or username when the dialer has it). */
export interface Assignee { id: string; name: string; discord?: string }

type DialerReply = { ok: boolean; outcome?: string; id?: string; error?: string; assigned?: Assignee; stage?: string; was?: string; wasOwner?: string; missing?: boolean; notes?: string[] };
type AssignedJson = { assigned_to?: { id?: unknown; name?: unknown; discord_id?: unknown } | null };

function assigneeOf(j: AssignedJson): Assignee | undefined {
  const a = j.assigned_to;
  if (!a || typeof a.id !== 'string' || typeof a.name !== 'string' || !a.name.trim()) return undefined;
  const discord = typeof a.discord_id === 'string' && a.discord_id.trim() ? a.discord_id.trim().slice(0, 40) : undefined;
  return { id: a.id, name: a.name.trim().slice(0, 80), ...(discord ? { discord } : {}) };
}

/** A Discord user ID (what pings someone), from "123456789012345678" or "<@123456789012345678>". */
export function discordUserId(v: string | undefined): string | null {
  const m = String(v || '').trim().match(/^<?@?!?(\d{15,21})>?$/);
  return m ? m[1] : null;
}

/** A lead the dialer holds for Thuso comes in there as a new lead (POST /api/v1/nurture/<row>/release). */
async function releaseInDialer(s: ReturnType<typeof handoffSettings>, rowId: string, q: QualifyInput, brief: string): Promise<DialerReply> {
  try {
    const res = await fetch(`${s.dialerUrl}/api/v1/nurture/${encodeURIComponent(rowId)}/release`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.dialerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ notes: brief, source_detail: `Thuso qualified: ${QUALIFY_REASON[q.reason].said}`.slice(0, 200) }),
      signal: AbortSignal.timeout(20000),
      cache: 'no-store',
    });
    const j = (await res.json().catch(() => ({}))) as AssignedJson & { ok?: boolean; outcome?: string; lead_id?: string; lead?: { id?: string }; error?: string };
    if (!res.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${res.status}` };
    // Released: it left the waiting list for New (unless it was in already, or joined a lead).
    return { ok: true, outcome: j.outcome === 'already' || j.outcome === 'merged' ? j.outcome : 'released', id: j.lead?.id || j.lead_id, assigned: assigneeOf(j) };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** Hands a qualified lead to the sales team in the dialer (POST /api/v1/handoff): released if it waits for
 *  Thuso, added if new, back to New and given out fairly if it sat where nothing happens (voicemail, lost,
 *  an old New), left with whoever is working it otherwise. `missing` when the dialer is older than this. */
async function handOverInDialer(s: ReturnType<typeof handoffSettings>, rec: Pick<DataRecord, 'name' | 'email' | 'phone' | 'fields'>, o: { phone?: string; notes: string; sourceDetail: string; qualifiedAt: string; assignTo?: string }): Promise<DialerReply> {
  const f = rec.fields;
  try {
    const res = await fetch(`${s.dialerUrl}/api/v1/handoff`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.dialerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        row_id: f.dialer_row_id || undefined, lead_id: f.dialer_lead_id || undefined,
        name: rec.name, phone: clean(o.phone || rec.phone, 30) || undefined, email: rec.email || undefined,
        // A number they gave to be called on: the dialer rings it from now on, and keeps the sign-up one in a note.
        ...(o.phone && clean(o.phone, 30) !== rec.phone ? {
          call_phone: clean(o.phone, 30), other_phone: rec.phone || undefined,
          call_how: `they gave it to Thuso${f.number_given_how && o.phone === f.callback_phone ? ` ${clean(f.number_given_how, 60)}` : ''}`,
        } : {}),
        source: sourceFor(f), programme: leadProgramme(f) || undefined,
        notes: o.notes, source_detail: o.sourceDetail.slice(0, 200),
        qualified_at: o.qualifiedAt,
        ...(o.assignTo ? { assign_to: o.assignTo } : {}),
      }),
      signal: AbortSignal.timeout(25000),
      cache: 'no-store',
    });
    if (res.status === 404) {
      const j404 = (await res.json().catch(() => ({}))) as { error?: string };
      if (!j404.error) return { ok: false, missing: true, error: 'the dialer does not have the hand-over update yet' };
      return { ok: false, error: j404.error };
    }
    const j = (await res.json().catch(() => ({}))) as AssignedJson & { ok?: boolean; outcome?: string; lead_id?: string; stage?: string | null; was?: string | null; was_owner?: string | null; error?: string; notes?: unknown };
    if (!res.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${res.status}` };
    const notes = Array.isArray(j.notes) ? j.notes.map((n) => String(n)).slice(0, 8) : undefined;
    return { ok: true, outcome: j.outcome, id: j.lead_id || undefined, assigned: assigneeOf(j), stage: j.stage || undefined, was: j.was || undefined, wasOwner: j.was_owner || undefined, ...(notes ? { notes } : {}) };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** The hand-over every qualified lead has had (older ones are checked again once by the catch-up). */
export const HANDED_OVER = '2';

/** What the dialer did with a qualified lead, in words (the leads list, the Discord card, the report). */
export function dialerWords(r: DialerReply): string {
  if (!r.ok) return `failed: ${r.error}`;
  switch (r.outcome) {
    case 'released': return 'moved to New in the dialer';
    case 'created': return 'added to the dialer as a new lead';
    // Already in New, with someone from before they qualified: given out again.
    case 'reset': return r.was && r.was === r.stage ? `already in ${r.was} in the dialer: given out again` : `moved back to New in the dialer${r.was ? ` (was in ${r.was})` : ''}`;
    case 'kept': return `already with the sales team in the dialer${r.stage ? ` (${r.stage})` : ''}: brief added`;
    case 'reassigned': return `moved to ${r.assigned?.name || 'a new owner'} in the dialer${r.stage ? ` (${r.stage})` : ''}`;
    case 'enrolled': return 'already enrolled in the dialer';
    // The team closed them (unqualified, lost): left where they are, never back to New.
    case 'closed': return `left in ${r.stage || 'a closed stage'} in the dialer: closed by the sales team`;
    case 'merged': return 'already in the dialer: brief added';
    case 'already': return 'already a lead in the dialer';
    default: return 'moved to New in the dialer';
  }
}

/** Puts a qualified lead in the dialer and remembers what happened on their record. */
export async function sendToDialer(sourceId: string, key: string, q: QualifyInput, brief: string, tenantId = currentTenantId()): Promise<{ words: string; reply: DialerReply }> {
  const rec = getRecord(sourceId, key);
  if (!rec) return { words: 'skipped: no such lead', reply: { ok: false, error: 'no such lead' } };
  const s = handoffSettings(tenantId);
  const qualifiedAt = rec.fields.qualified_at || new Date().toISOString();
  let r = await handOverInDialer(s, rec, { phone: q.phone, notes: brief, sourceDetail: `Thuso qualified: ${QUALIFY_REASON[q.reason].said}`, qualifiedAt });
  // A dialer without the hand-over yet: the older calls (release a waiting row, or add the lead).
  if (r.missing) r = rec.fields.dialer_row_id ? await releaseInDialer(s, rec.fields.dialer_row_id, q, brief) : await pushToDialer(s, rec, q, brief);
  return { words: await noteHandOver(sourceId, key, r), reply: r };
}

/** A lead a person in Thuso gave to someone they chose ("give these 40 to Thabile"): in the dialer as a new lead
 *  with that person, the brief in its notes. Not qualified: they have not said yes, so nothing else changes here. */
export async function giveInDialer(sourceId: string, key: string, o: { assignTo: string; to: string; by: string; why: string }, tenantId = currentTenantId()): Promise<{ words: string; reply: DialerReply }> {
  const rec = getRecord(sourceId, key);
  if (!rec) return { words: 'skipped: no such lead', reply: { ok: false, error: 'no such lead' } };
  const s = handoffSettings(tenantId);
  const brief = leadBrief(rec, { reason: 'hot' }, `Thuso sent: ${rec.name} has ${rec.fields.engagement_score || '0'} points and has not said yes yet. ${o.by} chose them for ${o.to} (${o.why}). Call to help them decide.`);
  const r = await handOverInDialer(s, rec, { notes: brief, sourceDetail: `Thuso sent: ${o.why}, chosen by ${o.by}`, qualifiedAt: new Date().toISOString(), assignTo: o.assignTo });
  let words = await noteHandOver(sourceId, key, r);
  // Someone else has them in the dialer: the dialer leaves them with that person, untouched.
  if (r.ok && r.outcome === 'kept' && r.assigned && r.assigned.id !== o.assignTo) {
    words = `already with ${r.assigned.name} in the dialer${r.stage ? ` (${r.stage})` : ''}: left with them`;
    setRecordField(sourceId, key, 'dialer_status', words);
  }
  noteJourney(sourceId, key, { dir: 'note', ch: 'dialer', title: r.ok && r.assigned?.id === o.assignTo ? `${o.by} gave them to ${o.to} in the dialer` : `${o.by} chose them for ${o.to}: ${words}`, detail: o.why, by: o.by });
  if (r.ok) {
    setRecordField(sourceId, key, 'dialer_sent_to', o.to);
    setRecordField(sourceId, key, 'dialer_sent_by', o.by);
    setRecordField(sourceId, key, 'lead_brief_sales', brief.slice(0, 1500));
  }
  return { words, reply: r };
}

/** What the dialer did with a lead, on their record. Returns it in words. */
async function noteHandOver(sourceId: string, key: string, r: DialerReply): Promise<string> {
  const words = dialerWords(r);
  setRecordField(sourceId, key, 'dialer_status', words);
  setRecordField(sourceId, key, 'dialer_in', r.ok ? 'yes' : '');
  // "2": handed over since Thuso's leads go only to the people it tags (the catch-up checks the rest once).
  if (r.ok) setRecordField(sourceId, key, 'dialer_handed_over', HANDED_OVER);
  setRecordField(sourceId, key, 'dialer_sent_at', new Date().toISOString());
  if (r.id) setRecordField(sourceId, key, 'dialer_lead_id', r.id);
  if (r.stage) setRecordField(sourceId, key, 'dialer_stage', r.stage);
  if (r.assigned) setRecordField(sourceId, key, 'dialer_assigned_to', r.assigned.name);
  // Closed by the team: closed here too, with what the team wrote (Thabo tells them why when they write).
  if (r.ok && r.outcome === 'closed') {
    const { teamNotesText } = await import('./pipeline');
    setRecordField(sourceId, key, 'dialer_pipeline', 'lost');
    setRecordField(sourceId, key, 'dialer_closed', 'yes');
    setRecordField(sourceId, key, 'sales_team_notes', teamNotesText({ stage: r.stage || null, notes: r.notes }));
  }
  return words;
}

/** Who in the dialer can be given leads (GET /api/v1/agents), the people who get new leads first. */
export async function dialerTeam(tenantId = currentTenantId()): Promise<{ team: { id: string; name: string; tagged: boolean; getsNew: boolean }[]; error?: string }> {
  const s = handoffSettings(tenantId);
  if (!s.dialerUrl || !s.dialerKey) return { team: [], error: 'The dialer is not connected (Settings → Handoff).' };
  try {
    const res = await fetch(`${s.dialerUrl}/api/v1/agents`, { headers: { Authorization: `Bearer ${s.dialerKey}` }, signal: AbortSignal.timeout(10000), cache: 'no-store' });
    const j = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; agents?: { id?: unknown; name?: unknown; discord_id?: unknown; gets_new_leads?: unknown }[] };
    if (res.status === 404) return { team: [], error: 'The dialer does not have this update yet: push it first.' };
    if (!res.ok || !j.ok) return { team: [], error: j.error || `The dialer answered HTTP ${res.status}.` };
    const team = (j.agents || [])
      .filter((a) => typeof a.id === 'string' && typeof a.name === 'string' && a.name.trim())
      .map((a) => ({ id: String(a.id), name: String(a.name).trim().slice(0, 80), tagged: typeof a.discord_id === 'string' && Boolean(a.discord_id.trim()), getsNew: a.gets_new_leads !== false }))
      .sort((a, b) => Number(b.getsNew) - Number(a.getsNew) || a.name.localeCompare(b.name));
    return { team };
  } catch (e) {
    return { team: [], error: `The dialer could not be reached: ${(e as Error).message}` };
  }
}

/** The team's Discord webhook (Settings, else DISCORD_LEADS_WEBHOOK), or ''. */
export function discordWebhook(tenantId = currentTenantId()): string {
  return handoffSettings(tenantId).discordWebhook;
}

export const isDiscordHook = (u: string) => /^https:\/\/(?:canary\.|ptb\.)?(?:discord|discordapp)\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(u);

/** Posts a card in the team's Discord channel. Only the team sees it. */
export async function postDiscord(webhook: string, card: { title: string; text: string; urgent: boolean; test?: boolean; assignee?: Assignee; url?: string; footer?: string }): Promise<{ ok: boolean; error?: string }> {
  if (!isDiscordHook(webhook)) return { ok: false, error: 'That is not a Discord webhook address (Server settings → Integrations → Webhooks → Copy webhook URL).' };
  // Whoever the dialer gave the lead to is tagged (a Discord user ID pings them; a username is only shown).
  const ping = discordUserId(card.assignee?.discord);
  const handle = card.assignee?.discord && !ping ? `@${card.assignee.discord.replace(/^@/, '')}` : '';
  const forWho = card.assignee ? ` · ${ping ? `<@${ping}>` : handle || `**${card.assignee.name}**`}, this one is yours` : '';
  try {
    const res = await fetch(`${webhook}?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'Thuso',
        content: card.test ? '🧪 Test from Thuso: nothing to do.' : `${card.urgent ? '🔥 **Hot qualified lead: call immediately**' : '🔥 **Hot lead: call today**'}${forWho}`,
        allowed_mentions: ping ? { parse: [], users: [ping] } : { parse: [] },
        embeds: [{
          title: card.title.slice(0, 250), ...(card.url ? { url: card.url } : {}), description: card.text.slice(0, 3900),
          ...(card.footer ? { footer: { text: card.footer.slice(0, 200) } } : {}), color: card.urgent ? 0xff7300 : 0x720075, timestamp: new Date().toISOString(),
        }],
      }),
      signal: AbortSignal.timeout(10000),
    });
    return res.ok ? { ok: true } : { ok: false, error: `Discord answered HTTP ${res.status}.` };
  } catch (e) {
    return { ok: false, error: `Discord could not be reached: ${(e as Error).message}` };
  }
}

/** A short note in the team's Discord channel (nobody is pinged, unless `ping` is someone's Discord user ID). */
export async function postDiscordNote(webhook: string, text: string, ping?: string | null): Promise<boolean> {
  if (!isDiscordHook(webhook)) return false;
  const id = discordUserId(ping || '');
  const res = await fetch(`${webhook}?wait=true`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'Thuso', content: `${id ? `<@${id}> ` : ''}${text}`.slice(0, 1900), allowed_mentions: id ? { parse: [], users: [id] } : { parse: [] } }),
    signal: AbortSignal.timeout(10000),
  }).catch(() => null);
  return Boolean(res?.ok);
}

/** Adds (or updates) the lead in the dialer, with the brief in its notes. */
async function pushToDialer(s: ReturnType<typeof handoffSettings>, rec: Pick<DataRecord, 'name' | 'email' | 'phone' | 'fields'>, q: QualifyInput, brief: string): Promise<DialerReply> {
  const phone = clean(q.phone || rec.phone, 30);
  if (!phone) return { ok: false, error: 'no phone number' };
  try {
    const res = await fetch(`${s.dialerUrl}/api/v1/leads`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.dialerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: rec.name, phone, email: rec.email || undefined,
        source: sourceFor(rec.fields),
        source_detail: `Thuso qualified: ${QUALIFY_REASON[q.reason].said}`.slice(0, 200),
        programme: leadProgramme(rec.fields) || undefined,
        notes: brief,
        // A qualified lead goes to someone straight away, at any hour (shared out fairly by the dialer).
        assign_now: true,
      }),
      signal: AbortSignal.timeout(15000),
      cache: 'no-store',
    });
    const j = (await res.json().catch(() => ({}))) as AssignedJson & { ok?: boolean; outcome?: string; lead?: { id?: string }; error?: string };
    if (!res.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${res.status}` };
    return { ok: true, outcome: j.outcome, id: j.lead?.id, assigned: assigneeOf(j) };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** The card's facts for a lead Thuso has just qualified. */
export function cardViewFor(rec: Pick<DataRecord, 'name' | 'phone' | 'fields'>, q: QualifyInput, o: { inDialer: boolean; dialer: string; assignee?: string; url?: string }): CardView {
  const f = rec.fields;
  const programme = leadProgramme(f) || clean(f.programme || f.interest, 60);
  const hot = q.reason === 'hot';
  return {
    name: rec.name, said: hot ? 'is hot' : QUALIFY_REASON[q.reason].said, hot,
    programme, points: f.engagement_score || '0', did: didInShort(f, programme),
    bestTime: clean(q.bestTime, 60) || undefined,
    quote: clean(q.note || f.last_reply, 400) || undefined,
    assignee: o.assignee || '', inDialer: o.inDialer,
    ...(o.inDialer ? {} : { outside: { why: o.dialer, phone: clean(q.phone || rec.phone, 30) } }),
    ...(o.url ? { url: o.url } : {}),
  };
}

export interface QualifyResult { qualified: boolean; alreadyQualified: boolean; discord: string; dialer: string; brief: string; /** The sales team closed them: nothing was handed over. */ closed?: boolean }

/** A lead said yes (or earned it): mark them, tell the team, put them in the dialer. Safe to call twice:
 *  a second "hot" changes nothing, but "Call me" after "hot" is news and goes out again. A lead the sales
 *  team closed (unqualified, not interested, lost) is never handed over again: their decision stands. */
export async function qualifyLead(sourceId: string, key: string, q: QualifyInput, tenantId = currentTenantId()): Promise<QualifyResult | null> {
  if (!getRecord(sourceId, key)) return null;
  // Asked fresh, so someone closed in the dialer minutes ago is known.
  const { checkStanding } = await import('./pipeline');
  await checkStanding(sourceId, key, { keepRunId: q.keepRunId }, tenantId);
  const rec = getRecord(sourceId, key);
  if (!rec) return null;
  const f = rec.fields;
  if (f.dialer_closed === 'yes') return closedByTeam(rec, q);
  // A number they gave earlier in a conversation (askNumber.ts) is the one to call, unless they give one now.
  if (!q.phone && f.callback_phone) q = { ...q, phone: f.callback_phone };
  const before = f.qualified_reason as QualifyReason | undefined;
  const already = f.qualified === 'yes';
  const news = !already || (QUALIFY_REASON[q.reason].now && (!before || !QUALIFY_REASON[before]?.now)) || (QUALIFY_REASON[q.reason].now && Date.now() - Date.parse(f.qualified_at || '') > 24 * 3600_000);
  const brief = leadBrief(rec, q);
  if (!news) return { qualified: true, alreadyQualified: true, discord: 'already sent', dialer: f.dialer_status || 'unchanged', brief };

  // What to put back if the dialer says the team closed them after all.
  const prior = { qualified: f.qualified || '', qualified_at: f.qualified_at || '', qualified_reason: f.qualified_reason || '', status: f.status || '' };
  const now = new Date().toISOString();
  setRecordField(sourceId, key, 'qualified', 'yes');
  setRecordField(sourceId, key, 'qualified_at', now);
  setRecordField(sourceId, key, 'qualified_reason', q.reason);
  setRecordField(sourceId, key, 'lead_brief_sales', brief.slice(0, 1500));
  if (q.bestTime) setRecordField(sourceId, key, 'best_time_to_call', clean(q.bestTime, 60));
  if (q.phone && q.phone !== rec.phone) setRecordField(sourceId, key, 'callback_phone', clean(q.phone, 30));
  if (q.note) setRecordField(sourceId, key, 'call_note', clean(q.note, 600));
  if (QUALIFY_REASON[q.reason].now) setRecordField(sourceId, key, 'status', 'qualified');

  const preview = f.preview === 'yes';
  const s = handoffSettings(tenantId);

  // 1. The dialer first (it rings real people: only with Live Outreach on, never for a preview),
  //    so the Discord card can tell the team whether the lead is already there.
  let dialer = 'not connected';
  let assignee: Assignee | undefined;
  if (preview) dialer = 'skipped: a preview lead';
  else if (!s.dialerUrl || !s.dialerKey) dialer = 'not connected';
  else if (!s.dialerOn) dialer = 'held: sending to the dialer is switched off';
  else if (!liveAllowed(getTenantIntegrations(tenantId).liveOutreachEnabled)) dialer = sendingPaused() ? 'held: test phase (sending is paused on this server)' : 'held: Live Outreach is off';
  else {
    // Every qualified lead ends up in the dialer (released, added, or back to New, once), with the brief.
    const sent = await sendToDialer(sourceId, key, q, brief, tenantId);
    // Closed by the team after all (in the minutes since Thuso asked): left there, and nobody is told to call.
    if (sent.reply.ok && sent.reply.outcome === 'closed') {
      for (const [k, v] of Object.entries(prior)) setRecordField(sourceId, key, k, v);
      return closedByTeam(getRecord(sourceId, key) || rec, q);
    }
    dialer = sent.words;
    assignee = sent.reply.assigned;
  }
  if (!/^(moved|already|added|failed)/.test(dialer)) setRecordField(sourceId, key, 'dialer_status', dialer);
  const inDialer = /^(moved|already|added)/.test(dialer);

  // 2. Discord (the team only): a short card; everything else is in the brief, in the dialer's notes.
  let discord = 'not connected';
  if (s.discordWebhook) {
    const now2 = getRecord(sourceId, key) || rec;
    const card = leadCard(cardViewFor(now2, q, { inDialer, dialer, assignee: assignee?.name, url: dialerLeadUrl(s.dialerUrl, now2.fields.dialer_lead_id) }));
    const r = await postDiscord(s.discordWebhook, { title: `${preview ? '[TEST] ' : ''}${card.title}`, text: card.description, url: card.url, footer: card.footer, urgent: QUALIFY_REASON[q.reason].now, test: false, assignee });
    discord = r.ok ? 'sent' : `failed: ${r.error}`;
  }

  // 3. Once they said yes, the marketing journey stops: a person takes it from here.
  if (QUALIFY_REASON[q.reason].now && !preview) {
    const { stopRunsFor } = await import('@/lib/engine/agentRuns');
    stopRunsFor(rec.email, rec.key, `${rec.name} ${QUALIFY_REASON[q.reason].said}: handed to the sales team, so the nurturing emails stop.`, q.keepRunId);
  }
  log('system', 'dispatch', `${preview ? '[preview] ' : ''}${rec.name} ${QUALIFY_REASON[q.reason].said} (${leadChannel(f)}). Qualified: Discord ${discord}; dialer ${dialer}${assignee ? `, assigned to ${assignee.name}` : ''}.`);
  noteJourney(sourceId, key, { dir: 'note', ch: 'dialer', title: `Qualified: ${QUALIFY_REASON[q.reason].said}`, detail: `Dialer: ${dialer}${assignee ? `, with ${assignee.name}` : ''}`, ...(q.note ? { text: q.note } : {}) });
  return { qualified: true, alreadyQualified: already, discord, dialer, brief };
}

/** The sales team closed them (unqualified, not interested, lost): nothing goes to the dialer or Discord, and the
 *  nurturing journeys stop (except the agent answering them now, who tells them why). */
async function closedByTeam(rec: DataRecord, q: QualifyInput): Promise<QualifyResult> {
  const f = rec.fields;
  const stage = f.dialer_stage || 'a closed stage';
  if (f.preview !== 'yes') {
    const { stopRunsFor } = await import('@/lib/engine/agentRuns');
    stopRunsFor(rec.email, rec.key, `${rec.name} was closed by the sales team in the dialer (${stage}), so the nurturing messages stop.`, q.keepRunId);
  }
  log('system', 'info', `${rec.name} ${QUALIFY_REASON[q.reason].said}, but the sales team closed them in the dialer (${stage}): left there, not handed over again.`);
  noteJourney(rec.sourceId, rec.key, { dir: 'note', ch: 'dialer', title: `${QUALIFY_REASON[q.reason].said[0].toUpperCase()}${QUALIFY_REASON[q.reason].said.slice(1)}, but the sales team had closed them (${stage}): not handed over` });
  return { qualified: false, alreadyQualified: f.qualified === 'yes', closed: true, discord: 'not sent: closed by the sales team', dialer: `left in ${stage} in the dialer: closed by the sales team`, brief: leadBrief(rec, q) };
}

/** "Send a test" from Settings: a card in Discord, nothing else. */
export async function testDiscord(webhook: string): Promise<{ ok: boolean; detail?: string; error?: string }> {
  const r = await postDiscord(webhook, { title: 'Thuso is connected', text: 'Qualified leads will appear here, short: who, why, their points and their own words. The full brief goes in their notes in the dialer.', urgent: false, test: true });
  return r.ok ? { ok: true, detail: 'A test card was posted in your Discord channel.' } : { ok: false, error: r.error };
}

/** "Test" for the dialer: can we read leads with this key? (Nothing is created.) */
export async function testDialer(url: string, key: string): Promise<{ ok: boolean; detail?: string; error?: string }> {
  const base = url.trim().replace(/\/$/, '');
  if (!/^https?:\/\//i.test(base) || !key.trim()) return { ok: false, error: 'Add the dialer address and an API key first.' };
  try {
    const res = await fetch(`${base}/api/v1/leads?per=1`, { headers: { Authorization: `Bearer ${key.trim()}` }, signal: AbortSignal.timeout(10000), cache: 'no-store' });
    const j = (await res.json().catch(() => ({}))) as { ok?: boolean; total?: number; error?: string };
    if (res.status === 403) return { ok: true, detail: 'Connected. (This key cannot list leads, which is fine: it only needs to create them.)' };
    return res.ok && j.ok ? { ok: true, detail: `Connected to the dialer${typeof j.total === 'number' ? ` (${j.total} leads)` : ''}.` } : { ok: false, error: j.error || `The dialer answered HTTP ${res.status}.` };
  } catch (e) {
    return { ok: false, error: `The dialer could not be reached: ${(e as Error).message}` };
  }
}
