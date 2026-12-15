import { getRecord, listRecords, setRecordField } from '@/lib/data/records';
import { LEADS_SOURCE_ID } from '@/lib/data/sources';
import { getTenantIntegrations } from '@/lib/auth/accounts';
import { currentTenantId } from '@/lib/auth/tenantContext';
import { liveAllowed } from '@/lib/email/pause';
import { log as storeLog } from '@/lib/engine/store';
import { HANDED_OVER, QUALIFY_REASON, dialerConnection, discordUserId, discordWebhook, isDiscordHook, leadBrief, sendToDialer, type QualifyReason } from './qualify';
import { noteJourney } from './journey';
import { BAD_NUMBER, askForNumbers, noUsableNumber, numberToCall } from './askNumber';

/* Thuso and the dialer, kept in step (every 30 minutes, and when the server starts).
 *
 * 1. Every qualified lead is in the dialer. A lead qualified before the
 *    hand-over existed (or whose hand-over failed) is handed over now: back
 *    to New and given out fairly if nothing was happening with them there,
 *    left with whoever is working them otherwise; one sitting in New with
 *    someone who does not take Thuso's leads (no Discord ID in the dialer)
 *    goes to someone who does. Once per lead; the team gets one Discord
 *    message saying who has each lead whose owner changed.
 * 2. Where each lead is in the dialer comes back: the stage, who has them,
 *    and "applied" once the sales team moves them to the registration stage
 *    (or past it), "enrolled" when won. Lead Nurturing shows it, and the
 *    marketing emails stop for anyone who applied.
 * 3. A lead the sales team closed (unqualified, not interested, lost) is
 *    closed here too: the marketing emails stop, Thuso never hands them over
 *    again, and when they write, Thabo tells them why, from the team's notes
 *    (sales_team_notes). Asked fresh before Thuso answers or hands anyone
 *    over (checkStanding), so a lead closed minutes ago is known. */

const log: typeof storeLog = (actor, level, text, extra = {}) => storeLog(actor, level, text, { dept: 'admissions', ...extra });

const busy = new Set<string>();

/** Both jobs, one after the other. Called by the always-on pump. */
export async function dialerUpkeep(tenantId = currentTenantId()): Promise<void> {
  if (busy.has(tenantId)) return;
  const { url, key } = dialerConnection(tenantId);
  if (!url || !key) return;
  busy.add(tenantId);
  try {
    await catchUpQualified(tenantId);
    // Refused for a number that is not a full one: they are asked for theirs, by email.
    await askForNumbers(tenantId).catch(() => 0);
    await readPipeline(tenantId);
  } finally {
    busy.delete(tenantId);
  }
}

