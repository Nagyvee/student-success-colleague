import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/* What leads send on WhatsApp that is not typed. ManyChat passes a voice
 * note, picture or file as a link to it, where typed text goes: a voice note
 * is written out by Deepgram (multilingual) and answered like a typed
 * message, always in English; a sticker or picture is looked at; a video or
 * document is the team's to open. Against a fake Deepgram, AI and ManyChat. */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thuso-wamedia-'));
process.chdir(dir);
for (const k of ['DATABASE_URL', 'PGHOST', 'OPENAI_API_KEY', 'SMTP_HOST', 'WHATSAPP_API_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_BASE_URL', 'DEEPGRAM_KEY', 'DG_API_KEY', 'DEEPGRAM_STT_MODEL']) delete process.env[k];
process.env.ANTHROPIC_API_KEY = 'test-key';
process.env.DEEPGRAM_API_KEY = 'dg-test';
process.env.SENDING_PAUSED = 'false';

const discord: string[] = [];
const heard: { query: URLSearchParams; auth: string; body: { url?: string } }[] = [];
const looked: { source: { type: string; url?: string }; prompt: string }[] = [];
// What the fake Deepgram answers (set by each test): a status, and the transcript when it is 200.
let dg: { status: number; transcript?: string; languages?: string[]; confidence?: number; duration?: number; refuseHints?: boolean } = { status: 200 };
const realFetch = globalThis.fetch;

type M = {
  ctx: typeof import('../src/lib/auth/tenantContext'); acc: typeof import('../src/lib/auth/accounts'); rec: typeof import('../src/lib/data/records');
  src: typeof import('../src/lib/data/sources'); wr: typeof import('../src/lib/nurture/waReplies'); runs: typeof import('../src/lib/engine/agentRuns');
  media: typeof import('../src/lib/nurture/waMedia'); pr: typeof import('../src/lib/engine/problems');
};
let m: M;
const T = <R>(fn: () => Promise<R> | R) => m.ctx.withTenant('default', fn);
const L = () => m.src.LEADS_SOURCE_ID;
const later = () => Date.now() + m.wr.QUIET_MS + 10_000;
const VOICE = 'https://manybot-files.s3.eu-central-1.amazonaws.com/whatsapp/1234/5678/abcdef0123456789.ogg';

const ok = (text: string, model = 'claude-haiku-5-5') => new Response(JSON.stringify({ id: 'msg', type: 'message', role: 'assistant', model, content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } }), { status: 200, headers: { 'content-type': 'application/json' } });

before(async () => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.host === 'discord.com') { discord.push(JSON.parse(String(init?.body)).content || ''); return new Response('{}', { status: 200 }); }
    if (u.host === 'api.manychat.com') return new Response(JSON.stringify({ status: 'success', data: {} }), { status: 200 });
    if (u.host === 'api.deepgram.com') {
      const h = new Headers(init?.headers);
      heard.push({ query: u.searchParams, auth: h.get('authorization') || '', body: JSON.parse(String(init?.body || '{}')) });
      if (dg.refuseHints && u.searchParams.has('language_hint')) return new Response('{"err_code":"INVALID_QUERY_PARAMETER","err_msg":"language_hint"}', { status: 400 });
      if (dg.status !== 200) return new Response('{"err_code":"INVALID_AUTH","err_msg":"Invalid credentials."}', { status: dg.status });
      return new Response(JSON.stringify({
        metadata: { request_id: 'r', duration: dg.duration ?? 19.4, channels: 1 },
        results: { channels: [{ alternatives: [{ transcript: dg.transcript ?? '', confidence: dg.confidence ?? 0.93, languages: dg.languages ?? ['en'] }] }] },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.host !== 'api.anthropic.com') return realFetch(input, init);
    const body = JSON.parse(String(init?.body || '{}')) as { model: string; messages: { content: string | { type: string; source?: { type: string; url?: string }; text?: string }[] }[] };
    const content = body.messages?.[0]?.content;
    if (Array.isArray(content)) {
      const img = content.find((b) => b.type === 'image');
      looked.push({ source: img?.source as { type: string; url?: string }, prompt: content.find((b) => b.type === 'text')?.text || '' });
      return ok('A thumbs up.', body.model);
    }
    const prompt = String(content || '');
    if (prompt.startsWith('Question:')) return ok('{"answer": false, "reason": "no"}', body.model);
    if (prompt.startsWith('Write a message to')) return ok(JSON.stringify({ subject: '', body: 'Sure, your consultant will call you today.', ask: '' }), body.model);
    return ok('{"result": "ok"}', body.model);
  }) as typeof fetch;
  m = {
    ctx: await import('../src/lib/auth/tenantContext'), acc: await import('../src/lib/auth/accounts'), rec: await import('../src/lib/data/records'),
    src: await import('../src/lib/data/sources'), wr: await import('../src/lib/nurture/waReplies'), runs: await import('../src/lib/engine/agentRuns'),
    media: await import('../src/lib/nurture/waMedia'), pr: await import('../src/lib/engine/problems'),
  };
  await T(async () => {
    (await import('../src/lib/engine/departments')).ensureDepartmentModel();
    m.src.saveSource({ id: L(), name: 'Leads', kind: 'leads', url: '' });
    m.acc.updateTenantIntegrations('default', { liveOutreachEnabled: true, manychatApiKey: 'mc', requireApproval: false, autoRunMode: true, handoff: { discordWebhook: 'https://discord.com/api/webhooks/1/abc' } });
  });
});

