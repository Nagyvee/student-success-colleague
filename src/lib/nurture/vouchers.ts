import { randomBytes } from 'node:crypto';
import type { DataRecord } from '@/lib/types';
import type { NurtureMessage, Voucher, VoucherOffer, VoucherReminders } from './types';
import { meta, metaDoc, offerDoc, voucherDoc, nid } from './store';
import { getRecord, setRecordField } from '@/lib/data/records';
import { LEADS_SOURCE_ID } from '@/lib/data/sources';
import { getTenantIntegrations } from '@/lib/auth/accounts';
import { currentTenantId } from '@/lib/auth/tenantContext';
import { liveAllowed } from '@/lib/email/pause';
import { log as storeLog } from '@/lib/engine/store';
import { noteJourney } from './journey';

/** Lead nurturing is Admissions' work: its activity shows on that floor. */
const log: typeof storeLog = (actor, level, text, extra = {}) => storeLog(actor, level, text, { dept: 'admissions', ...extra });

/* Vouchers: the team writes the offer once, code makes the codes.
 *
 * An offer is a template a person approves ("R500 off the registration fee,
 * valid 14 days, can be passed on to a friend"). When an agent decides a lead
 * should get one, a unique code is made here (never by the model), written on
 * the lead's record and in the ledger, and merged into the email. The team
 * marks a code as used when it is redeemed; a lead can pass a shareable code
 * to a friend, who then comes in as a lead of their own. */

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I

export function listOffers(): VoucherOffer[] {
  return offerDoc.get();
}

export function getOffer(id: string | undefined): VoucherOffer | null {
  if (!id) return null;
  return offerDoc.get().find((o) => o.id === id) || null;
}

export function listVouchers(): Voucher[] {
  return voucherDoc.get().filter((v) => !v.preview);
}

export function findVoucher(code: string): Voucher | null {
  const c = code.trim().toUpperCase();
  return voucherDoc.get().find((v) => v.code === c) || null;
}

/** "R 1,000 off" or "50% off". */
export function valueText(o: Pick<VoucherOffer, 'kind' | 'value'>): string {
  return o.kind === 'percent' ? `${Math.round(o.value)}% off` : `R ${Math.round(o.value).toLocaleString('en-ZA').replace(/[  ]/g, ' ')} off`;
}

export const dateText = (ms: number) => new Date(ms).toLocaleDateString('en-ZA', { day: 'numeric', month: 'long', year: 'numeric' });

/** When a code given now stops working. */
export function expiresFor(o: VoucherOffer, now = Date.now()): number {
  if (o.expiry.kind === 'date') return o.expiry.date;
  const end = new Date(now + o.expiry.days * 86_400_000);
  end.setHours(23, 59, 0, 0);
  return end.getTime();
}

/** Can this offer be given out right now? */
export function offerLive(o: VoucherOffer, now = Date.now()): boolean {
  if (o.status !== 'active') return false;
  if (o.expiry.kind === 'date' && o.expiry.date <= now) return false;
  if (o.maxIssued && o.stats.issued >= o.maxIssued) return false;
  return true;
}

/** MEL-THAN-7K3Q: the prefix, four letters of their name, four random characters. */
export function makeCode(prefix: string, name: string): string {
  const p = (prefix || 'MEL').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || 'MEL';
  const n = (name || 'X').toUpperCase().normalize('NFKD').replace(/[^A-Z]/g, '').slice(0, 4).padEnd(4, 'X');
  const taken = new Set(voucherDoc.get().map((v) => v.code));
  for (;;) {
    const r = [...randomBytes(4)].map((b) => ALPHABET[b % ALPHABET.length]).join('');
    const code = `${p}-${n}-${r}`;
    if (!taken.has(code)) return code;
  }
}

