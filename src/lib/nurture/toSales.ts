import type { DataRecord } from '@/lib/types';
import { getRecord, listRecords } from '@/lib/data/records';
import { LEADS_SOURCE_ID } from '@/lib/data/sources';
import { getTenantIntegrations } from '@/lib/auth/accounts';
import { currentTenantId } from '@/lib/auth/tenantContext';
import { liveAllowed, sendingPaused } from '@/lib/email/pause';
import { log as storeLog } from '@/lib/engine/store';
import { leadProgramme } from './programmes';
import { enquiredAt } from './report';
import { dialerTeam, discordWebhook, giveInDialer, postDiscordNote } from './qualify';

const log: typeof storeLog = (actor, level, text, extra = {}) => storeLog(actor, level, text, { dept: 'admissions', ...extra });

/* Leads a person gives to someone in the sales team.
 *
 * "Give 40 leads with 3+ points from the last two weeks to Thabile": the
 * ones with the most points first (then the most recent), each in the dialer
 * as a new lead with Thabile and Thuso's brief in its notes. Thuso keeps
 * nurturing them while they sit in New; once Thabile moves them on, the
 * dialer read (pipeline.ts) stops Thuso's follow-ups: she is talking to them.
 * Never anyone already in the dialer, closed by the team, unsubscribed,
 * applied or without a way to reach them. */

/** Who to give: points from `minPoints` up to `maxPoints` (none: no limit), came in within `days` (0: any time), a programme, how many. */
export interface SalesPick { minPoints: number; maxPoints?: number; days: number; programme?: string; limit: number }

export const MAX_GIVE = 100;
const DONE = /^(applied|enrolled|registered|student)$/i;
const points = (r: DataRecord) => Number(r.fields.engagement_score || 0);
const lastActive = (r: DataRecord) => Date.parse(r.fields.last_engaged_at || '') || 0;

/** Who a pick would give, in order, and why the others are left out. */
export function salesCandidates(p: SalesPick, now = Date.now()): { matched: number; chosen: DataRecord[]; skipped: { inDialer: number; closed: number; optedOut: number; finished: number; noPhone: number } } {
  const skipped = { inDialer: 0, closed: 0, optedOut: 0, finished: 0, noPhone: 0 };
  const since = p.days > 0 ? now - p.days * 86_400_000 : 0;
  const pool: DataRecord[] = [];
  for (const r of listRecords(LEADS_SOURCE_ID)) {
    const f = r.fields;
    if (f.preview === 'yes' || f.imported_quietly === 'yes') continue;
    if (points(r) < p.minPoints || (p.maxPoints !== undefined && points(r) > p.maxPoints)) continue;
    if (since && enquiredAt(r) < since) continue;
    if (p.programme && leadProgramme(f) !== p.programme) continue;
    if (f.opted_out === 'yes') { skipped.optedOut++; continue; }
    if (DONE.test(f.status || '')) { skipped.finished++; continue; }
    if (f.dialer_closed === 'yes') { skipped.closed++; continue; }
    if (f.qualified === 'yes' || f.dialer_in === 'yes' || f.dialer_left === 'yes' || f.with_advisor === 'yes') { skipped.inDialer++; continue; }
    if (!r.phone && !f.dialer_row_id && !f.dialer_lead_id) { skipped.noPhone++; continue; }
    pool.push(r);
  }
  pool.sort((a, b) => points(b) - points(a) || lastActive(b) - lastActive(a) || enquiredAt(b) - enquiredAt(a));
  return { matched: pool.length, chosen: pool.slice(0, Math.max(1, Math.min(MAX_GIVE, p.limit))), skipped };
}

/** "3+ points, last 14 days, Data Science"; "3 to 7 points, ..." with a maximum. */
export const pickWords = (p: SalesPick) => [
  p.maxPoints !== undefined ? (p.maxPoints === p.minPoints ? `${p.minPoints} point${p.minPoints === 1 ? '' : 's'}` : `${p.minPoints} to ${p.maxPoints} points`) : `${p.minPoints}+ point${p.minPoints === 1 ? '' : 's'}`,
  p.days > 0 ? `last ${p.days} days` : '', p.programme || '',
].filter(Boolean).join(', ');

export interface GiveResult { given: number; kept: { name: string; words: string }[]; failed: { name: string; words: string }[]; to: string }

/** Gives the chosen leads to one person in the dialer, four at a time. */
export async function giveToAdvisor(input: SalesPick & { agentId: string; by: string }, tenantId = currentTenantId()): Promise<GiveResult> {
  const ti = getTenantIntegrations(tenantId);
  if (!ti.handoff?.dialerOn) throw new Error('Sending leads to the dialer is switched off (Settings → Handoff).');
  if (!liveAllowed(ti.liveOutreachEnabled)) throw new Error(sendingPaused() ? 'Sending is paused on this server (test phase).' : 'Live Outreach is off, so nothing goes to the dialer.');
  const { team, error } = await dialerTeam(tenantId);
  if (error) throw new Error(error);
  const agent = team.find((a) => a.id === input.agentId);
  if (!agent) throw new Error('Choose someone from the dialer\'s team.');
  const { chosen } = salesCandidates(input);
  if (!chosen.length) throw new Error('Nobody matches: try fewer points or more days.');
  const why = pickWords(input);
  const out: GiveResult = { given: 0, kept: [], failed: [], to: agent.name };
  let ping: string | undefined;
  for (let i = 0; i < chosen.length; i += 4) {
    await Promise.all(chosen.slice(i, i + 4).map(async (r) => {
      // Looked at again: someone may have qualified or left in the meantime.
      const now = getRecord(r.sourceId, r.key);
      if (!now || now.fields.dialer_in === 'yes' || now.fields.qualified === 'yes' || now.fields.dialer_closed === 'yes') return;
      const { words, reply } = await giveInDialer(r.sourceId, r.key, { assignTo: agent.id, to: agent.name, by: input.by, why }, tenantId);
      if (!reply.ok) { out.failed.push({ name: r.name, words }); return; }
      if (reply.assigned?.id === agent.id && ['released', 'created', 'merged', 'reset'].includes(reply.outcome || '')) { out.given++; ping ||= reply.assigned.discord; return; }
      out.kept.push({ name: r.name, words });
    }));
  }
  log('system', 'dispatch', `${input.by} gave ${out.given} lead${out.given === 1 ? '' : 's'} (${why}) to ${agent.name} in the dialer${out.kept.length ? `; ${out.kept.length} stayed where they were` : ''}${out.failed.length ? `; ${out.failed.length} could not be sent` : ''}.`);
  const hook = discordWebhook(tenantId);
  if (out.given && hook) {
    await postDiscordNote(hook, `📋 **${agent.name}**, ${input.by} gave you ${out.given} lead${out.given === 1 ? '' : 's'} from Thuso (${why}). They are in New in the dialer, with Thuso's brief in the notes. Thuso keeps in touch with them until you move them on.`, ping).catch(() => false);
  }
  return out;
}
