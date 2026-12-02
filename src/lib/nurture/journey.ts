import type { DataRecord } from '@/lib/types';
import { tenantDoc } from '@/lib/engine/tenantDoc';
import { getConversation } from '@/lib/data/records';

/* Everything between a lead and Thuso, in order: what went out (email or
 * WhatsApp, who wrote it, whether it went), what they wrote back, what they
 * did (opened, clicked, took the quiz) and what happened around them
 * (qualified, given to an advisor, closed). For the Conversations tab.
 *
 * Kept as it happens (noteJourney, from wherever a message goes or comes),
 * per lead, the latest 60. A lead from before this log gets what the record
 * still says (journeyFor fills in the earlier part: the last turns of the
 * conversation, the WhatsApp follow-ups, the dates on the record). Never in
 * the way of a send: a failure here is swallowed. */

export type JourneyChannel = 'email' | 'whatsapp' | 'web' | 'dialer' | 'thuso';

export interface JourneyEvent {
  ts: number;
  /** out: we wrote to them · in: they wrote · did: something they did · note: something that happened around them. */
  dir: 'out' | 'in' | 'did' | 'note';
  ch: JourneyChannel;
  title: string;
  text?: string;
  /** A message: sent, kept (sending paused, in the Inbox), failed, waiting (for a person to approve). */
  status?: 'sent' | 'kept' | 'failed' | 'waiting';
  detail?: string;
  /** Who wrote it (Naledi, Thabo...). */
  by?: string;
  /** The message or run it belongs to: an open or a click points at the message it came from. */
  ref?: string;
  /** Filled in from the record (from before this log was kept). */
  earlier?: boolean;
}

const MAX = 60;
const doc = tenantDoc<Record<string, JourneyEvent[]>>('nurture-journey', () => ({}));
const keyOf = (sourceId: string | null, key: string) => `${sourceId || '-'}|${key}`;

/** Something happened between a lead and Thuso. */
export function noteJourney(sourceId: string | null, key: string, e: Omit<JourneyEvent, 'ts'> & { ts?: number }): void {
  if (!key) return;
  try {
    const all = doc.get();
    const k = keyOf(sourceId, key);
    const list = (all[k] ||= []);
    list.push({
      ...e,
      ts: e.ts || Date.now(),
      title: e.title.replace(/\s+/g, ' ').trim().slice(0, 160),
      ...(e.text ? { text: e.text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 900) } : {}),
      ...(e.detail ? { detail: e.detail.replace(/\s+/g, ' ').trim().slice(0, 240) } : {}),
    });
    if (list.length > MAX) list.splice(0, list.length - MAX);
    doc.save();
  } catch { /* a view, never in the way */ }
}

/** What the log holds for a lead. */
export function loggedFor(sourceId: string | null, key: string): JourneyEvent[] {
  return doc.get()[keyOf(sourceId, key)] || [];
}

const at = (v: string | undefined) => { const t = Date.parse(v || ''); return Number.isFinite(t) ? t : 0; };