/** Give a lead a code for an offer (the same one again if they already have it). */
export function issueVoucher(o: VoucherOffer, rec: Pick<DataRecord, 'key' | 'sourceId' | 'name' | 'fields'>, opts: { preview?: boolean } = {}): Voucher {
  const now = Date.now();
  const existing = voucherDoc.get().find((v) => v.offerId === o.id && v.leadKey === rec.key && v.sourceId === rec.sourceId && v.status === 'issued' && v.expiresAt > now);
  const v: Voucher = existing || {
    code: makeCode(o.prefix, (rec.fields.first_name || rec.name).split(/\s+/)[0]),
    offerId: o.id, sourceId: rec.sourceId, leadKey: rec.key, leadName: rec.name,
    issuedAt: now, expiresAt: expiresFor(o, now), status: 'issued', referred: [],
    ...(opts.preview ? { preview: true } : {}),
  };
  if (!existing) {
    voucherDoc.get().unshift(v);
    voucherDoc.save();
    if (!opts.preview) {
      o.stats.issued++;
      offerDoc.save();
      log('system', 'approve', `Voucher ${v.code} (${valueText(o)} ${o.appliesTo}) given to ${rec.name}, valid until ${dateText(v.expiresAt)}.`);
      noteJourney(rec.sourceId, rec.key, { dir: 'note', ch: 'thuso', title: `Voucher ${v.code}: ${valueText(o)} ${o.appliesTo}`, detail: `Valid until ${dateText(v.expiresAt)}` });
    }
  }
  // On the record, so agents and messages can mention it.
  setRecordField(rec.sourceId, rec.key, 'voucher_code', v.code);
  setRecordField(rec.sourceId, rec.key, 'voucher_value', `${valueText(o)} ${o.appliesTo}`);
  setRecordField(rec.sourceId, rec.key, 'voucher_expires', dateText(v.expiresAt));
  return v;
}

/** Merge fields for a voucher email. */
export function voucherVars(v: Pick<Voucher, 'code' | 'expiresAt'>, o: VoucherOffer): Record<string, string> {
  return { voucher_code: v.code, voucher_value: valueText(o), voucher_for: o.appliesTo, voucher_expires: dateText(v.expiresAt) };
}

/** The offer an agent should give this lead: live, not one they already hold, personal (days) before a promotion (date). */
export function bestOfferFor(rec: Pick<DataRecord, 'key' | 'sourceId'>, preferId?: string): VoucherOffer | null {
  const now = Date.now();
  const held = new Set(voucherDoc.get().filter((v) => v.leadKey === rec.key && v.sourceId === rec.sourceId).map((v) => v.offerId));
  if (preferId) {
    const o = getOffer(preferId);
    return o && offerLive(o, now) && !held.has(o.id) ? o : null;
  }
  return offerDoc.get()
    .filter((o) => offerLive(o, now) && !held.has(o.id))
    .sort((a, b) => Number(a.expiry.kind === 'date') - Number(b.expiry.kind === 'date') || b.createdAt - a.createdAt)[0] || null;
}

/** For the agents: what can be offered, in words (they never make up a code or an amount). */
export function offersText(): string {
  const live = offerDoc.get().filter((o) => offerLive(o));
  if (!live.length) return '';
  return `Vouchers the academy gives (a colleague's system issues the code; never invent one):\n${live.map((o) => `- ${o.name}: ${valueText(o)} ${o.appliesTo}, ${o.expiry.kind === 'date' ? `until ${dateText(o.expiry.date)}` : `valid ${o.expiry.days} days from when it is given`}${o.shareable ? ', can be passed on to a friend' : ''}`).join('\n')}`;
}

/* ── The team ─────────────────────────────────────────────────────────────── */