const add = (key: string, id: string) => {
  m.rec.upsertRecord(L(), { key, name: 'Steezy Phina', email: '', phone: `+2782100${id}`, fields: { interest: 'Cybersecurity', first_name: 'Steezy' } });
  m.rec.setRecordField(L(), key, 'manychat_id', id);
};
const say = (id: string, text: string, now = Date.now()) => m.wr.receive({ id, phone: '', name: 'Steezy', text }, 'default', now);
const runFor = (key: string) => m.runs.listAgentRuns({ limit: 100 }).find((r) => r.record.key === key);

test('a message that is only a link to a file is what they sent; typed text, even with a link in it, is not', () => {
  const k = (t: string) => m.media.mediaIn(t)?.kind ?? null;
  assert.equal(k(VOICE), 'voice');
  assert.equal(k(` ${VOICE} `), 'voice');
  assert.equal(k('https://manybot-files.s3.amazonaws.com/a/b/photo.jpeg'), 'picture');
  assert.equal(k('https://manybot-files.s3.amazonaws.com/a/b/sticker.webp'), 'sticker');
  assert.equal(k('https://manybot-files.s3.amazonaws.com/a/b/clip.mp4'), 'video');
  assert.equal(m.media.mediaIn('https://manybot-files.s3.amazonaws.com/a/b/Matric.pdf')?.ext, 'pdf');
  assert.equal(k('https://manybot-files.s3.amazonaws.com/a/b/note.ogg?X-Amz-Expires=3600'), 'voice', 'a signed link still counts');
  for (const typed of [`Here is my voice note ${VOICE}`, 'http://example.com/a.ogg', 'https://localhost/a.ogg', 'https://10.0.0.5/a.ogg', 'https://example.com/page', 'Hi, can you call me?', '👍', '']) {
    assert.equal(m.media.mediaIn(typed), null, typed);
  }
});

test('Deepgram fetches the note from its link itself, in any of the languages South Africans mix, and is read back', async () => {
  heard.length = 0;
  dg = { status: 200, transcript: 'Ngicela ukwazi about the student loan.', languages: ['zu', 'en'], duration: 19.4, confidence: 0.88 };
  const h = await m.media.transcribe(VOICE);
  assert.deepEqual(h, { text: 'Ngicela ukwazi about the student loan.', languages: ['zu', 'en'], confidence: 0.88, seconds: 19 });
  assert.equal(heard.length, 1);
  assert.equal(heard[0].auth, 'Token dg-test');
  assert.equal(heard[0].body.url, VOICE, 'the link goes to Deepgram; this server downloads nothing');
  assert.equal(heard[0].query.get('model'), 'nova-3');
  assert.equal(heard[0].query.get('language'), 'multi');
  assert.deepEqual(heard[0].query.getAll('language_hint'), ['en', 'af', 'zu', 'xh']);
  // A model that does not take the hints: written out without them.
  heard.length = 0;
  dg = { status: 200, transcript: 'Hello', refuseHints: true };
  assert.equal((await m.media.transcribe(VOICE)).text, 'Hello');
  assert.equal(heard.length, 2);
  assert.equal(heard[1].query.has('language_hint'), false);
});

test('a voice note is answered like a typed message: what they said, the language they said it in, and an answer in English', () => T(async () => {
  add('vn@x', '3001');
  dg = { status: 200, transcript: 'Sawubona, ngicela ukwazi ukuthi ngingayikhokha kanjani i-course.', languages: ['zu'], duration: 19 };
  say('3001', VOICE);
  assert.equal(await m.wr.pumpWaReplies('default', later()), 1);
  const run = runFor('vn@x')!;
  assert.ok(run, 'an agent answers it');
  assert.equal(run.vars.last_reply, '[Voice note in isiZulu, written out by machine] Sawubona, ngicela ukwazi ukuthi ngingayikhokha kanjani i-course.');
  assert.match(run.vars._extra, /Always answer in English/);
  assert.match(run.vars._extra, /never say you cannot listen to or play it/);
  const rec = m.rec.getRecord(L(), 'vn@x')!;
  assert.doesNotMatch(JSON.stringify(rec.fields), /manybot-files/, 'the chat keeps what they said, not the link');
  assert.equal(m.pr.isFailing('voice_notes'), false);
}));