/** A lead's whole journey, oldest first: the log, with what the record says about the time before it. */
export function journeyFor(rec: Pick<DataRecord, 'sourceId' | 'key' | 'fields' | 'firstSeenAt'>, cameFrom = ''): JourneyEvent[] {
  const logged = loggedFor(rec.sourceId, rec.key);
  const since = logged.length ? logged[0].ts : Infinity;
  const f = rec.fields;
  const earlier: JourneyEvent[] = [];
  const add = (e: JourneyEvent) => { if (e.ts && e.ts < since) earlier.push({ ...e, earlier: true }); };
  // Where it starts, even when the first message went the moment they came in.
  if (rec.firstSeenAt && rec.firstSeenAt <= since) earlier.push({ ts: rec.firstSeenAt, dir: 'note', ch: 'thuso', title: `Came in${cameFrom ? ` from ${cameFrom}` : ''}` });
  for (const t of getConversation(rec)) {
    const wa = /^WhatsApp:/i.test(t.t);
    add({ ts: t.ts, dir: t.w === 'them' ? 'in' : 'out', ch: wa ? 'whatsapp' : 'thuso', title: t.w === 'them' ? 'They wrote' : wa ? t.t : 'A message', ...(wa ? {} : { text: t.t }), ...(t.by ? { by: t.by } : {}), ...(t.w === 'us' ? { status: 'sent' as const } : {}) });
  }
  const conv = getConversation(rec);
  const hasWa = (word: string) => conv.some((t) => t.w === 'us' && /^WhatsApp:/i.test(t.t) && t.t.toLowerCase().includes(word));
  if (at(f.whatsapp_nudge_at) && !hasWa('quiz')) add({ ts: at(f.whatsapp_nudge_at), dir: 'out', ch: 'whatsapp', title: 'WhatsApp: the quiz nudge', by: 'Naledi', status: 'sent' });
  if (at(f.whatsapp_video_at) && !hasWa('video')) add({ ts: at(f.whatsapp_video_at), dir: 'out', ch: 'whatsapp', title: 'WhatsApp: their programme video', by: 'Naledi', status: 'sent' });
  if (at(f.qualified_at)) add({ ts: at(f.qualified_at), dir: 'note', ch: 'dialer', title: 'Qualified and handed to the sales team', ...(f.dialer_status ? { detail: f.dialer_status } : {}) });
  if (at(f.opted_out_at)) add({ ts: at(f.opted_out_at), dir: 'note', ch: 'thuso', title: 'Unsubscribed from marketing messages' });
  if (at(f.applied_at)) add({ ts: at(f.applied_at), dir: 'note', ch: 'dialer', title: 'Applied' });
  if (at(f.enrolled_at)) add({ ts: at(f.enrolled_at), dir: 'note', ch: 'dialer', title: 'Enrolled' });
  // A lead from before the log: what their record counts (it has no dates), as one line just after they came in.
  if (!logged.length || (rec.firstSeenAt && since - rec.firstSeenAt > 3_600_000)) {
    const got = (f.nurture_sent || '').split('|').filter(Boolean).length;
    const seen = (f.nurture_seen || '').split('|').filter(Boolean);
    const opens = seen.filter((s) => s.startsWith('open:')).length;
    const clicks = seen.filter((s) => s.startsWith('click:')).length;
    const bits = [got && `${got} saved message${got === 1 ? '' : 's'} sent`, opens && `${opens} opened`, clicks && `${clicks} link${clicks === 1 ? '' : 's'} clicked`, seen.some((s) => s.startsWith('quiz:')) && 'took the quiz', seen.some((s) => s.startsWith('video:')) && 'watched their video'].filter(Boolean);
    if (bits.length && rec.firstSeenAt) add({ ts: rec.firstSeenAt + 1, dir: 'note', ch: 'thuso', title: `Their record, in all: ${bits.join(', ')}` });
  }
  return [...earlier, ...logged].sort((a, b) => a.ts - b.ts);
}

/** The journey as the Conversations tab shows it: a message that waited for approval is gone once it went (or was turned down). */
export function journeyShown(rec: Pick<DataRecord, 'sourceId' | 'key' | 'fields' | 'firstSeenAt'>, cameFrom = ''): JourneyEvent[] {
  const all = journeyFor(rec, cameFrom);
  return all.filter((e, i) => e.status !== 'waiting' || !all.slice(i + 1).some((x) =>
    (x.dir === 'out' && x.status !== 'waiting' && ((e.ref && x.ref === e.ref) || x.title === e.title))
    || (x.dir === 'note' && e.ref && x.ref === e.ref && /^Not sent/.test(x.title))));
}

/** The latest moment for each lead with a log (for sorting the list without building every journey). */
export function lastLogged(): Map<string, JourneyEvent> {
  const out = new Map<string, JourneyEvent>();
  for (const [k, list] of Object.entries(doc.get())) if (list.length) out.set(k, list[list.length - 1]);
  return out;
}

export const journeyKey = keyOf;