export function saveOffer(input: Partial<VoucherOffer> & { name: string }): VoucherOffer {
  const prev = input.id ? getOffer(input.id) : null;
  const now = Date.now();
  const kind = input.kind === 'percent' ? 'percent' : input.kind === 'amount' ? 'amount' : prev?.kind || 'amount';
  const value = Math.max(1, Math.min(kind === 'percent' ? 100 : 1_000_000, Number(input.value ?? prev?.value ?? 500) || 500));
  const expiry = input.expiry && input.expiry.kind === 'date' && Number(input.expiry.date) > 0
    ? { kind: 'date' as const, date: Number(input.expiry.date) }
    : input.expiry && input.expiry.kind === 'days'
      ? { kind: 'days' as const, days: Math.max(1, Math.min(365, Math.round(Number(input.expiry.days) || 14))) }
      : prev?.expiry || { kind: 'days' as const, days: 14 };
  const changedTerms = !prev || prev.kind !== kind || prev.value !== value || JSON.stringify(prev.expiry) !== JSON.stringify(expiry) || (input.body !== undefined && input.body !== prev.body) || (input.subject !== undefined && input.subject !== prev.subject);
  const o: VoucherOffer = {
    id: prev?.id || nid('vof'),
    name: input.name.trim().slice(0, 60) || prev?.name || 'Voucher',
    kind, value, expiry,
    appliesTo: (input.appliesTo ?? prev?.appliesTo ?? 'the registration fee').trim().slice(0, 80) || 'the registration fee',
    shareable: input.shareable ?? prev?.shareable ?? true,
    prefix: (input.prefix ?? prev?.prefix ?? 'MEL').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || 'MEL',
    subject: (input.subject ?? prev?.subject ?? DEFAULT_SUBJECT).trim().slice(0, 160),
    body: (input.body ?? prev?.body ?? DEFAULT_BODY).replace(/\r\n/g, '\n').trim().slice(0, 3000),
    // New terms go back to draft: a person approves what is given away.
    status: input.status === 'paused' ? 'paused' : prev && !changedTerms ? prev.status : 'draft',
    maxIssued: input.maxIssued === null ? null : Number(input.maxIssued) > 0 ? Math.round(Number(input.maxIssued)) : prev?.maxIssued ?? null,
    approvedBy: prev && !changedTerms ? prev.approvedBy : undefined,
    createdAt: prev?.createdAt || now,
    updatedAt: now,
    stats: prev?.stats || { issued: 0, redeemed: 0, shared: 0 },
  };
  const list = offerDoc.get();
  const i = list.findIndex((x) => x.id === o.id);
  if (i >= 0) list[i] = o; else list.unshift(o);
  offerDoc.save();
  return o;
}

export function setOfferStatus(id: string, status: VoucherOffer['status'], by: string): VoucherOffer | null {
  const o = getOffer(id);
  if (!o) return null;
  o.status = status;
  if (status === 'active') o.approvedBy = by;
  o.updatedAt = Date.now();
  offerDoc.save();
  return o;
}

export function deleteOffer(id: string): boolean {
  const before = offerDoc.get().length;
  offerDoc.set(offerDoc.get().filter((o) => o.id !== id));
  return offerDoc.get().length < before;
}

/** The team marks a code as used (at enrolment). One that had expired can be too: the team honoured it, and it
 *  says so. */
export function redeemVoucher(code: string, by: string, now = Date.now()): { voucher: Voucher | null; error?: string } {
  const v = findVoucher(code);
  if (!v) return { voucher: null, error: 'No voucher with that code.' };
  if (v.status === 'redeemed') return { voucher: v, error: `Already used on ${dateText(v.redeemedAt || 0)}.` };
  if (v.status === 'cancelled') return { voucher: v, error: 'That voucher was cancelled.' };
  v.status = 'redeemed';
  v.redeemedAt = now;
  v.redeemedBy = by;
  if (v.expiresAt < now) v.usedLate = true;
  voucherDoc.save();
  const o = getOffer(v.offerId);
  if (o) { o.stats.redeemed++; offerDoc.save(); }
  if (getRecord(v.sourceId, v.leadKey)) setRecordField(v.sourceId, v.leadKey, 'voucher_redeemed', 'yes');
  log('system', 'approve', `Voucher ${v.code} used (${v.leadName})${v.usedLate ? `, after it expired on ${dateText(v.expiresAt)}` : ''}.`);
  return { voucher: v };
}

/** They paid (Registration paid in the dialer): the voucher they hold counts as used, without anyone marking it.
 *  The latest one still valid; one that had already expired stays expired. Returns its code, or ''. */
