import type { DataRecord } from '@/lib/types';
import { tenantDoc } from '@/lib/engine/tenantDoc';
import { appendConversation, listRecords, setRecordField } from '@/lib/data/records';
import { LEADS_SOURCE_ID } from '@/lib/data/sources';
import { getTenantIntegrations } from '@/lib/auth/accounts';
import { currentTenantId } from '@/lib/auth/tenantContext';
import { liveAllowed, sendingPaused } from '@/lib/email/pause';
import { log as storeLog } from '@/lib/engine/store';
import { accountTrouble, manychat, samePhoneKey } from '@/lib/messaging/manychat';
import { noteFine, noteProblem } from '@/lib/engine/problems';
import { discordWebhook, postDiscordNote } from './qualify';
import { LEAD_TAG, STOP_TAG, isStopTag, optOutWords, tagList } from './waTags';
import { mediaIn, readMedia, spokenWords } from './waMedia';

/* What Thuso's leads type on WhatsApp.
 *
 * Thuso's leads stay with Thuso: every lead it messages is tagged thuso_lead
 * in ManyChat, and ManyChat's Default Reply passes what they type to
 * /api/webhooks/whatsapp-reply instead of to another bot. People send a
 * thought in three messages, so Thuso waits until they have stopped typing,
 * then answers once, on WhatsApp, as Naledi or Zinhle. Anything it cannot
 * answer (nobody matches, autopilot is off, an answer is stuck waiting for
 * approval) goes to the team's Discord, so nobody is left unanswered.
 *
 * A voice note, picture or file arrives as a link to it (ManyChat keeps the
 * file): before anything else, the link is replaced by what they said or
 * showed (waMedia), so a voice note is answered like a typed message. */

const log: typeof storeLog = (actor, level, text, extra = {}) => storeLog(actor, level, text, { dept: 'admissions', ...extra });

interface Chat { id: string; phone: string; name: string; texts: string[]; firstAt: number; lastAt: number; nextTry: number; told?: boolean }
const inbox = tenantDoc<Record<string, Chat>>('whatsapp-inbox', () => ({}));

export const QUIET_MS = 20_000;
const WINDOW_MS = 23.5 * 3_600_000; // WhatsApp's 24 hours, with room to spare
const MAX_CHATS = 500;
const NOT_TEXT = '(They sent something that did not come through here: perhaps a voice note, picture or file.)';

export interface Incoming { id: string; phone: string; name: string; text: string }

const str = (v: unknown, max: number) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim().slice(0, max) : '');

/** What ManyChat sent (its Full Contact Data, or our own short JSON). Null when there is no contact in it. */
export function readIncoming(body: Record<string, unknown>): Incoming | null {
  const id = str(body.subscriber_id ?? body.contact_id ?? body.user_id ?? body.id, 40);
  if (!/^\d{3,25}$/.test(id)) return null;
  return {
    id,
    phone: str(body.whatsapp_phone, 30) || str(body.phone, 30),
    name: str(body.name, 80) || [str(body.first_name, 40), str(body.last_name, 40)].filter(Boolean).join(' '),
    text: str(body.text ?? body.last_input_text ?? body.message, 1500),
  };
}

/** Keeps a message until they have stopped typing. The same text again within seconds is a repeat delivery, not a second message. */
/** When ManyChat last passed on something a lead typed (0: never), so the team can see WhatsApp replies are arriving. */
const seen = tenantDoc<{ lastAt: number }>('whatsapp-inbox-seen', () => ({ lastAt: 0 }));
export function lastWhatsAppReply(tenantId = currentTenantId()): number {
  return seen.get(tenantId).lastAt || 0;
}

export function receive(m: Incoming, tenantId = currentTenantId(), now = Date.now()): boolean {
  // A message picked up late (catchUpWhatsApp) carries its own time, which never moves this back.
  seen.set({ lastAt: Math.max(seen.get(tenantId).lastAt || 0, now) }, tenantId);
  const all = inbox.get(tenantId);
  const text = m.text || NOT_TEXT;
  const chat = all[m.id];
  if (!chat && Object.keys(all).length >= MAX_CHATS) { log('system', 'error', 'Too many WhatsApp messages are waiting; a new one was not kept.'); return false; }
  const c: Chat = chat || { id: m.id, phone: m.phone, name: m.name, texts: [], firstAt: now, lastAt: now, nextTry: 0 };
  if (c.texts.at(-1) === text && now - c.lastAt < 10_000) return true;
  c.texts = [...c.texts, text].slice(-12);
  c.phone = m.phone || c.phone;
  c.name = m.name || c.name;
  c.lastAt = now;
  all[m.id] = c;
  inbox.save(tenantId);
  return true;
}

