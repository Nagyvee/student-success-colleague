import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* WhatsApp is a chat, not a letter: the answer greets at the start of a chat,
 * on a new day or after hours of quiet, never two minutes after the last
 * message; a quick "ok, thanks" gets a short line, and a closing line that only
 * repeats the message is left off. Against a fake AI and a fake ManyChat. */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thuso-wachat-'));
process.chdir(dir);
for (const k of ['DATABASE_URL', 'PGHOST', 'OPENAI_API_KEY', 'SMTP_HOST', 'WHATSAPP_API_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_BASE_URL']) delete process.env[k];
process.env.ANTHROPIC_API_KEY = 'test-key';
process.env.SENDING_PAUSED = 'false';

const texts: { id: number; text: string }[] = [];
const prompts: string[] = [];
// What the fake AI writes when asked for a message (set by each test).
let reply = { subject: '', body: '', ask: '' };
const realFetch = globalThis.fetch;

type M = {
  ctx: typeof import('../src/lib/auth/tenantContext'); acc: typeof import('../src/lib/auth/accounts'); rec: typeof import('../src/lib/data/records');
  src: typeof import('../src/lib/data/sources'); wr: typeof import('../src/lib/nurture/waReplies'); runs: typeof import('../src/lib/engine/agentRuns');
  jr: typeof import('../src/lib/nurture/journey'); mind: typeof import('../src/lib/ai/agentMind'); audit: typeof import('../src/lib/engine/agentAudit');
};
let m: M;
const T = <R>(fn: () => Promise<R> | R) => m.ctx.withTenant('default', fn);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean, ms = 8000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await wait(25); };
const L = () => m.src.LEADS_SOURCE_ID;
const MIN = 60_000;
const HOUR = 60 * MIN;

before(async () => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.host === 'discord.com') return new Response('{}', { status: 200 });
    if (u.host === 'api.manychat.com') {
      if (u.pathname === '/fb/sending/sendContent') {
        const b = JSON.parse(String(init?.body));
        texts.push({ id: b.subscriber_id, text: b.data.content.messages[0].text });
      }
      return new Response(JSON.stringify({ status: 'success', data: {} }), { status: 200 });
    }
    if (u.host !== 'api.anthropic.com') return realFetch(input, init);
    const body = JSON.parse(String(init?.body || '{}')) as { model: string; messages: { content: string }[] };
    const prompt = String(body.messages?.[0]?.content || '');
    let out = '{"result": "ok"}';
    if (prompt.startsWith('Question:')) out = '{"answer": false, "reason": "no"}';
    if (prompt.startsWith('Write a message to')) { prompts.push(prompt); out = JSON.stringify(reply); }
    return new Response(JSON.stringify({ id: 'msg', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: out }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  m = {
    ctx: await import('../src/lib/auth/tenantContext'), acc: await import('../src/lib/auth/accounts'), rec: await import('../src/lib/data/records'),
    src: await import('../src/lib/data/sources'), wr: await import('../src/lib/nurture/waReplies'), runs: await import('../src/lib/engine/agentRuns'),
    jr: await import('../src/lib/nurture/journey'), mind: await import('../src/lib/ai/agentMind'), audit: await import('../src/lib/engine/agentAudit'),
  };
  await T(async () => {
    (await import('../src/lib/engine/departments')).ensureDepartmentModel();
    m.src.saveSource({ id: L(), name: 'Leads', kind: 'leads', url: '' });
    m.acc.updateTenantIntegrations('default', { liveOutreachEnabled: true, manychatApiKey: 'mc', requireApproval: false, autoRunMode: true, handoff: { discordWebhook: 'https://discord.com/api/webhooks/1/abc' } });
  });
});

const add = (key: string, id: string) => {
  m.rec.upsertRecord(L(), { key, name: 'Mabudah Rhxss', email: '', phone: `+2782000${id}`, fields: { interest: 'Cybersecurity', first_name: 'Mabudah' } });
  m.rec.setRecordField(L(), key, 'manychat_id', id);
};

/** They write, they stop typing, Thuso answers: the text that went to their chat. */
async function chat(id: string, text: string, at: number): Promise<string> {
  const before = texts.length;
  m.wr.receive({ id, phone: '', name: 'Mabudah', text }, 'default', at);
  await m.wr.pumpWaReplies('default', at + m.wr.QUIET_MS + 1000);
  await until(() => texts.length > before);
  assert.equal(texts.length, before + 1, 'one answer');
  return texts.at(-1)!.text;
}

test('a greeting fits at the start of a chat, on a new day or after six hours, not minutes after the last message', () => {
  const at = Date.parse('2026-12-12T10:26:00Z');
  assert.equal(m.mind.greetInChat(null, at), true, 'the first message');
  assert.equal(m.mind.greetInChat(at - 3 * MIN, at), false, 'three minutes after');
  assert.equal(m.mind.greetInChat(at - 5 * HOUR, at), false, 'the same morning');
  assert.equal(m.mind.greetInChat(at - 7 * HOUR, at), true, 'after hours of quiet');
  // 23:50 and 00:10 in South Africa: a new day.
  assert.equal(m.mind.greetInChat(Date.parse('2026-12-11T21:50:00Z'), Date.parse('2026-12-11T22:10:00Z')), true, 'past midnight');
});

test('a closing line that only says again what the message says is left off; a new one stays', () => {
  const body = 'Sounds good. The consultant will call you at 13h00 today to talk through funding for your laptop. Please keep your phone nearby around that time. If 13h00 changes, just reply here and we will note the new time.';
  assert.equal(m.mind.askUnlessRepeated(body, 'Reply here if 13h00 needs to move, or just keep your phone close so the consultant can reach you.'), '');
  assert.equal(m.mind.askUnlessRepeated('The programme runs for 12 months, part-time, with classes on weekday evenings.', 'Would you like me to send the application link?'), 'Would you like me to send the application link?');
  assert.equal(m.mind.askUnlessRepeated('Anything', ''), '');
});

