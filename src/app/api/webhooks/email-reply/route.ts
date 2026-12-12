import { NextResponse } from 'next/server';
import { runWithInboundAuth, runWithWebhookTenant } from '@/lib/auth/requestTenant';
import { handleInboundStudentReply } from '@/lib/engine/inboundReply';
import { autopilotForKinds, dispatchReply } from '@/lib/engine/agentTriggers';
import { isReplyToThuso, sentByThuso } from '@/lib/email/sent';
import { subjectsSentTo } from '@/lib/email/watch';
import { sessionFromRequest } from '@/lib/auth/accounts';
import { findRecordsByEmail } from '@/lib/data/records';
import { LEADS_SOURCE_ID } from '@/lib/data/sources';
import { appendMailReply, getState } from '@/lib/engine/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/* Inbound Email Reply Webhook
 * Accepts POST payloads from email forwarders (SendGrid Inbound Parse, Mailgun, Postmark,
 * Google Apps Script / Gmail filter, Zapier/Make) or the in-app "Log Student Reply" modal.
 */

export async function POST(req: Request) {
  // Email forwarders send the workspace inbound token; the in-app modal sends the staff session.
  return runWithInboundAuth(req, async (tid) => {
    try {
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const rawFrom = String(body.from || body.email || body.fromEmail || body.sender || '').trim();
      // Extract email if formatted as "Name <email@domain.com>"
      const match = rawFrom.match(/<([^>]+)>/);
      const fromEmail = (match ? match[1] : rawFrom).trim().toLowerCase();
      const fromName = String(body.fromName || body.name || (match ? rawFrom.replace(/<[^>]+>/, '').trim() : '') || '').trim();
      const subject = String(body.subject || '').trim();
      const text = String(body.text || body.body || body.strippedText || body['stripped-text'] || body.message || '').trim();

      if (!fromEmail || !text) {
        return NextResponse.json(
          { ok: false, error: 'Both `from` (or `email`) and `text` (or `body`) are required.' },
          { status: 400 },
        );
      }

      // Department agents hear the reply too: follow-up loops for this person stop, and reply-driven agents start.
      // A reply typed into the Inbox by a signed-in person is a test: it runs even with autopilot off.
      const manual = Boolean(sessionFromRequest(req));
      // From a forwarder, only a reply to an email Thuso sent is Thuso's (its In-Reply-To or References, else a
      // "Re:" subject of a thread Thuso started): anything else in the mailbox is left for a person, unread.
      const header = (k: string) => String(body[k] || (body.headers && typeof body.headers === 'object' ? (body.headers as Record<string, unknown>)[k] : '') || '').trim();
      const mail = { inReplyTo: header('inReplyTo') || header('In-Reply-To') || header('in-reply-to'), references: header('references') || header('References'), subject };
      if (!manual && !isReplyToThuso(mail, { sentIds: (id) => sentByThuso(id, tid), sentSubjects: subjectsSentTo(fromEmail) })) {
        return NextResponse.json({ ok: true, agentsStarted: 0, note: 'Not a reply to an email Thuso sent, so it was left for a person.' });
      }
      const agentsStarted = await dispatchReply(fromEmail, text, fromName || undefined, { subject: subject || undefined, manual }).catch(() => 0);

      // A lead (not a student) is answered by Admissions only; the student flow would treat them as enrolled.
      const isLead = findRecordsByEmail(fromEmail).some((r) => r.sourceId === LEADS_SOURCE_ID);
      const isLearner = getState().learners.some((l) => l.email.toLowerCase() === fromEmail);
      if (isLead && !isLearner) {
        appendMailReply(fromEmail, { from: `${fromName || fromEmail} <${fromEmail}>`, text, ts: Date.now() });
        return NextResponse.json({
          ok: true,
          agentsStarted,
          note: agentsStarted ? 'Passed to Admissions: the answer appears in the Inbox.' : 'Noted on the lead. No Admissions agent answers replies right now (check that Thabo is on).',
        });
      }
      // A student a department agent is answering (Student Support): the older reply flow would answer twice.
      if (agentsStarted && isLearner) {
        appendMailReply(fromEmail, { from: `${fromName || fromEmail} <${fromEmail}>`, text, ts: Date.now() });
        return NextResponse.json({ ok: true, agentsStarted, note: 'Passed to Student Support: the answer appears in the Inbox.' });
      }
      // The older Student Success answer: only when Student Success is picked by name in Settings → Autopilot, or for a person testing it.
      if (!manual && !autopilotForKinds(['student_success'], { chosen: true })) {
        if (isLearner) appendMailReply(fromEmail, { from: `${fromName || fromEmail} <${fromEmail}>`, text, ts: Date.now() });
        return NextResponse.json({ ok: true, agentsStarted, note: agentsStarted ? 'Passed to the department agents.' : 'Noted. Student Success is not on autopilot, so nobody answered.' });
      }
      const result = await handleInboundStudentReply({
        fromEmail,
        fromName: fromName || undefined,
        subject: subject || undefined,
        text,
        tenantId: tid,
      });
      if (agentsStarted && result.ok) return NextResponse.json({ ...result, agentsStarted });
      if (agentsStarted && !result.ok) return NextResponse.json({ ok: true, agentsStarted, note: 'Passed to the department agents.' });

      if (!result.ok) {
        return NextResponse.json(result, { status: 400 });
      }
      return NextResponse.json(result);
    } catch (e) {
      return NextResponse.json(
        { ok: false, error: (e as Error).message || 'Inbound reply processing failed.' },
        { status: 500 },
      );
    }
  });
}

export async function GET(req: Request) {
  return runWithWebhookTenant(req, async (tid) => {
    return NextResponse.json({
      endpoint: '/api/webhooks/email-reply',
      tenantId: tid,
      accepts: {
        from: 'student@example.com (or "Student Name <student@example.com>")',
        subject: 'Re: Checking in on your progress',
        text: 'Student reply body text',
      },
    });
  });
}