/** The lead this contact is: the one Thuso messaged, a recent test, or the only lead with that number. */
export function leadFor(id: string, phone: string, now = Date.now()): DataRecord | null {
  const leads = listRecords(LEADS_SOURCE_ID);
  const mine = leads.filter((r) => r.fields.manychat_id === id);
  const test = mine.find((r) => r.fields.preview === 'yes' && now - Date.parse(r.fields.whatsapp_test_at || '') < 24 * 3_600_000);
  if (test) return test;
  const real = mine.find((r) => r.fields.preview !== 'yes');
  if (real) return real;
  const key = samePhoneKey(phone);
  if (key.length < 9) return null;
  const same = leads.filter((r) => r.fields.preview !== 'yes' && samePhoneKey(r.phone) === key);
  return same.length === 1 ? same[0] : null;
}

const busy = new Set<string>();

/** Answers everyone who has stopped typing. Called every few seconds. */
export async function pumpWaReplies(tenantId = currentTenantId(), now = Date.now()): Promise<number> {
  const all = inbox.get(tenantId);
  const due = Object.values(all).filter((c) => c.lastAt <= now - QUIET_MS && c.nextTry <= now);
  if (!due.length || busy.has(tenantId)) return 0;
  busy.add(tenantId);
  let answered = 0;
  try {
    const tell = (text: string) => postDiscordNote(discordWebhook(tenantId), text);
    for (const c of due) {
      await readLinks(c, tenantId, tell, now);
      const texts = c.texts.slice();
      const said = texts.join('\n');
      const quote = said.replace(/\s+/g, ' ').slice(0, 400);
      const rec = leadFor(c.id, c.phone, now);
      // Only what was handled is taken out: something typed meanwhile stays.
      const done = () => {
        const cur = all[c.id];
        if (!cur) return;
        cur.texts = cur.texts.slice(texts.length);
        if (!cur.texts.length) delete all[c.id]; else { cur.firstAt = now; cur.nextTry = 0; cur.told = false; }
        inbox.save(tenantId);
      };
      if (!rec) {
        done();
        log('system', 'error', `A WhatsApp from ${c.name || c.phone || 'someone'} could not be matched to one lead, so nobody answered it.`);
        await tell(`💬 **WhatsApp needs a person:** ${c.name || 'someone'}${c.phone ? ` (${c.phone})` : ''} wrote to Thuso, but I could not match them to one lead. They said: "${quote}". Please answer in ManyChat.`);
        continue;
      }
      if (rec.fields.manychat_id !== c.id) setRecordField(rec.sourceId, rec.key, 'manychat_id', c.id);
      // "Stop" is done at once, whatever else is going on, and is never argued with.
      const out = texts.map((t) => optOutWords(spokenWords(t))).reduce((a, b) => (a === 'all' || b === 'all' ? 'all' : a || b), null);
      if (out) { done(); await optOut(rec, c, said, out, tenantId); continue; }
      // A number they typed is the number to call them on (many chat on one number and take calls on another).
      await import('./askNumber').then((x) => x.numberFromChat(rec, said, 'on WhatsApp', tenantId, now)).catch(() => '');
      // When ManyChat could not pass something on, it shows their last typed message again: not answered a second time.
      const stale = texts.length === 1 && said.length > 12 && said === rec.fields.whatsapp_last_text;
      const { dispatchWhatsAppReply } = await import('@/lib/engine/agentTriggers');
      const r = await dispatchWhatsAppReply(rec, stale ? NOT_TEXT : said, { contactId: c.id, at: c.lastAt });
      if (r !== 'busy') setRecordField(rec.sourceId, rec.key, 'whatsapp_last_text', said.slice(0, 1500));
      const test = rec.fields.preview === 'yes' ? '[TEST] ' : '';
      if (r === 'started') { done(); answered++; continue; }
      if (r === 'nobody') {
        done();
        await tell(`💬 ${test}**WhatsApp needs a person:** ${rec.name} wrote, and no agent may answer (Autopilot for Admissions or the reply agent is off, or they unsubscribed). They said: "${quote}". Please answer in ManyChat.`);
        continue;
      }
      // Busy: their last message is still being answered. After half an hour the team hears; after a day it is too late for WhatsApp.
      if (!c.told && now - c.firstAt > 30 * 60_000) {
        c.told = true;
        await tell(`💬 ${test}**WhatsApp is waiting:** ${rec.name} wrote again while an earlier answer is not finished (it may need your approval in Thuso's Inbox). They said: "${quote}".`);
      }
      if (now - c.firstAt > WINDOW_MS) { done(); log('system', 'error', `${rec.name}'s WhatsApp was not answered within a day.`); continue; }
      c.nextTry = now + 60_000;
      inbox.save(tenantId);
    }
  } finally {
    busy.delete(tenantId);
  }
  return answered;
}

