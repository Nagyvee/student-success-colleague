import type { DataRecord } from '@/lib/types';
import type { NurtureMessage } from './types';
import { findRecordsByEmail, listRecords, setRecordField } from '@/lib/data/records';
import { LEADS_SOURCE_ID } from '@/lib/data/sources';
import { getTenantIntegrations } from '@/lib/auth/accounts';
import { currentTenantId } from '@/lib/auth/tenantContext';
import { liveAllowed } from '@/lib/email/pause';
import { log as storeLog } from '@/lib/engine/store';

/* A qualified lead the dialer cannot take, because the number we have is not
 * a full one ("+27837377", "44759310330"): nobody can call them, and nobody
 * on the team knows their number. So Thuso asks them, once, by email. When
 * they answer with a number, it goes on their record as the number to call
 * (callback_phone), and the next check (every 30 minutes) hands them to the
 * dialer with it. Until then the dialer is not asked again with the same
 * number. The daily report mentions them once, on the day Thuso emails them,
 * as waiting for their number, not as something broken.
 *
 * Any lead, not only these: a number someone writes on WhatsApp or by email is
 * the number to call them on (in South Africa many chat on one number and take
 * calls on another). The dialer rings it, and keeps the sign-up number in a
 * note (numberFromChat). */

const log: typeof storeLog = (actor, level, text, extra = {}) => storeLog(actor, level, text, { dept: 'admissions', ...extra });

/** The dialer refused them for their number ("This lead needs a usable phone number (got ...)", or older wording). */
export const BAD_NUMBER = /usable phone number|needs (a )?phone\b|\ba phone number\b/i;

/** Qualified, and the dialer said no because of their number. */
export const noUsableNumber = (f: Record<string, string>) => /^failed/.test(f.dialer_status || '') && BAD_NUMBER.test(f.dialer_status || '');

/** The number the dialer was last given for them. */
export const numberToCall = (r: Pick<DataRecord, 'phone' | 'fields'>) => r.fields.callback_phone || r.phone || '';

/**
 * The first cellphone number written in a reply, as +27..., or ''. South African numbers as people write them
 * (082 123 4567, +27 82 123 4567, 27821234567) and international ones written with + or 00. Never a 13-digit ID
 * number, a date or an amount.
 */
export function numberIn(text: string): string {
  for (const raw of String(text || '').match(/(?:\+|00)?\d[\d ().-]{7,18}\d/g) || []) {
    let d = raw.replace(/\D/g, '');
    const intl = /^\s*\+/.test(raw) || /^\s*00/.test(raw);
    if (/^\s*00/.test(raw)) d = d.slice(2);
    if (/^0[6-8]\d{8}$/.test(d)) return `+27${d.slice(1)}`;
    if (/^27[6-8]\d{8}$/.test(d)) return `+${d}`;
    if (intl && /^[1-9]\d{9,14}$/.test(d) && !d.startsWith('27')) return `+${d}`;
  }
  return '';
}

const SAST_HOUR = (t: number) => Number(new Date(t).toLocaleString('en-GB', { timeZone: 'Africa/Johannesburg', hour: '2-digit', hour12: false }));

/** The email: what we have, why it does not work, and one ask. */
export function askMessage(r: Pick<DataRecord, 'phone' | 'fields'>, now = Date.now()): NurtureMessage {
  const had = numberToCall(r).replace(/[{}]/g, '');
  return {
    id: 'ask_number', name: 'Asking for their cellphone number', stage: 'decide', audience: 'everyone', programme: '', channel: 'email',
    subject: '{{first_name}}, which number should we call you on?',
    body: `Hi {{first_name}},\n\nThank you for your interest in studying with us. One of our advisors would like to call you, but ${had ? `the number we have for you (${had}) is not a full cellphone number` : 'we do not have a cellphone number for you'}, so we cannot reach you.\n\nCould you reply to this email with your cellphone number? An advisor will call you as soon as we have it.`,
    cta: { target: 'reply', label: 'Simply reply with your number.' }, resourceIds: [],
    status: 'approved', expiresAt: null, origin: 'person', check: { pass: true, notes: [] }, createdAt: now, updatedAt: now, stats: { sent: 0, opened: 0, clicked: 0 },
  };
}

