import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* Thuso answers only replies to emails it sent. The team's own mail (a forward,
 * a meeting invitation, a new email from someone who is also in Moodle) is left
 * for a person. The older Student Success answer runs only when Student Success
 * is picked by name for autopilot. And an email is signed once: "Student
 * Success Team · Melsoft Academy", not the office a second time underneath. */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thuso-replyonly-'));
process.chdir(dir);
for (const k of ['DATABASE_URL', 'PGHOST', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'SMTP_HOST', 'WHATSAPP_API_URL']) delete process.env[k];
process.env.SENDING_PAUSED = 'false';

type M = {
  ctx: typeof import('../src/lib/auth/tenantContext'); acc: typeof import('../src/lib/auth/accounts'); store: typeof import('../src/lib/engine/store');
  sent: typeof import('../src/lib/email/sent'); sign: typeof import('../src/lib/email/signoff'); send: typeof import('../src/lib/email/send');
  trig: typeof import('../src/lib/engine/agentTriggers'); dep: typeof import('../src/lib/engine/departments');
  route: typeof import('../src/app/api/webhooks/email-reply/route');
};
let m: M;
const T = <R>(fn: () => R): R => m.ctx.withTenant('default', fn) as R;
const never = () => false;

before(async () => {
  m = {
    ctx: await import('../src/lib/auth/tenantContext'), acc: await import('../src/lib/auth/accounts'), store: await import('../src/lib/engine/store'),
    sent: await import('../src/lib/email/sent'), sign: await import('../src/lib/email/signoff'), send: await import('../src/lib/email/send'),
    trig: await import('../src/lib/engine/agentTriggers'), dep: await import('../src/lib/engine/departments'),
    route: await import('../src/app/api/webhooks/email-reply/route'),
  };
});

/* ── Signing once ─────────────────────────────────────────────────────────── */

test('a team name that already says the office signs on one line', () => {
  assert.equal(m.sign.signOffText('Student Success Team', 'Student Success', 'Melsoft Academy'), 'Warm regards,\nStudent Success Team · Melsoft Academy');
  assert.equal(m.sign.signerPhrase('Student Success Team', 'Student Success', 'Melsoft Academy'), 'the Student Success Team at Melsoft Academy');
  const html = m.send.signatureBlock('Student Success Team', 'Student Success', 'Melsoft Academy');
  assert.equal(html.match(/Student Success/g)?.length, 1, html);
  assert.match(html, /Melsoft Academy/);
});

test('a person keeps their name with the office and academy underneath', () => {
  assert.equal(m.sign.signOffText('Bongani', 'Student Success', 'Melsoft Academy'), 'Warm regards,\nBongani\nStudent Success · Melsoft Academy');
  assert.equal(m.sign.signerPhrase('Bongani', 'Student Success', 'Melsoft Academy'), 'Bongani from Student Success at Melsoft Academy');
  assert.equal(m.sign.signOffText('Naledi', '', 'Melsoft Academy'), 'Warm regards,\nNaledi · Melsoft Academy');
});

test('an email that already carries the old double sign-off is cleaned', () => {
  const old = 'Hi Thabile,\n\nThank you.\n\nWarm regards,\nStudent Success Team\nStudent Success · Melsoft Academy';
  assert.equal(m.sign.fixSignOff(old, 'Student Success Team', 'Student Success', 'Melsoft Academy'), 'Hi Thabile,\n\nThank you.\n\nWarm regards,\nStudent Success Team · Melsoft Academy');
  const person = 'Warm regards,\nBongani\nStudent Success · Melsoft Academy';
  assert.equal(m.sign.fixSignOff(person, 'Bongani', 'Student Success', 'Melsoft Academy'), person, 'a person is left as is');
});