/* WhatsApps that never reached Thuso.
 *
 * ManyChat passes each message on once. While the server was down, full or
 * starting, it got no answer and gave up, and nobody was answered. So after a
 * start (or a pause in the ticks), each of Thuso's WhatsApp contacts is looked
 * up in ManyChat: when they last wrote, and what. A message from after Thuso
 * went quiet, still within WhatsApp's 24 hours, that Thuso does not have, is
 * taken in as if it had just arrived (with the time they wrote it) and is
 * answered the usual way. Only Thuso's own chats: tagged thuso_lead, not with
 * another bot or a person, not stopped. ManyChat keeps only the last message:
 * that is the one answered. */

const catching = new Set<string>();
const at = (v: string | null | undefined) => { const t = Date.parse(v || ''); return Number.isFinite(t) ? t : 0; };

export async function catchUpWhatsApp(since: number, tenantId = currentTenantId(), now = Date.now(), o: { max?: number; spacingMs?: number } = {}): Promise<{ asked: number; picked: string[] }> {
  const done = { asked: 0, picked: [] as string[] };
  const ti = getTenantIntegrations(tenantId);
  const key = (ti.manychatApiKey || '').trim();
  if (!key || catching.has(tenantId)) return done;
  catching.add(tenantId);
  try {
    const from = Math.max(since - 60_000, now - WINDOW_MS);
    const leaveOut = tagList(ti.whatsappFollowups?.leaveOutTags);
    const seenIds = new Set<string>();
    const contacts = listRecords(LEADS_SOURCE_ID)
      .filter((r) => /^\d{3,25}$/.test(r.fields.manychat_id || '') && r.fields.preview !== 'yes' && r.fields.whatsapp_stopped !== 'yes' && r.fields.opted_out !== 'yes')
      .sort((a, b) => Math.max(at(b.fields.whatsapp_last_at), b.updatedAt || 0) - Math.max(at(a.fields.whatsapp_last_at), a.updatedAt || 0))
      .filter((r) => !seenIds.has(r.fields.manychat_id) && seenIds.add(r.fields.manychat_id))
      .slice(0, o.max ?? 400);
    const mc = manychat(key, 8000);
    for (const rec of contacts) {
      const id = rec.fields.manychat_id;
      const r = await mc.info(id);
      done.asked++;
      if (!r.ok) {
        // ManyChat itself is not answering: tried again after the next pause or start.
        if (r.status === 0 || r.status === 401 || r.status === 403 || r.status === 429 || r.status >= 500 || accountTrouble(r.error)) break;
        continue;
      }
      const c = r.data;
      const tags = (c?.tags || []).map((t) => (t?.name || '').trim().toLowerCase());
      if (!c || !tags.includes(LEAD_TAG) || tags.some(isStopTag) || tags.some((t) => leaveOut.includes(t))) continue;
      const wrote = at(c.last_interaction);
      const text = String(c.last_input_text || '').trim().slice(0, 1500);
      if (!text || wrote <= from || wrote > now) continue;
      // Already had: answered, or waiting to be.
      if ((rec.fields.whatsapp_last_text || '').trim().endsWith(text)) continue;
      if (inbox.get(tenantId)[id]?.texts.includes(text)) continue;
      receive({ id, phone: String(c.whatsapp_phone || c.phone || rec.phone || ''), name: rec.name, text }, tenantId, wrote);
      done.picked.push(rec.name);
      if (o.spacingMs !== 0) await new Promise((res) => setTimeout(res, o.spacingMs ?? 120));
    }
    if (done.picked.length) {
      const n = done.picked.length;
      log('system', 'info', `${n} WhatsApp message${n === 1 ? '' : 's'} sent while Thuso could not be reached ${n === 1 ? 'was' : 'were'} picked up and answered: ${done.picked.join(', ')}.`);
      await postDiscordNote(discordWebhook(tenantId), `💬 **WhatsApp after the break:** ${n} ${n === 1 ? 'person' : 'people'} wrote while Thuso could not be reached. Thuso has picked up their last message and is answering now.`);
    }
  } finally {
    catching.delete(tenantId);
  }
  return done;
}