/** Who is still to be asked: qualified, refused by the dialer for their number, with an email address, never asked. */
export function toAsk(recs: DataRecord[]): DataRecord[] {
  return recs.filter((r) => r.fields.qualified === 'yes' && r.fields.preview !== 'yes' && r.fields.opted_out !== 'yes' && r.fields.dialer_closed !== 'yes'
    && noUsableNumber(r.fields) && Boolean(r.email) && !r.fields.number_asked_at && Number(r.fields.number_ask_tries || 0) < 3);
}

const asking = new Set<string>();

/** Emails the leads who are to be asked, a few at a time, between 08:00 and 18:00 in South Africa. Returns how many went. */
export async function askForNumbers(tenantId = currentTenantId(), now = Date.now()): Promise<number> {
  if (!liveAllowed(getTenantIntegrations(tenantId).liveOutreachEnabled)) return 0;
  const hour = SAST_HOUR(now);
  if (hour < 8 || hour >= 18 || asking.has(tenantId)) return 0;
  const due = toAsk(listRecords(LEADS_SOURCE_ID));
  if (!due.length) return 0;
  asking.add(tenantId);
  try {
    const { sendLibraryMessage } = await import('./library');
    const { campaignSender } = await import('./campaigns');
    let sent = 0;
    for (const r of due.slice(0, 5)) {
      const res = await sendLibraryMessage({ rec: r, msg: askMessage(r, now), sender: campaignSender(), taskId: `asknumber_${r.key}` });
      if (res.throttled) break;
      if (res.ok || res.skipped) {
        setRecordField(r.sourceId, r.key, 'number_asked_at', new Date(now).toISOString());
        if (res.ok) { sent++; log('system', 'email', `Asked ${r.name} for their cellphone number: the dialer cannot take "${numberToCall(r) || 'none'}".`); }
      } else {
        setRecordField(r.sourceId, r.key, 'number_ask_tries', String(Number(r.fields.number_ask_tries || 0) + 1));
        log('system', 'info', `Could not ask ${r.name} for their cellphone number: ${res.error || res.detail}.`);
      }
    }
    return sent;
  } finally {
    asking.delete(tenantId);
  }
}

/** "15 December". */
const dayWords = (t: number) => new Date(t).toLocaleDateString('en-ZA', { day: 'numeric', month: 'long', timeZone: 'Africa/Johannesburg' });

/**
 * A number a lead wrote in a conversation (WhatsApp, email) is the number to call them on: many chat on one
 * number and take calls on another. It goes on their record as callback_phone; a lead already in the dialer
 * is rung on it from now on (the number they signed up with stays in a note there), and one not there yet is
 * handed over with it. `how`: "on WhatsApp", "by email". Returns the number taken, or ''.
 */
export async function numberFromChat(rec: DataRecord, text: string, how: string, tenantId = currentTenantId(), now = Date.now()): Promise<string> {
  if (rec.sourceId !== LEADS_SOURCE_ID || rec.fields.opted_out === 'yes') return '';
  const p = numberIn(text);
  if (!p || p === rec.phone || p === rec.fields.callback_phone) return '';
  const given = `${how} on ${dayWords(now)}`;
  setRecordField(rec.sourceId, rec.key, 'callback_phone', p);
  setRecordField(rec.sourceId, rec.key, 'number_given_at', new Date(now).toISOString());
  setRecordField(rec.sourceId, rec.key, 'number_given_how', given);
  if (rec.fields.preview === 'yes') return p;
  const { numberToDialer } = await import('./qualify');
  const sent = await numberToDialer(rec, p, given, tenantId);
  if (sent.ok) setRecordField(rec.sourceId, rec.key, 'dialer_number', p);
  log('system', 'info', `${rec.name} gave ${p} as the number to call (${given}): ${sent.ok ? 'the dialer rings it from now on, and keeps their sign-up number in a note' : rec.fields.qualified === 'yes' ? 'they go to the dialer with it' : 'it goes to the dialer with them when they are handed over'}.`);
  return p;
}

/** A reply by email: a number in it is the number to call (numberFromChat), for every lead with this address. */
export async function numberFromReply(email: string, text: string, now = Date.now()): Promise<string> {
  let took = '';
  for (const r of findRecordsByEmail(email)) took = (await numberFromChat(r, text, 'by email', currentTenantId(), now)) || took;
  return took;
}
