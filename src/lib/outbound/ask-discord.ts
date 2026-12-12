import { createPublicKey, verify } from 'node:crypto';
import { currentTenantId } from '@/lib/auth/tenantContext';
import { publicUrl } from '@/lib/engine/store';
import { discordUserId, isDiscordHook } from '@/lib/nurture/qualify';
import { postBody } from './discord';
import { MAX_TRIES, draftProblems, isBackup, mayNotWrite, notFit, reject, sendingBlocked, viewUrl } from './outreach';
import { askReady, companies, getCompany, isWorkday, log, runState, saveBot, saveCompany, saveRun, sastDay, sastHour, settings } from './store';
import { secondDue, secondEmails } from './calls';
import { skipSecond } from './second';
import { generalAddress, onList, peopleOf, secondOn, type Company, type DiscordBot } from './types';

/* Asking the team in Discord which first emails may go.
 *
 * Each weekday at the hour in Settings (10:00 unless changed), the companies
 * whose first email is written go to the B2B channel: two lines each and a
 * link to the research and the email (it opens without signing in), with two
 * lists to tick: the ones whose email may go, and the ones that are not for
 * us. A tick is the same as "OK" (or "No") on the B2B page; the email still
 * goes only on weekdays in office hours, a few a day, when sending is on.
 *
 * It needs a Discord bot (a webhook cannot be ticked): its token is all a
 * person types. The channel is the one the B2B webhook posts to, and Thuso
 * tells Discord where to send the ticks itself. */

const API = 'https://discord.com/api/v10';
/** View channel, send messages, embed links, read message history. */
const PERMISSIONS = 1024 + 2048 + 16384 + 65536;
/** Discord shows 25 choices in a list at most; fewer keeps the message short. */
const MOST = 20;
/** More than this many: one short line each (the link has the rest), so a day's first emails and second people fit in one message. */
const LONG = 12;