test('a Student Success email from the default sender says "Student Success" once', () => T(() => {
  const ac = m.acc.getAcademyContext('default');
  assert.equal(ac.senderName, 'Student Success Team');
  const mail = m.send.workflowEmail({ recipientName: 'Thabile Mhlanga', subject: 'Checking in', body: 'Hi Thabile,\n\nWe noticed you have not logged in this week. How are things going?', ask: '' });
  const signText = mail.text.slice(mail.text.indexOf('Warm regards'));
  assert.equal(signText, `Warm regards,\nStudent Success Team · ${ac.academyName}`);
  assert.doesNotMatch(mail.text, /Student Success Team\s*\n\s*Student Success/);
  assert.doesNotMatch(mail.text, /Student Success Team \(Student Success|from Student Success at/, 'the introduction says it once too');
  const from = mail.html.indexOf('Warm regards');
  const signHtml = mail.html.slice(from, mail.html.indexOf('</div>', from));
  assert.equal(signHtml.match(/Student Success/g)?.length, 1, signHtml);
  assert.match(mail.html, /Sent by <b>Student Success Team<\/b> · /, 'the footer says it once too');
}));

/* ── Replies to Thuso only ────────────────────────────────────────────────── */

test('the subject of a thread: "Re:" prefixes go, a forward stays a forward', () => {
  assert.equal(m.sent.threadSubject('Re: RE: Your place in Data Science'), 'your place in data science');
  assert.equal(m.sent.threadSubject('AW: Re[2]: Hello'), 'hello');
  assert.equal(m.sent.threadSubject('Re: Fwd: Congratulations!'), 'fwd: congratulations!');
});

test('a reply naming an email Thuso sent is Thuso\'s', () => {
  const id = m.sent.newMessageId('hello@melsoft.org');
  assert.match(id, /^<[0-9a-f-]{36}\.thuso@melsoft\.org>$/);
  assert.equal(m.sent.isReplyToThuso({ inReplyTo: id, subject: 'Re: anything' }, { sentIds: never, sentSubjects: [] }), true);
  // An ID Thuso remembered (a provider that rewrote it), found in References.
  assert.equal(m.sent.isReplyToThuso({ references: '<a@gmail.com> <x1@mail.example>', subject: 'hello' }, { sentIds: (i) => i === 'x1@mail.example', sentSubjects: [] }), true);
});

test('the team\'s own mail is left for a person', () => {
  const k = { sentIds: never, sentSubjects: ['Re: Fwd: Congratulations! Your January 2027 Application Has Been Successful', 'Re: Monthly team meeting invitation'] };
  // A forward, and a reply in a forwarded thread (Thuso once answered it, wrongly).
  assert.equal(m.sent.isReplyToThuso({ subject: 'Fwd: Congratulations! Your January 2027 Application Has Been Successful' }, k), false);
  assert.equal(m.sent.isReplyToThuso({ subject: 'Re: Fwd: Congratulations! Your January 2027 Application Has Been Successful' }, k), false);
  // A meeting invitation, and replies in that thread: Thuso never started it.
  assert.equal(m.sent.isReplyToThuso({ subject: 'Monthly team meeting invitation' }, k), false);
  assert.equal(m.sent.isReplyToThuso({ subject: 'Re: Monthly team meeting invitation', inReplyTo: '<CAF123@mail.gmail.com>' }, k), false);
  assert.equal(m.sent.isReplyToThuso({ subject: 'Re: Re: Monthly team meeting invitation' }, k), false);
});

test('a reply to an email Thuso sent before IDs were kept is known by its subject', () => {
  const k = { sentIds: never, sentSubjects: ['Your place in Data Science'] };
  assert.equal(m.sent.isReplyToThuso({ subject: 'RE: Your place in Data Science' }, k), true);
  assert.equal(m.sent.isReplyToThuso({ subject: 'Your place in Data Science' }, k), false, 'a new email with the same subject is not a reply');
  assert.equal(m.sent.isReplyToThuso({ subject: 'Re: Something else' }, k), false);
});

test('Thuso remembers the IDs of what it sent', () => T(() => {
  const id = '<remember-me@mail.example>';
  assert.equal(m.sent.sentByThuso(id), false);
  m.sent.rememberSent(id);
  assert.equal(m.sent.sentByThuso('remember-me@mail.example'), true);
}));

/* ── The email-reply webhook (forwarders) ─────────────────────────────────── */

const thabile = 'thabile.team@example.com';
async function post(body: Record<string, unknown>) {
  const token = T(() => m.acc.tenantInboundToken('default'));
  const r = (await m.route.POST(new Request('https://thuso.example.org/api/webhooks/email-reply', { method: 'POST', headers: { 'x-thuso-token': token, 'content-type': 'application/json' }, body: JSON.stringify(body) }))) as Response;
  return { status: r.status, ...((await r.json()) as { ok?: boolean; note?: string; agentsStarted?: number }) };
}
const mailsTo = (email: string) => T(() => m.store.getState().inbox.filter((x) => x.to === email).length);

test('a team member in Moodle forwarding their own mail gets no answer', async () => {
  T(() => {
    m.dep.ensureDepartmentModel();
    m.acc.updateTenantIntegrations('default', { autoRunMode: true, requireApproval: false, autopilotDepartments: [] });
    m.store.mutate((s) => { s.learners.push({ id: 'lrn_team_1', name: 'Thabile Mhlanga', email: thabile } as (typeof s.learners)[number]); });
  });
  const before = mailsTo(thabile);
  const fwd = await post({ from: `Thabile Mhlanga <${thabile}>`, subject: 'Re: Fwd: Congratulations! Your January 2027 Application Has Been Successful', text: 'Please see below.' });
  assert.equal(fwd.status, 200);
  assert.match(fwd.note || '', /Not a reply to an email Thuso sent/);
  const invite = await post({ from: thabile, subject: 'Monthly team meeting invitation', text: 'Join us on Friday at 10:00.' });
  assert.match(invite.note || '', /Not a reply to an email Thuso sent/);
  assert.equal(mailsTo(thabile), before, 'nothing was sent to them');
});

test('Student Success answers only when it is picked by name for autopilot', async () => {
  const offices = T(() => m.dep.buildingModel().map((f) => f.department));
  const success = offices.find((o) => o.kind === 'student_success');
  const admissions = offices.find((o) => o.kind === 'admissions');
  assert.ok(success && admissions);
  T(() => m.acc.updateTenantIntegrations('default', { autopilotDepartments: [] }));
  assert.equal(T(() => m.trig.autopilotForKinds(['student_success'])), true, '"every department" still covers the new agents');
  assert.equal(T(() => m.trig.autopilotForKinds(['student_success'], { chosen: true })), false, 'but not the older Student Success answer');
  T(() => m.acc.updateTenantIntegrations('default', { autopilotDepartments: [admissions.id] }));
  assert.equal(T(() => m.trig.autopilotForKinds(['student_success'], { chosen: true })), false);
  T(() => m.acc.updateTenantIntegrations('default', { autopilotDepartments: [admissions.id, success.id] }));
  assert.equal(T(() => m.trig.autopilotForKinds(['student_success'], { chosen: true })), true);

  // A real reply to an email Thuso sent them, with Student Success not picked: noted, not answered.
  T(() => m.acc.updateTenantIntegrations('default', { autopilotDepartments: [admissions.id] }));
  await T(() => m.send.sendMail({ to: thabile, toName: 'Thabile', subject: 'Your week at the academy', html: '<p>Hi</p>', text: 'Hi', link: null, taskId: 't1', deliverableId: null }));
  const before = mailsTo(thabile);
  const r = await post({ from: thabile, subject: 'Re: Your week at the academy', text: 'Thanks, all good on my side.' });
  assert.equal(r.ok, true);
  assert.match(r.note || '', /Student Success is not on autopilot|department agents/);
  assert.equal(mailsTo(thabile), before, 'no answer was sent');
});