test('in a WhatsApp chat the reviewer lets a short answer through without their name; an email still needs both', () => {
  const v = (body: string, channel: 'whatsapp' | 'email', chat: boolean) => m.audit.auditAgentMessage({ body, subject: '', firstName: 'Mabudah', channel, department: 'admissions', fields: {}, chat });
  assert.equal(v('Great, speak to you at 13h00.', 'whatsapp', true).pass, true);
  assert.equal(v('Great, speak to you at 13h00.', 'whatsapp', false).pass, false, 'a WhatsApp that is not an answer in a chat');
  assert.equal(v('Great, speak to you at 13h00.', 'email', true).pass, false, 'an email');
  assert.ok(v(`${'word '.repeat(130)}`, 'whatsapp', true).notes.some((n) => /WhatsApp/.test(n)), 'still never long');
  assert.ok(v('As a debtor you must reply.', 'whatsapp', true).notes.some((n) => /labels/.test(n)), 'still never labels');
});

test('first message: greeted by name', () => T(async () => {
  add('1001@x', '1001');
  reply = { subject: '', body: 'Hi Mabudah,\n\nThanks for letting us know 13h00 works for you. A consultant will call you then to talk through funding for your laptop.', ask: 'Please keep your phone nearby around 13h00.' };
  const first = await chat('1001', '13h00', Date.now() - MIN);
  assert.match(prompts.at(-1)!, /open with a short greeting: "Hi Mabudah,"/);
  assert.match(first, /^Hi Mabudah,/);
}));

test('three minutes into a chat: no greeting, a short line, and no closing line that repeats it', () => T(async () => {
  add('1004@x', '1004');
  const t = Date.now() - MIN;
  // The chat so far: they gave a time, Zinhle confirmed it.
  m.jr.noteJourney(L(), '1004@x', { dir: 'in', ch: 'whatsapp', title: 'WhatsApp', text: '13h00', ts: t - 4 * MIN });
  m.jr.noteJourney(L(), '1004@x', { dir: 'out', ch: 'whatsapp', title: 'WhatsApp answer', text: 'Hi Mabudah, a consultant will call you at 13h00.', status: 'sent', by: 'Zinhle', ts: t - 3 * MIN });
  reply = { subject: '', body: 'Great, speak to you at 13h00. Keep your phone close so the consultant can reach you.', ask: 'Please keep your phone nearby at 13h00 so the consultant can reach you.' };
  const second = await chat('1004', 'Okay thanks', t);
  const p = prompts.at(-1)!;
  assert.match(p, /in the middle of this chat with them: do not greet them/);
  assert.match(p, /A quick "ok" or "thanks" gets one short friendly line/);
  assert.doesNotMatch(p, /Start with "Hi Mabudah,"/);
  assert.equal(second, 'Great, speak to you at 13h00. Keep your phone close so the consultant can reach you.', 'sent as written: not swapped for the playbook, no closing line repeating it');
}));

test('the next day the chat starts again with a greeting', () => T(async () => {
  add('1002@x', '1002');
  const yesterday = Date.now() - 26 * HOUR;
  m.jr.noteJourney(L(), '1002@x', { dir: 'out', ch: 'whatsapp', title: 'WhatsApp answer', text: 'Speak soon.', status: 'sent', by: 'Naledi', ts: yesterday });
  reply = { subject: '', body: 'Hi Mabudah,\n\nYes, the next intake starts in February. Classes are in the evenings.', ask: 'Shall I send you the application link?' };
  const text = await chat('1002', 'When does the next class start?', Date.now() - MIN);
  assert.match(prompts.at(-1)!, /open with a short greeting/);
  assert.match(text, /^Hi Mabudah,/);
  assert.match(text, /Shall I send you the application link\?$/, 'a closing line that adds something stays');
}));

test('a WhatsApp that never went (failed) does not count as the chat going on', () => T(async () => {
  add('1003@x', '1003');
  m.jr.noteJourney(L(), '1003@x', { dir: 'out', ch: 'whatsapp', title: 'WhatsApp: nudge', status: 'failed', detail: 'ManyChat said no', by: 'Naledi', ts: Date.now() - 5 * MIN });
  reply = { subject: '', body: 'Hi Mabudah,\n\nHappy to help with that. The programme is part-time.', ask: '' };
  await chat('1003', 'Is it part-time?', Date.now() - MIN);
  assert.match(prompts.at(-1)!, /open with a short greeting/);
}));

test('an email is still a letter: it opens with their name', () => T(async () => {
  const ctx = { agent: { name: 'Zinhle', title: 'Consultant', persona: '', instructions: '' }, department: { name: 'Admissions', kind: 'admissions' as const }, fields: { name: 'Mabudah Rhxss', first_name: 'Mabudah' }, history: [] };
  reply = { subject: 'Your call', body: 'Hi Mabudah,\n\nThanks for your note. A consultant will call you at 13h00 today.', ask: 'Reply here if 13h00 needs to move.' };
  const d = await m.mind.writeMessage(ctx, { id: 's', kind: 'ai_message', title: 'Answer', channel: 'email' });
  assert.match(prompts.at(-1)!, /Start with "Hi Mabudah," on its own line/);
  assert.equal(d.ask, 'Reply here if 13h00 needs to move.', 'an email keeps its next step');
}));