/** Qualified leads not yet handed over the new way go to the dialer now. Returns what happened to each. */
export async function catchUpQualified(tenantId = currentTenantId()): Promise<{ name: string; words: string; where?: string; assignee?: string; discord?: string; was?: string; changed?: boolean }[]> {
  const ti = getTenantIntegrations(tenantId);
  if (!ti.handoff?.dialerOn || !liveAllowed(ti.liveOutreachEnabled)) return [];
  const due = listRecords(LEADS_SOURCE_ID).filter((r) => r.fields.qualified === 'yes' && r.fields.preview !== 'yes'
    && r.fields.opted_out !== 'yes' && r.fields.dialer_closed !== 'yes' && r.fields.dialer_handed_over !== HANDED_OVER
    // Refused for their number: not tried again until a new number comes in (askNumber.ts).
    && !(noUsableNumber(r.fields) && r.fields.dialer_failed_phone === numberToCall(r)));
  const done: { name: string; words: string; where?: string; assignee?: string; discord?: string; was?: string; changed?: boolean }[] = [];
  for (const r of due) {
    const reason = (QUALIFY_REASON[r.fields.qualified_reason as QualifyReason] ? r.fields.qualified_reason : 'hot') as QualifyReason;
    const q = { reason, bestTime: r.fields.best_time_to_call || undefined, phone: r.fields.callback_phone || undefined, note: r.fields.call_note || undefined };
    const brief = (r.fields.lead_brief_sales || '').trim() || leadBrief(r, q);
    const hadOwner = r.fields.dialer_assigned_to || '';
    const sent = await sendToDialer(r.sourceId, r.key, q, brief, tenantId);
    // A dialer without the hand-over yet: try again next time.
    if (sent.reply.missing) return done;
    if (!sent.reply.ok) {
      if (BAD_NUMBER.test(sent.words)) setRecordField(r.sourceId, r.key, 'dialer_failed_phone', numberToCall(r));
      done.push({ name: r.name, words: sent.words });
      continue;
    }
    const assignee = sent.reply.assigned?.name;
    // Worth telling the team: a lead that moved, or whose owner is new. Never one the team closed (it stays where it is).
    const changed = sent.reply.outcome !== 'closed' && (['released', 'created', 'merged', 'reset', 'reassigned'].includes(sent.reply.outcome || '') || Boolean(assignee && assignee !== hadOwner));
    // What the team reads: "back to New (was in Voicemail)", "New Lead"...
    const where = sent.reply.outcome === 'reassigned' ? (sent.reply.stage || 'New') : sent.words.replace(/ in the dialer/, '');
    done.push({ name: r.name, words: sent.words, where, assignee, discord: sent.reply.assigned?.discord, was: sent.reply.wasOwner || (hadOwner && hadOwner !== assignee ? hadOwner : undefined), changed });
  }
  if (!done.length) return done;
  const ok = done.filter((d) => !/^failed/.test(d.words));
  log('system', 'dispatch', `Qualified leads checked in the dialer: ${ok.length} in, ${done.length - ok.length} could not be sent. ${done.map((d) => `${d.name}: ${d.words}${d.assignee ? `, ${d.assignee}` : ''}`).join('; ')}.`);
  // One message for the team: who has each lead whose owner changed.
  const moved = ok.filter((d) => d.changed);
  const hook = discordWebhook(tenantId);
  if (moved.length && isDiscordHook(hook)) {
    const pings = [...new Set(moved.map((d) => discordUserId(d.discord)).filter((x): x is string => Boolean(x)))];
    const who = (d: (typeof moved)[number]) => {
      const id = discordUserId(d.discord);
      return id ? `<@${id}>` : d.discord ? `@${d.discord}` : d.assignee ? `**${d.assignee}**` : 'nobody yet';
    };
    const lines = moved.map((d) => `• **${d.name}** → ${who(d)}${d.was ? ` (was ${d.was})` : ''} · ${d.where}`);
    const content = `📋 **Qualified leads: who has them now** (${moved.length}). Each one has Thuso's brief in its notes in the dialer.\n${lines.join('\n')}`.slice(0, 1990);
    await fetch(`${hook}?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'Thuso', content, allowed_mentions: { parse: [], users: pings.slice(0, 100) } }),
      signal: AbortSignal.timeout(10000),
    }).catch(() => null);
  }
  return done;
}

/** Where a lead is in the dialer. `final` (on a lost one): closed for good, rather than lost on cost and still to be won back once. */
export type Where = { id: string; stage: string | null; status: string; final?: boolean; notes?: string[]; assigned_to: { id: string; name: string; discord_id?: string | null } | null };

const DONE = /^(applied|enrolled|registered|student)$/i;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Closed by the sales team for good: never handed over again. (A dialer older than `final` says nothing: closed.) */
export const closedForGood = (w: Pick<Where, 'status' | 'final'>) => w.status === 'lost' && w.final !== false;

/** The stage and what the team wrote, short enough for an agent to read (it sees fields under 600 characters). */
export const teamNotesText = (w: Pick<Where, 'stage' | 'notes'>) =>
  [`Stage: ${w.stage || 'closed'}`, ...(w.notes || []).map((n) => String(n))].join(' | ').replace(/\s+/g, ' ').trim().slice(0, 580);

/** Puts where a lead is in the dialer on their record. A lead the team closed stops hearing from the nurturing
 *  journeys (except `keepRunId`, the agent answering them now). Returns 'applied' or 'enrolled' when that is new. */
async function noteWhere(sourceId: string, key: string, w: Where, keepRunId?: string): Promise<string> {
  const rec = getRecord(sourceId, key);
  if (!rec) return '';
  const f = rec.fields;
  const wasClosed = f.dialer_closed === 'yes';
  const set = (k: string, v: string) => { if ((f[k] || '') !== v) setRecordField(sourceId, key, k, v); };
  set('dialer_stage', w.stage || '');
  set('dialer_pipeline', w.status);
  set('dialer_assigned_to', w.assigned_to?.name || '');
  const closed = closedForGood(w);
  set('dialer_closed', closed ? 'yes' : '');
  set('sales_team_notes', closed ? teamNotesText(w) : '');
  if (closed && !wasClosed) {
    noteJourney(sourceId, key, { dir: 'note', ch: 'dialer', title: `Closed by the sales team (${w.stage || 'lost'})`, ...(w.assigned_to?.name ? { by: w.assigned_to.name } : {}) });
    const { stopRunsFor } = await import('@/lib/engine/agentRuns');
    stopRunsFor(rec.email, rec.key, `${rec.name} was closed by the sales team in the dialer (${w.stage || 'lost'}), so the nurturing messages stop.`, keepRunId);
    log('system', 'info', `${rec.name}: closed by the sales team in the dialer (${w.stage || 'lost'}). Thuso stops nurturing them and will not hand them over again.`);
  }
  // Handed over, and moved on from New by whoever has them: they are talking to them, so Thuso stops following up
  // (replies are still answered, and a voucher still gets its reminders).
  if (f.dialer_in === 'yes' && f.with_advisor !== 'yes' && ['with_sales', 'applied', 'enrolled'].includes(w.status)) {
    set('with_advisor', 'yes');
    set('with_advisor_at', new Date().toISOString());
    const who = w.assigned_to?.name || 'the sales team';
    noteJourney(sourceId, key, { dir: 'note', ch: 'dialer', title: `${who} moved them to ${w.stage || 'the next stage'}: Thuso stops following up`, ...(w.assigned_to?.name ? { by: w.assigned_to.name } : {}) });
    const { stopRunsFor } = await import('@/lib/engine/agentRuns');
    stopRunsFor(rec.email, rec.key, `${rec.name} is with ${who} in the dialer (${w.stage || 'moved on from New'}), so Thuso stops following up.`, keepRunId);
    log('system', 'info', `${rec.name}: ${who} moved them on from New in the dialer (${w.stage || 'with sales'}). Thuso stops following up; ${who.split(' ')[0]} is talking to them.`);
  }
  const next = w.status === 'enrolled' ? 'enrolled' : w.status === 'applied' ? 'applied' : '';
  // Never backwards: applied stays applied if the stage moves back; enrolled is the end.
  if (!next || (f.status || '').toLowerCase() === next || (next === 'applied' && DONE.test(f.status || ''))) return '';
  const now = new Date().toISOString();
  setRecordField(sourceId, key, 'status', next);
  setRecordField(sourceId, key, `${next}_at`, now);
  noteJourney(sourceId, key, { dir: 'note', ch: 'dialer', title: `${next === 'enrolled' ? 'Enrolled' : 'Applied'} (${w.stage || 'in the dialer'})`, ...(w.assigned_to?.name ? { by: w.assigned_to.name } : {}) });
  // Registration paid (won): the voucher they hold is used; nobody marks it by hand.
  if (next === 'enrolled') {
    const { usedAtPayment } = await import('./vouchers');
    usedAtPayment(sourceId, key, w.stage || 'Registration paid');
  }
  // Their running journeys see it (the marketing emails stop once they applied).
  const { noteFacts } = await import('@/lib/engine/agentRuns');
  if (rec.email) noteFacts(rec.email, { status: next });
  log('system', 'lms', `${rec.name} ${next === 'enrolled' ? 'enrolled' : 'applied'}: ${w.assigned_to?.name ? `${w.assigned_to.name} moved them` : 'moved'} to ${w.stage || 'the next stage'} in the dialer.`);
  return next;
}

/** Where one lead is in the dialer right now, found by their lead id, number or email. Asked before Thuso answers
 *  them or hands them over, so a lead the team closed minutes ago is known. Null when the dialer cannot say. */
export async function checkStanding(sourceId: string, key: string, opts: { keepRunId?: string } = {}, tenantId = currentTenantId()): Promise<Where | null> {
  const { url, key: apiKey } = dialerConnection(tenantId);
  const rec = getRecord(sourceId, key);
  if (!url || !apiKey || !rec || rec.fields.preview === 'yes') return null;
  const id = uuid.test(rec.fields.dialer_lead_id || '') ? rec.fields.dialer_lead_id : '';
  if (!id && !rec.phone && !rec.email) return null;
  try {
    const res = await fetch(`${url}/api/v1/handoff/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      // `ids` as well: a dialer older than `find` still answers for a lead Thuso knows.
      body: JSON.stringify({ ...(id ? { ids: [id] } : {}), find: { lead_id: id || undefined, phone: rec.phone || undefined, email: rec.email || undefined } }),
      signal: AbortSignal.timeout(8000),
      cache: 'no-store',
    });
    const j = (await res.json().catch(() => ({}))) as { ok?: boolean; leads?: Where[] };
    const w = res.ok && j.ok ? (j.leads || [])[0] : undefined;
    if (!w || !uuid.test(String(w.id || ''))) return null;
    // Found by their number: from now on the pipeline read keeps them up to date too.
    if (rec.fields.dialer_lead_id !== w.id) setRecordField(sourceId, key, 'dialer_lead_id', w.id);
    await noteWhere(sourceId, key, w, opts.keepRunId);
    return w;
  } catch {
    return null;
  }
}