// Text from the web never formats our message or pings anyone.
export const plain = (t: string, max = 200) => t.replace(/[*_~`|<>[\]()@#]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
export const link = (url: string, words: string) => `[${words}](${url.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\s/g, '%20')})`;
export const page = (tenantId: string) => `${publicUrl(tenantId).replace(/\/$/, '')}/outbound`;

async function call<T>(token: string, path: string, o: { method?: string; body?: unknown; tenantId?: string } = {}): Promise<{ ok: boolean; status: number; json: T | null }> {
  const res = await fetch(`${API}${path}`, {
    method: o.method || 'GET',
    headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json', 'User-Agent': `DiscordBot (${publicUrl(o.tenantId)}, 1)` },
    ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
    signal: AbortSignal.timeout(12_000),
  }).catch(() => null);
  if (!res) return { ok: false, status: 0, json: null };
  return { ok: res.ok, status: res.status, json: (await res.json().catch(() => null)) as T | null };
}

/** The link that adds the bot to the server, with what it may do there. */
export const inviteUrl = (b: Pick<DiscordBot, 'appId' | 'guildId'>) =>
  `https://discord.com/oauth2/authorize?client_id=${b.appId}&scope=bot&permissions=${PERMISSIONS}${b.guildId ? `&guild_id=${b.guildId}&disable_guild_select=true` : ''}`;

/** Where Discord sends the ticks. */
export const endpointUrl = (tenantId = currentTenantId()) => `${publicUrl(tenantId).replace(/\/$/, '')}/api/discord`;

/** Finds out everything from the bot token: its app, the B2B channel (from the webhook), whether it is in the server,
 *  who may tick, and tells Discord to send the ticks to Thuso. What is not right yet is said in words. */
export async function connectBot(tenantId = currentTenantId(), now = Date.now()): Promise<DiscordBot | null> {
  const s = settings(tenantId);
  if (!s.discordBot) { saveBot(undefined, tenantId); return null; }
  const token = s.discordBot;
  const bot: DiscordBot = { appId: '', publicKey: '', name: '', channelId: '', guildId: '', who: [], notFound: [], inServer: false, endpoint: false, problem: '', checkedAt: now };
  const done = (problem: string) => { bot.problem = problem; saveBot(bot, tenantId); return bot; };
  const app = await call<{ id?: string; verify_key?: string; name?: string; bot?: { username?: string } }>(token, '/applications/@me', { tenantId });
  if (!app.ok || !app.json?.id || !/^[0-9a-f]{64}$/i.test(app.json.verify_key || '')) {
    return done(app.status === 401 ? 'Discord does not know that token. Copy it again: Discord Developer Portal → your app → Bot → Reset Token.' : 'Discord could not be reached. Save again in a minute.');
  }
  bot.appId = app.json.id;
  bot.publicKey = app.json.verify_key!.toLowerCase();
  bot.name = app.json.bot?.username || app.json.name || 'the bot';
  if (!isDiscordHook(s.discordWebhook)) return done('Save the B2B webhook address too: the bot posts in the same channel.');
  const hook = await fetch(s.discordWebhook, { signal: AbortSignal.timeout(12_000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null) as { channel_id?: string; guild_id?: string } | null;
  if (!hook?.channel_id || !hook.guild_id) return done('The B2B webhook did not say which channel it posts to. Check its address.');
  bot.channelId = String(hook.channel_id);
  bot.guildId = String(hook.guild_id);
  // Kept now: Discord checks the address below by sending it a signed ping, and that needs the app's key.
  saveBot(bot, tenantId);
  bot.inServer = (await call(token, `/channels/${bot.channelId}`, { tenantId })).ok;
  // In the server, but the channel is private: it has to be let in, not invited again.
  const hidden = !bot.inServer && (await call(token, `/guilds/${bot.guildId}`, { tenantId })).ok;
  // The people who may tick, who is cheered for a call booked, and who is on the calls: an ID as it is, a name found in the server.
  const found = new Map<string, string>();
  const people = async (list: string): Promise<string[]> => {
    const ids: string[] = [];
    for (const raw of list.split(/[,;\n]+/).map((x) => x.trim().replace(/^@/, '')).filter(Boolean).slice(0, 10)) {
      const key = raw.toLowerCase();
      const id = discordUserId(raw) || found.get(key) || '';
      if (id) { ids.push(id); continue; }
      if (!bot.inServer) { if (!bot.notFound.includes(raw)) bot.notFound.push(raw); continue; }
      const r = await call<{ user?: { id?: string; username?: string; global_name?: string }; nick?: string }[]>(token, `/guilds/${bot.guildId}/members/search?query=${encodeURIComponent(raw.slice(0, 40))}&limit=10`, { tenantId });
      const all = Array.isArray(r.json) ? r.json : [];
      const same = all.filter((x) => [x.user?.username, x.user?.global_name, x.nick].some((n) => (n || '').toLowerCase() === key));
      const pick = same.length === 1 ? same[0] : all.length === 1 ? all[0] : null;
      if (pick?.user?.id) { found.set(key, String(pick.user.id)); ids.push(String(pick.user.id)); } else if (!bot.notFound.includes(raw)) bot.notFound.push(raw);
    }
    return [...new Set(ids)];
  };
  bot.who = await people(s.askWho);
  bot.cheer = await people(s.cheerWho);
  bot.brief = await people(s.briefWho);
  const ep = await call(token, '/applications/@me', { method: 'PATCH', body: { interactions_endpoint_url: endpointUrl(tenantId) }, tenantId });
  bot.endpoint = ep.ok;
  return done(
    hidden ? `${bot.name} is in your server but cannot see the B2B channel (it is private). In Discord: the channel's settings → Permissions → Add members or roles → ${bot.name}, allow View Channel, Send Messages and Embed Links. Then save here again.`
      : !bot.inServer ? `Add ${bot.name} to your server: open the invite link, choose the server, press Authorise, then save here again.`
      : !bot.endpoint ? `Discord could not reach Thuso to send the ticks. In the Discord Developer Portal → your app → General Information, set the Interactions Endpoint URL to ${endpointUrl(tenantId)}, then save here again.`
        : bot.notFound.length ? `Not found in the server: ${bot.notFound.join(', ')}. Write their Discord username (or ID). Until then they are not tagged${s.askWho.trim() ? `, and only the ones found may tick${bot.who.length ? '' : ', so nobody can'}` : ''}.`
          : '',
  );
}

/** Was this request really sent by Discord (signed with the app's key)? */
export function signedByDiscord(publicKeyHex: string, signature: string, timestamp: string, body: string): boolean {
  try {
    if (!/^[0-9a-f]{64}$/i.test(publicKeyHex) || !/^[0-9a-f]{128}$/i.test(signature) || !/^\d{1,12}$/.test(timestamp)) return false;
    const key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(publicKeyHex, 'hex')]), format: 'der', type: 'spki' });
    return verify(null, Buffer.from(timestamp + body), key, Buffer.from(signature, 'hex'));
  } catch {
    return false;
  }
}

const draftOf = (c: Company) => c.thread.find((m) => m.kind === 'first' && m.status === 'draft');