export function usedAtPayment(sourceId: string, key: string, stage: string, now = Date.now()): string {
  const v = voucherDoc.get()
    .filter((x) => x.sourceId === sourceId && x.leadKey === key && x.status === 'issued' && !x.preview && x.expiresAt >= now)
    .sort((a, b) => b.issuedAt - a.issuedAt)[0];
  if (!v) return '';
  const r = redeemVoucher(v.code, `the dialer (${stage})`);
  if (r.error) return '';
  noteJourney(sourceId, key, { dir: 'note', ch: 'dialer', title: `Voucher ${v.code} used: they reached ${stage} in the dialer` });
  return v.code;
}

export function cancelVoucher(code: string): boolean {
  const v = findVoucher(code);
  if (!v || v.status !== 'issued') return false;
  v.status = 'cancelled';
  voucherDoc.save();
  return true;
}

/** A friend opened a shared voucher and left their details: they become a lead, with the code. */
export async function claimShared(code: string, friend: { name: string; email: string; phone: string; interest?: string }): Promise<{ ok: boolean; error?: string; first?: string; sample?: boolean }> {
  const v = findVoucher(code);
  const o = v ? getOffer(v.offerId) : null;
  if (!v || !o) return { ok: false, error: 'That voucher does not exist.' };
  if (!o.shareable) return { ok: false, error: 'This voucher cannot be passed on.' };
  if (v.status !== 'issued' || v.expiresAt < Date.now()) return { ok: false, error: 'This voucher has been used or has expired.' };
  if (!friend.name.trim() || (!/@/.test(friend.email) && friend.phone.replace(/\D/g, '').length < 9)) return { ok: false, error: 'Leave your name and an email or phone number.' };
  // A team member's sample voucher: show what would happen, create nobody.
  if (v.preview) return { ok: true, first: friend.name.trim().split(/\s+/)[0], sample: true };
  const { receiveLead } = await import('@/lib/engine/agentTriggers');
  const r = await receiveLead({
    full_name: friend.name.trim().slice(0, 80), email: friend.email.trim().slice(0, 120), phone_number: friend.phone.trim().slice(0, 30),
    interest: (friend.interest || '').slice(0, 80), source: `Referral from ${v.leadName}`, voucher_code: v.code, referred_by: v.leadName,
  });
  // The friend's record carries the voucher too, so the agents can mention it.
  setRecordField(r.record.sourceId, r.record.key, 'voucher_value', `${valueText(o)} ${o.appliesTo}`);
  setRecordField(r.record.sourceId, r.record.key, 'voucher_expires', dateText(v.expiresAt));
  if (!v.referred.includes(r.record.key)) {
    v.referred.push(r.record.key);
    voucherDoc.save();
    o.stats.shared++;
    offerDoc.save();
  }
  log('system', 'lms', `${r.record.name} claimed ${v.leadName}'s voucher ${v.code} and is now a lead.`);
  return { ok: true, first: r.record.name.split(/\s+/)[0] };
}

/* ── Reminders that a voucher ends soon ───────────────────────────────────── */

/* Three days before a voucher ends, and on its last day, the person gets a
 * short email with their code (the same voucher card). Never once they reach
 * Registration paid in the dialer (won), used the code, unsubscribed, or the
 * sales team closed them; asked fresh from the dialer before each one. Still
 * while an advisor is talking to them: it helps them close. Off until a person
 * switches it on, having read the two texts. */

const DAY = 86_400_000;
const sastDay = (t: number) => new Date(t).toLocaleDateString('en-CA', { timeZone: 'Africa/Johannesburg' });
const sastHour = (t: number) => Number(new Date(t).toLocaleString('en-GB', { timeZone: 'Africa/Johannesburg', hour: '2-digit', hour12: false }));

export const REMINDER_TEXTS: Pick<VoucherReminders, 'soon' | 'last'> = {
  soon: {
    subject: '{{first_name}}, your voucher is valid until {{voucher_expires}}',
    body: `Hi {{first_name}},

A quick reminder: the voucher in your name, {{voucher_value}} {{voucher_for}}, is valid until {{voucher_expires}}.

If you are still deciding, reply with any question and we will gladly help. When you are ready, give your code when you apply.`,
  },
  last: {
    subject: '{{first_name}}, your voucher can be used until today',
    body: `Hi {{first_name}},

Your voucher, {{voucher_value}} {{voucher_for}}, can still be used today, {{voucher_expires}}. After today it no longer works.

If something is holding you back, reply and tell us: we are happy to help.`,
  },
};

