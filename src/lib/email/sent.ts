import { randomUUID } from 'node:crypto';
import { tenantDoc } from '@/lib/engine/tenantDoc';
import { currentTenantId } from '@/lib/auth/tenantContext';

/* Which emails in the mailbox are answers to Thuso.
 *
 * Thuso reads replies in the same mailbox the team uses for everything else:
 * forwards, meeting invitations, people who are also in Moodle or the leads
 * list. An email is Thuso's to answer only when it is a reply to an email
 * Thuso sent: its In-Reply-To or References header names one of Thuso's
 * Message-IDs. Each email Thuso sends gets an ID marked ".thuso@" and is
 * remembered here. Replies to emails sent before IDs were kept (12 Dec 2026)
 * are recognised by their "Re:" subject, against what Thuso sent that lead.
 * Anything else is left for a person, unread by the agents. */

const KEEP_DAYS = 180;
const MAX = 40_000;

const sentDoc = tenantDoc<Record<string, number>>('sent-message-ids', () => ({}));

const norm = (id: string) => id.trim().toLowerCase().replace(/^<|>$/g, '');

/** A Message-ID for an email Thuso sends, at the sender's own domain. */
export function newMessageId(fromAddress: string): string {
  const domain = (fromAddress.match(/@([a-z0-9.-]+)/i)?.[1] || 'thuso.local').toLowerCase();
  return `<${randomUUID()}.thuso@${domain}>`;
}

/** Remember an email Thuso sent. */
export function rememberSent(messageId: string | null | undefined, tenantId = currentTenantId(), now = Date.now()): void {
  if (!messageId) return;
  const all = sentDoc.get(tenantId);
  all[norm(messageId)] = now;
  const ids = Object.keys(all);
  if (ids.length > MAX) {
    const cut = now - KEEP_DAYS * 86_400_000;
    for (const k of ids) if (all[k] < cut) delete all[k];
    const left = Object.entries(all).sort((a, b) => a[1] - b[1]);
    for (const [k] of left.slice(0, Math.max(0, left.length - MAX))) delete all[k];
  }
  sentDoc.save(tenantId);
}

/** The Message-IDs an email answers: its In-Reply-To, then its References. */
export function answeredIds(mail: { inReplyTo?: string; references?: string | string[] }): string[] {
  const refs = Array.isArray(mail.references) ? mail.references : mail.references ? String(mail.references).split(/\s+/) : [];
  return [mail.inReplyTo || '', ...refs].map(norm).filter(Boolean);
}

/** "Re: Re: Your place in Data Science" → "your place in data science". A forward ("Fwd:") stays a forward. */
export function threadSubject(subject: string): string {
  return subject.trim().replace(/^((re|aw|sv|antw)\s*(\[\d+\])?\s*:\s*)+/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Is this email a reply to one Thuso sent? Pure, given what Thuso sent: `sentIds` (its Message-IDs) and
 * `sentSubjects` (subjects Thuso sent to this sender, for replies to emails from before IDs were kept).
 */
export function isReplyToThuso(mail: { inReplyTo?: string; references?: string | string[]; subject?: string }, known: { sentIds: (id: string) => boolean; sentSubjects: string[] }): boolean {
  const ids = answeredIds(mail);
  if (ids.some((id) => /\.thuso@/.test(id) || known.sentIds(id))) return true;
  const subject = String(mail.subject || '').trim();
  // Only a reply ("Re: ...") to something we sent them, never a forward or a new email.
  if (!/^(re|aw|sv|antw)\s*(\[\d+\])?\s*:/i.test(subject)) return false;
  const thread = threadSubject(subject);
  // Against threads Thuso started: its own "Re:" answers were to someone else's email (a forward, an invitation).
  const started = known.sentSubjects.filter((s) => !/^(re|aw|sv|antw)\s*(\[\d+\])?\s*:/i.test(s.trim()));
  return Boolean(thread) && !/^(fwd?|fw)\s*:/i.test(thread) && started.some((s) => threadSubject(s) === thread);
}

/** Did Thuso send the email with this ID? */
export function sentByThuso(id: string, tenantId = currentTenantId()): boolean {
  return norm(id) in sentDoc.get(tenantId);
}

export function hydrateSent(tenantId = currentTenantId()) {
  return sentDoc.hydrate(tenantId);
}