/** Companies whose first email is written for them and waits for a person, best first (a second person at a company
 *  that did not answer, too). Thuso's plain backup is never asked about here: a tick sends it as it is, and nobody
 *  would have read it. */
export function waiting(tenantId = currentTenantId()): Company[] {
  return companies(tenantId).filter((c) => { const m = draftOf(c); return (c.stage === 'approved' || secondOn(c)) && m && !isBackup(m) && !mayNotWrite(c, 'first', tenantId); })
    .sort((a, b) => b.score - a.score || b.foundAt - a.foundAt);
}

/** Approved, but their first email is Thuso's plain backup: the AI is asked again. */
const rewriting = (tenantId: string) => companies(tenantId).filter((c) => { const m = (c.stage === 'approved' || secondOn(c)) && c.thread.find((x) => x.kind === 'first' && (x.status === 'draft' || x.status === 'ready')); return m && isBackup(m) && !mayNotWrite(c, 'first', tenantId); });

/** Still being written: the week's good ones not yet approved, approved without a first email, or a backup the AI is asked about again. */
function stillWriting(tenantId: string, now: number): boolean {
  const s = settings(tenantId);
  const since = sastDay(now - 7 * 86_400_000);
  return companies(tenantId).some((c) => !mayNotWrite(c, 'first', tenantId) && ((c.stage === 'found' && onList(c, s) && c.listedOn >= since) || (c.stage === 'approved' && !c.thread.some((m) => m.kind === 'first' && m.status !== 'failed')) || (secondOn(c) && !secondEmails(c).some((m) => m.status !== 'failed'))))
    // A second person still to be looked for this morning.
    || companies(tenantId).some((c) => secondDue(c, s, now))
    || rewriting(tenantId).some((c) => c.thread.some((m) => m.kind === 'first' && (m.tries || 1) < MAX_TRIES));
}

/** Whole lines, the latest kept, so a link is never cut. */
function fit(lines: string[], max: number): string {
  const out = [...lines];
  while (out.length > 1 && out.join('\n').length > max) out.shift();
  const left = lines.length - out.length;
  return [...(left ? [`…and ${left} earlier (in Thuso)`] : []), ...out].join('\n').slice(0, max + 40);
}