export function voucherReminders(tenantId?: string): VoucherReminders {
  const m = meta(tenantId);
  const r = m.voucherReminders;
  return { on: Boolean(r?.on), soon: r?.soon || REMINDER_TEXTS.soon, last: r?.last || REMINDER_TEXTS.last, by: r?.by, at: r?.at, sent: r?.sent || 0 };
}

export function saveVoucherReminders(input: { on?: boolean; soon?: { subject?: string; body?: string }; last?: { subject?: string; body?: string } }, by: string): VoucherReminders {
  const prev = voucherReminders();
  const text = (x: { subject?: string; body?: string } | undefined, was: { subject: string; body: string }) => ({
    subject: String(x?.subject ?? was.subject).trim().slice(0, 160) || was.subject,
    body: String(x?.body ?? was.body).replace(/\r\n/g, '\n').trim().slice(0, 2000) || was.body,
  });
  const on = input.on ?? prev.on;
  const switchedOn = on && !prev.on;
  const next: VoucherReminders = { on, soon: text(input.soon, prev.soon), last: text(input.last, prev.last), sent: prev.sent, by: switchedOn ? by : prev.by, at: switchedOn ? Date.now() : prev.at };
  meta().voucherReminders = next;
  metaDoc.save();
  if (on !== prev.on) log('system', 'info', `${by} switched ${on ? 'on' : 'off'} the reminders that a voucher ends soon.`);
  return next;
}

/** Which reminder a voucher is due now, if any: 'last' on its last day, 'soon' from 3 days before (for a voucher given at least 5 days before it ends). */
export function reminderDue(v: Voucher, now = Date.now()): 'soon' | 'last' | null {
  if (v.status !== 'issued' || v.preview || v.expiresAt <= now) return null;
  if (sastDay(now) === sastDay(v.expiresAt)) return v.reminded?.last ? null : 'last';
  if (v.expiresAt - now <= 3 * DAY && v.expiresAt - v.issuedAt >= 5 * DAY && !v.reminded?.soon) return 'soon';
  return null;
}

/** A reminder as a saved message, with the voucher card under it. */
export function reminderMessage(kind: 'soon' | 'last', cfg = voucherReminders()): NurtureMessage {
  const now = Date.now();
  return {
    id: `vrm_${kind}`, name: kind === 'soon' ? 'Voucher reminder: 3 days before it ends' : 'Voucher reminder: its last day', stage: 'offer', audience: 'everyone', programme: '', channel: 'email',
    subject: cfg[kind].subject, body: cfg[kind].body, cta: { target: 'apply', label: 'Use my voucher' }, resourceIds: [],
    status: 'approved', expiresAt: null, origin: 'person', check: { pass: true, notes: [] }, createdAt: now, updatedAt: now, stats: { sent: 0, opened: 0, clicked: 0 },
  };
}

/** Vouchers that get a reminder in the next three days (for the Vouchers tab). */
export function remindersComing(now = Date.now()): number {
  return listVouchers().filter((v) => v.status === 'issued' && v.expiresAt > now && v.expiresAt - now <= 3 * DAY && !(v.reminded?.soon && v.reminded?.last)).length;
}

/** Sends the reminders that are due, a few at a time, between 08:00 and 18:00 in South Africa. Returns how many went. */
export async function pumpVoucherReminders(tenantId = currentTenantId(), now = Date.now()): Promise<number> {
  const cfg = voucherReminders(tenantId);
  if (!cfg.on || !liveAllowed(getTenantIntegrations(tenantId).liveOutreachEnabled)) return 0;
  const hour = sastHour(now);
  if (hour < 8 || hour >= 18) return 0;
  const due = voucherDoc.get(tenantId).filter((v) => reminderDue(v, now));
  if (!due.length || reminding.has(tenantId)) return 0;
  reminding.add(tenantId);
  try {
    return await remindNow(due, cfg, tenantId, now);
  } finally {
    reminding.delete(tenantId);
  }
}

const reminding = new Set<string>();