/** Voice notes, pictures and files ManyChat passed as a link: what they said or showed, in place of the link.
 *  Done once (kept if the answer has to wait); a video or document Thuso cannot open is the team's to look at. */
async function readLinks(c: Chat, tenantId: string, tell: (text: string) => Promise<unknown>, now: number): Promise<void> {
  for (const raw of c.texts.slice()) {
    const media = mediaIn(raw);
    if (!media) continue;
    const r = await readMedia(media, tenantId, now);
    // More may have come in meanwhile: only that message changes.
    const at = c.texts.indexOf(raw);
    if (at < 0) continue;
    c.texts[at] = r.text;
    inbox.save(tenantId);
    log('system', 'info', `${c.name || 'A lead'} sent ${r.log} on WhatsApp.`);
    if (media.kind === 'video' || media.kind === 'file') {
      await tell(`💬 **WhatsApp ${media.kind === 'video' ? 'video' : 'file'}:** ${c.name || 'someone'}${c.phone ? ` (${c.phone})` : ''} sent ${media.kind === 'video' ? 'a video' : `a ${media.ext.toUpperCase()} file`}, which Thuso cannot open. Please look at it in ManyChat.`);
    }
  }
}

/** They asked us to stop: no more WhatsApps (or nothing at all), said once. */
async function optOut(rec: DataRecord, c: Chat, said: string, what: 'whatsapp' | 'all', tenantId: string): Promise<void> {
  const why = what === 'all' ? 'asked on WhatsApp not to be contacted' : 'asked WhatsApp to stop';
  appendConversation(rec.sourceId, rec.key, 'them', said);
  setRecordField(rec.sourceId, rec.key, 'whatsapp_stopped', 'yes');
  setRecordField(rec.sourceId, rec.key, 'whatsapp_stopped_at', String(c.lastAt));
  const { stopWhatsAppAnswers } = await import('@/lib/engine/agentRuns');
  stopWhatsAppAnswers(rec.key, `They ${why}.`);
  if (what === 'all' && rec.fields.preview !== 'yes') {
    const { noteEngagement } = await import('./track');
    await noteEngagement({ t: tenantId, s: rec.sourceId, k: rec.key, m: 'wa_stop', x: 'unsub' }, 'unsub').catch(() => null);
  }
  log('system', 'info', `${rec.name} ${why}. No more WhatsApps go to them.`);
  const key = (getTenantIntegrations(tenantId).manychatApiKey || '').trim();
  if (key) {
    const r = await manychat(key).tag(c.id, STOP_TAG);
    if (!r.ok) log('system', 'error', `${rec.name} is stopped here, but ManyChat's tag ${STOP_TAG} could not be set: ${r.error}`);
  }
  await answerWhatsApp(c.id, c.lastAt, what === 'all' ? 'Done. We will not contact you again. All the best.' : 'Done. You will not get WhatsApp follow-ups from us again.', tenantId);
}

/** Sends the answer in the same chat, while WhatsApp still allows it. */
export async function answerWhatsApp(contactId: string, wroteAt: number, text: string, tenantId = currentTenantId(), now = Date.now()): Promise<{ ok: boolean; detail: string }> {
  const ti = getTenantIntegrations(tenantId);
  if (!liveAllowed(ti.liveOutreachEnabled)) return { ok: true, detail: sendingPaused() ? 'kept in the app (sending is paused)' : 'kept in the app (Live Outreach is off)' };
  const key = (ti.manychatApiKey || '').trim();
  if (!key) return { ok: false, detail: 'ManyChat is not connected' };
  if (!wroteAt || now - wroteAt > WINDOW_MS) return { ok: false, detail: 'too late: WhatsApp allows typed answers for 24 hours after they write' };
  const r = await manychat(key).sendText(contactId, text.trim().slice(0, 1500));
  if (r.ok) { noteFine('whatsapp_answer', tenantId, now); return { ok: true, detail: 'answered in the chat' }; }
  // Someone wrote and heard nothing on WhatsApp: the team sees who.
  const account = r.status === 401 || r.status === 403 || accountTrouble(r.error);
  noteProblem('whatsapp_answer', { why: r.error, sure: r.status > 0 && r.status < 500 && r.status !== 429, person: leadFor(contactId, '', now)?.name, critical: account || r.status === 0 || r.status >= 500 }, tenantId, now);
  // No answer: it may have gone, so it is not sent again by email.
  if (r.status === 0) return { ok: true, detail: 'sent, but ManyChat did not confirm it' };
  return { ok: false, detail: r.error };
}