/** Where Thuso's leads are in the dialer: stage, who has them, applied, enrolled or closed. Returns how many changed status. */
export async function readPipeline(tenantId = currentTenantId()): Promise<number> {
  const { url, key } = dialerConnection(tenantId);
  if (!url || !key) return 0;
  // Leads Thuso handed over, and leads the team took over from a nurturing stage.
  const byId = new Map<string, { sourceId: string; key: string }>();
  for (const r of listRecords(LEADS_SOURCE_ID)) {
    if (r.fields.preview === 'yes') continue;
    const id = uuid.test(r.fields.dialer_lead_id || '') ? r.fields.dialer_lead_id : r.fields.dialer_left === 'yes' && uuid.test(r.fields.dialer_row_id || '') ? r.fields.dialer_row_id : '';
    if (id) byId.set(id, { sourceId: r.sourceId, key: r.key });
  }
  const ids = [...byId.keys()];
  let changed = 0;
  for (let i = 0; i < ids.length; i += 400) {
    let leads: Where[] = [];
    try {
      const res = await fetch(`${url}/api/v1/handoff/status`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ids.slice(i, i + 400) }),
        signal: AbortSignal.timeout(25000),
        cache: 'no-store',
      });
      const j = (await res.json().catch(() => ({}))) as { ok?: boolean; leads?: Where[] };
      if (!res.ok || !j.ok) return changed; // an older dialer, or it is down: next time
      leads = j.leads || [];
    } catch {
      return changed;
    }
    for (const w of leads) {
      const at = byId.get(w.id);
      if (at && (await noteWhere(at.sourceId, at.key, w))) changed++;
    }
  }
  return changed;
}