async function remindNow(due: Voucher[], cfg: VoucherReminders, tenantId: string, now: number): Promise<number> {
  const { sendLibraryMessage } = await import('./library');
  const { campaignSender } = await import('./campaigns');
  const { checkStanding } = await import('./pipeline');
  let sent = 0;
  for (const v of due.slice(0, 6)) {
    const kind = reminderDue(v, now)!;
    // Once each, whatever happens: never two of the same.
    const mark = () => { v.reminded = { ...(v.reminded || {}), [kind]: now }; voucherDoc.save(tenantId); };
    const o = getOffer(v.offerId);
    let rec = getRecord(v.sourceId, v.leadKey);
    if (!o || !rec || rec.fields.preview === 'yes' || rec.fields.opted_out === 'yes' || !rec.email) { mark(); continue; }
    // Where they are in the dialer now: paid (won) or closed by the team means no reminder.
    if (rec.sourceId === LEADS_SOURCE_ID) await checkStanding(rec.sourceId, rec.key).catch(() => null);
    rec = getRecord(v.sourceId, v.leadKey) || rec;
    const f = rec.fields;
    if (f.dialer_closed === 'yes' || f.dialer_pipeline === 'enrolled' || /^(enrolled|registered|student)$/i.test(f.status || '') || f.voucher_redeemed === 'yes') { mark(); continue; }
    const r = await sendLibraryMessage({ rec, msg: reminderMessage(kind, cfg), sender: campaignSender(), voucher: { code: v.code, expiresAt: v.expiresAt, offer: o }, taskId: `voucher_${v.code}` });
    // The mail server said "not now": the rest wait for the next round.
    if (r.throttled) break;
    mark();
    if (r.ok) {
      sent++;
      log('system', 'email', `Reminded ${rec.name} that voucher ${v.code} ${kind === 'last' ? 'ends today' : `ends on ${dateText(v.expiresAt)}`}.`);
    } else if (!r.skipped) {
      log('system', 'info', `The reminder for voucher ${v.code} (${rec.name}) could not be sent: ${r.error || r.detail}.`);
    }
  }
  if (sent) { const m = meta(tenantId); m.voucherReminders = { ...voucherReminders(tenantId), sent: (cfg.sent || 0) + sent }; metaDoc.save(tenantId); }
  return sent;
}

/* ── Starters ─────────────────────────────────────────────────────────────── */

const DEFAULT_SUBJECT = '{{first_name}}, a voucher for you: {{voucher_value}} {{voucher_for}}';
const DEFAULT_BODY = `Hi {{first_name}},

Thank you for taking the time to look at what studying with us could mean for you. We'd like to make starting a little easier, so here is a voucher in your name: {{voucher_value}} {{voucher_for}}.

Use your code when you apply. It is valid until {{voucher_expires}}, and if someone close to you is thinking about tech too, you can pass it on to them.`;

/** Two drafts to start from (nothing is given away until a person makes them active). */
export function seedStarterOffers(now = new Date()): VoucherOffer[] {
  if (offerDoc.get().length) return [];
  const year = now.getMonth() === 11 && now.getDate() > 1 ? now.getFullYear() + 1 : now.getFullYear();
  const bfEnd = new Date(year, 10, 30, 23, 59).getTime();
  return [
    saveOffer({ name: 'Thank-you voucher', kind: 'amount', value: 500, appliesTo: 'the registration fee', expiry: { kind: 'days', days: 14 }, shareable: true, prefix: 'MEL' }),
    saveOffer({
      name: 'Black Friday', kind: 'amount', value: 1000, appliesTo: 'the registration fee', expiry: { kind: 'date', date: bfEnd }, shareable: true, prefix: 'BF',
      subject: 'Black Friday, {{first_name}}: {{voucher_value}} {{voucher_for}}',
      body: `Hi {{first_name}},\n\nFor Black Friday we are giving everyone who has been thinking about studying with us {{voucher_value}} {{voucher_for}}, and this one is in your name.\n\nUse your code when you apply. It is valid until {{voucher_expires}}. If a friend or family member is thinking about tech too, you can pass it on to them.`,
    }),
  ];
}