test('an English voice note is just written out; one Deepgram is unsure of says so', async () => {
  dg = { status: 200, transcript: 'Can someone call me after five?', languages: ['en'], confidence: 0.95 };
  assert.equal((await m.media.readMedia(m.media.mediaIn(VOICE)!, 'default')).text, '[Voice note, written out by machine] Can someone call me after five?');
  dg = { status: 200, transcript: 'Ek wil graag weet', languages: ['af'], confidence: 0.41 };
  assert.equal((await m.media.readMedia(m.media.mediaIn(VOICE)!, 'default')).text, '[Voice note in Afrikaans, written out by machine; some words may be wrong] Ek wil graag weet');
  dg = { status: 200, transcript: '', languages: [] };
  assert.equal((await m.media.readMedia(m.media.mediaIn(VOICE)!, 'default')).text, '(They sent a voice note, but no words could be made out in it.)');
});

test('Deepgram refusing: they are asked to type it, and the team sees the problem at once', () => T(async () => {
  add('vf@x', '3002');
  dg = { status: 401 };
  say('3002', VOICE);
  assert.equal(await m.wr.pumpWaReplies('default', later()), 1);
  assert.equal(runFor('vf@x')!.vars.last_reply, '(They sent a voice note, which could not be listened to here just now.)');
  const p = m.pr.openProblems().find((x) => x.key === 'voice_notes');
  assert.ok(p, 'a refused key counts at once');
  assert.match(p!.why, /401/);
  // It works again: the problem closes.
  dg = { status: 200, transcript: 'Hi', languages: ['en'] };
  await m.media.readMedia(m.media.mediaIn(VOICE)!, 'default');
  assert.equal(m.pr.isFailing('voice_notes'), false);
}));

test('"stop" said in a voice note stops WhatsApps, like typing it', () => T(async () => {
  add('stop@x', '3006');
  dg = { status: 200, transcript: 'Stop.', languages: ['en'] };
  say('3006', VOICE);
  await m.wr.pumpWaReplies('default', later());
  assert.equal(m.rec.getRecord(L(), 'stop@x')!.fields.whatsapp_stopped, 'yes');
  assert.equal(runFor('stop@x'), undefined, 'no agent answers it');
  assert.equal(m.media.spokenWords('[Voice note in isiZulu, written out by machine] Yima'), 'Yima');
  assert.equal(m.media.spokenWords('Stop'), 'Stop');
}));

test('a sticker is looked at by its link, and answered as what it says', () => T(async () => {
  add('st@x', '3003');
  looked.length = 0;
  const STICKER = 'https://manybot-files.s3.eu-central-1.amazonaws.com/whatsapp/1/2/sticker.webp';
  say('3003', STICKER);
  assert.equal(await m.wr.pumpWaReplies('default', later()), 1);
  assert.equal(runFor('st@x')!.vars.last_reply, '[Sticker: A thumbs up.]');
  assert.deepEqual(looked[0].source, { type: 'url', url: STICKER });
  assert.match(looked[0].prompt, /sticker/);
}));

test('a document or video goes to the team; the agent says they will look at it', () => T(async () => {
  add('pdf@x', '3004');
  discord.length = 0;
  say('3004', 'https://manybot-files.s3.amazonaws.com/whatsapp/1/2/ProofOfPayment.pdf');
  assert.equal(await m.wr.pumpWaReplies('default', later()), 1);
  assert.equal(runFor('pdf@x')!.vars.last_reply, '(They sent a file (PDF). It cannot be opened here; the team has been told to look at it in the chat.)');
  assert.equal(discord.filter((d) => /WhatsApp file:.*Steezy.*PDF file.*look at it in ManyChat/.test(d)).length, 1);
}));

test('typed text and the voice note around it are answered together, once; an answer that has to wait does not write the note out again', () => T(async () => {
  add('mix@x', '3005');
  heard.length = 0;
  dg = { status: 200, transcript: 'I want to start in February.', languages: ['en'] };
  const t = Date.now();
  say('3005', 'Hi', t); say('3005', VOICE, t + 1000); say('3005', 'Thanks', t + 2000);
  assert.equal(await m.wr.pumpWaReplies('default', later()), 1);
  assert.equal(runFor('mix@x')!.vars.last_reply, 'Hi\n[Voice note, written out by machine] I want to start in February.\nThanks');
  assert.equal(heard.length, 1);
  // While that answer is still going, a second note is written out once and kept for later.
  say('3005', VOICE.replace('.ogg', '-2.ogg'));
  await m.wr.pumpWaReplies('default', later());
  await m.wr.pumpWaReplies('default', later() + 70_000);
  assert.ok(heard.length <= 2, 'never written out twice');
}));

test('every answer is in English, by email too', async () => {
  const src = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'lib', 'engine', 'agentTriggers.ts'), 'utf8');
  assert.equal((src.match(/\$\{IN_ENGLISH\}/g) || []).length, 2, 'the WhatsApp and the email answer both carry it');
});