const where = (c: Company) => [c.city || c.province, peopleOf(c.size)].filter(Boolean).map((x) => plain(x, 50)).join(' · ');
const whyNow = (c: Company) => plain(c.facts.find((f) => f.sign)?.text || c.fit[0] || c.scoreWhy || c.what, 150);
/** "info@acme.co.za said nothing since Monday 7 December: now to Thandi, HR Manager". */
const secondLine = (c: Company) => {
  if (!secondOn(c) || !c.second) return '';
  const first = c.second.first;
  const was = first.name || (generalAddress(first.email) ? `the general inbox (${first.email})` : first.email);
  const now = [c.contact.name, c.contact.role].filter(Boolean).join(', ') || c.contact.email;
  const on = new Intl.DateTimeFormat('en-ZA', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Africa/Johannesburg' }).formatToParts(new Date(c.second.firstAt)).filter((p) => p.type !== 'literal').map((p) => p.value).join(' ');
  return plain(`Second person: no answer from ${was} since ${on}, so this goes to ${now}`, 220);
};

/** The message: two lines a company, a link to everything, and the two lists to tick. */
export function askCard(tenantId = currentTenantId(), now = Date.now(), notes: string[] = []): Record<string, unknown> {
  const s = settings(tenantId);
  const run = runState(tenantId);
  const all = waiting(tenantId);
  // As many as fit whole in one message (a cut link would not open).
  const list: Company[] = [];
  const lines: string[] = [];
  const short = all.length > LONG;
  for (const c of all.slice(0, MOST)) {
    const line = short
      ? `**${list.length + 1}. ${plain(c.name, 60)}** · ${c.score}/10${secondOn(c) ? ' · second person' : ''} · ${link(viewUrl(c, tenantId, now), 'Research and email')}`
      : `**${list.length + 1}. ${plain(c.name, 70)}** · ${c.score}/10${where(c) ? ` · ${where(c)}` : ''}\n${secondLine(c) || whyNow(c)} · ${link(viewUrl(c, tenantId, now), 'Research and email')}`;
    if ([...lines, line].join(short ? '\n' : '\n\n').length > 4000) break;
    list.push(c);
    lines.push(line);
  }
  const done = run.askDone?.day === sastDay(now) ? run.askDone.lines : [];
  const who = (s.bot?.who || []).map((id) => `<@${id}>`).join(' ');
  const blocked = sendingBlocked(tenantId);
  const again = rewriting(tenantId).length;
  // A choice in a list never pings or formats anything: only shortened.
  const flat = (t: string) => t.replace(/\s+/g, ' ').trim().slice(0, 100);
  const options = (withEmail: boolean) => list.map((c) => ({ label: flat(c.name) || c.id, value: c.id, description: flat(withEmail ? `${c.score}/10 · ${secondOn(c) ? 'second person: ' : ''}to ${c.contact.email}` : secondOn(c) ? `Not the second person: call them instead` : `${c.score}/10${where(c) ? ` · ${where(c)}` : ''}`) }));
  const embeds: Record<string, unknown>[] = [];
  if (list.length) {
    embeds.push({
      title: `${list.length} first ${list.length === 1 ? 'email' : 'emails'} to OK`, url: page(tenantId), color: 0xff7300,
      description: lines.join(short ? '\n' : '\n\n'),
      footer: { text: `${all.length > list.length ? `${all.length - list.length} more in Thuso · ` : ''}${again ? `${again} more once the AI has written their email · ` : ''}${blocked ? `Not sent yet: ${blocked}` : `What you tick goes on weekdays from 08:30 to 16:30, ${s.sendPerDay} a day.`}`.slice(0, 2000) },
    });
  }
  if (done.length || notes.length) {
    // Discord takes 6000 characters across a message's embeds: the list first, then what is done.
    const used = embeds.reduce((n, e) => n + String(e.title || '').length + String(e.description || '').length + String((e.footer as { text?: string } | undefined)?.text || '').length, 0);
    embeds.push({ title: 'Done today', color: 0x0a1733, description: fit([...done, ...notes.map((n) => `Not done: ${plain(n, 200)}`)], Math.min(3800, Math.max(400, 5900 - used - 20))) });
  }
  return {
    content: list.length ? `${who ? `${who} ` : ''}**Companies to write to today.** Tick the ones whose first email may go. Each link shows the research and the email.` : '**All done for today.** Nothing else is waiting.',
    embeds,
    components: list.length ? [
      { type: 1, components: [{ type: 3, custom_id: 'b2b:ok', placeholder: 'Send their first email', min_values: 1, max_values: list.length, options: options(true) }] },
      { type: 1, components: [{ type: 3, custom_id: 'b2b:no', placeholder: 'Not for us (Thuso finds fewer like them)', min_values: 1, max_values: list.length, options: options(false) }] },
    ] : [],
    allowed_mentions: { parse: [], users: (s.bot?.who || []).slice(0, 10) },
  };
}

/** Posts as the bot, in the B2B channel. */
async function botPost(tenantId: string, body: Record<string, unknown>): Promise<{ ok: boolean; status: number }> {
  const s = settings(tenantId);
  if (!s.discordBot || !s.bot?.channelId) return { ok: false, status: 0 };
  const r = await call(s.discordBot, `/channels/${s.bot.channelId}/messages`, { method: 'POST', body, tenantId });
  return { ok: r.ok, status: r.status };
}

/** To the B2B channel: as the bot when it is connected (it can be answered and can tag people), otherwise by the webhook. */
export async function toChannel(tenantId: string, body: Record<string, unknown>): Promise<boolean> {
  if (askReady(settings(tenantId))) return (await botPost(tenantId, body)).ok;
  const { components: _no, ...rest } = body;
  return postBody(rest, tenantId);
}

/** A test from the bot: it can post here, with something to tick. */
export async function botTest(tenantId = currentTenantId()): Promise<boolean> {
  return (await botPost(tenantId, { content: 'Test from Thuso: the B2B companies will be asked about here, with lists to tick. Nothing to do.', allowed_mentions: { parse: [] } })).ok;
}

/** Each weekday from the hour in Settings, once: the companies whose first email waits, after the morning's research
 *  and their emails are written (two hours at most). Nothing waiting: no message. */
export async function postAsk(tenantId = currentTenantId(), now = Date.now()): Promise<number> {
  const s = settings(tenantId);
  const run = runState(tenantId);
  const today = sastDay(now);
  if (!askReady(s) || !isWorkday(now, tenantId) || sastHour(now) < s.askHour || run.askPostedDay === today) return 0;
  if ((run.askTriedAt || 0) > now - 30 * 60_000) return 0;
  const late = sastHour(now) >= s.askHour + 2;
  if (!late && ((s.researchOn && !(run.day === today && run.done)) || stillWriting(tenantId, now))) return 0;
  const list = waiting(tenantId);
  if (!list.length) { run.askPostedDay = today; saveRun(tenantId); return 0; }
  run.askDone = { day: today, lines: [] };
  run.askTriedAt = now;
  saveRun(tenantId);
  const r = await botPost(tenantId, askCard(tenantId, now));
  if (!r.ok) {
    log('system', 'error', `B2B: the companies could not be asked about in Discord (Discord said ${r.status || 'nothing'}). Thuso tries again in half an hour.`);
    return 0;
  }
  run.askPostedDay = today;
  saveRun(tenantId);
  log('system', 'info', `B2B: asked in Discord about ${Math.min(list.length, MOST)} first ${list.length === 1 ? 'email' : 'emails'}.`);
  return list.length;
}

export interface Interaction {
  type: number;
  application_id?: string;
  channel_id?: string;
  data?: { custom_id?: string; values?: unknown[] };
  member?: { nick?: string | null; user?: { id?: string; username?: string; global_name?: string | null } };
  user?: { id?: string; username?: string; global_name?: string | null };
}

export const quiet = (text: string) => ({ type: 4, data: { content: text.slice(0, 1900), flags: 64, allowed_mentions: { parse: [] } } });

/** Someone ticked: the same as OK (or No) on the B2B page. The message is updated to what is still waiting. */
export function onInteraction(i: Interaction, tenantId = currentTenantId(), now = Date.now()): Record<string, unknown> {
  if (i.type === 1) return { type: 1 };
  const kind = i.data?.custom_id;
  if (i.type !== 3 || (kind !== 'b2b:ok' && kind !== 'b2b:no')) return quiet('Thuso does not know that one.');
  const s = settings(tenantId);
  if (!s.bot || i.channel_id !== s.bot.channelId) return quiet('This only works in the B2B channel.');
  const user = i.member?.user || i.user;
  const name = plain(i.member?.nick || user?.global_name || user?.username || 'someone', 60);
  if (s.askWho.trim() && !s.bot.who.includes(String(user?.id || ''))) return quiet(`Only ${plain(s.askWho, 120)} may tick these. You can still OK them in Thuso: ${page(tenantId)}`);
  const by = `${name} in Discord`;
  const run = runState(tenantId);
  if (run.askDone?.day !== sastDay(now)) run.askDone = { day: sastDay(now), lines: [] };
  const notes: string[] = [];
  for (const id of (Array.isArray(i.data?.values) ? i.data!.values : []).map(String).slice(0, 25)) {
    const c = getCompany(id, tenantId);
    if (!c) continue;
    if (kind === 'b2b:ok') {
      const m = draftOf(c);
      if (!m) { notes.push(`${c.name}: its first email was OK'd or changed already`); continue; }
      if (isBackup(m)) { notes.push(`${c.name}: its email is Thuso's plain backup, not written for them. Thuso asks the AI again and brings it back here`); continue; }
      const why = notFit(c, m, tenantId, now) || draftProblems(m.subject, m.text, m.kind).join(', ');
      if (why) { notes.push(`${c.name}: ${why}`); continue; }
      Object.assign(m, { status: 'ready', error: undefined, by });
      Object.assign(c, { decidedBy: by, decidedAt: now });
      saveCompany(c, tenantId);
      // With its link, so the research and the email can be opened later too.
      run.askDone.lines.push(`OK'd by ${name}: ${link(viewUrl(c, tenantId, now), plain(c.name, 80))} · ${c.score}/10`);
      log('system', 'info', `B2B: ${name} OK'd the first email to ${c.name} in Discord.`);
    } else {
      // A second person: not written to, and the company is called instead (it is never "not for us" once written to).
      if (secondOn(c) && draftOf(c)) {
        skipSecond(c, `${name} chose not to, in Discord`, tenantId);
        run.askDone.lines.push(`No second person (${name}): ${link(viewUrl(c, tenantId, now), plain(c.name, 80))}, called instead`);
        continue;
      }
      if (c.contactedAt || !['found', 'approved'].includes(c.stage)) { notes.push(`${c.name}: it was written to already`); continue; }
      reject(c, 'Not a real fit', by);
      run.askDone.lines.push(`Not for us (${name}): ${link(viewUrl(c, tenantId, now), plain(c.name, 80))}`);
      log('system', 'info', `B2B: ${name} said ${c.name} is not for us, in Discord.`);
    }
  }
  saveRun(tenantId);
  // An edit pings nobody.
  return { type: 7, data: { ...askCard(tenantId, now, notes), allowed_mentions: { parse: [] } } };
}
