import { currentTenantId } from '@/lib/auth/tenantContext';
import { publicUrl } from '@/lib/engine/store';
import { isDiscordHook } from '@/lib/nurture/qualify';
import { fitLines } from '@/lib/nurture/report';
import { peopleOf, type Company } from './types';
import { settings } from './store';

/* B2B's own Discord channel: the morning's companies, and a card when one is
 * ready for a call. Never the Admissions channel. */

const page = (tenantId: string) => `${publicUrl(tenantId).replace(/\/$/, '')}/outbound`;
// Text from the web never formats our card or pings anyone.
const plain = (t: string, max = 200) => t.replace(/[*_~`|<>[\]()@]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

async function post(body: Record<string, unknown>, tenantId: string): Promise<boolean> {
  const hook = settings(tenantId).discordWebhook;
  if (!isDiscordHook(hook)) return false;
  const res = await fetch(`${hook}?wait=true`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'Thuso', allowed_mentions: { parse: [] }, ...body }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  return Boolean(res?.ok);
}

const facts = (c: Company) => [c.sector, [c.city, c.province].filter(Boolean).join(', '), peopleOf(c.size) || 'size not known'].filter(Boolean).map((x) => plain(x, 60)).join(' · ');

/** The morning's companies, best first. */
export function listCard(list: Company[], o: { found: number; spent: number; budget: number; note?: string }, tenantId = currentTenantId()) {
  return {
    embeds: [{
      title: `🏢 B2B: ${list.length} ${list.length === 1 ? 'company' : 'companies'} to choose from`,
      url: page(tenantId),
      color: 0x0a1733,
      description: fitLines([
        ...list.map((c, i) => `**${i + 1}. ${plain(c.name, 80)}** · ${c.score}/10 · ${facts(c)}\n${plain(c.fit[0] || c.scoreWhy || c.what, 160)}${c.contact.email ? '' : ' _(no email address yet)_'}`),
      ], 3600) || 'Nobody good enough today.',
      fields: [{ name: 'Choose in Thuso', value: `${page(tenantId)}\nSay yes or no to each. Nothing is sent to a company before that.` }],
      footer: { text: `Looked at ${o.found} today · about $${o.spent.toFixed(2)} of $${o.budget} this month${o.note ? ` · ${o.note}` : ''}` },
    }],
  };
}

export const postList = (list: Company[], o: Parameters<typeof listCard>[1], tenantId = currentTenantId()) => post(listCard(list, o, tenantId), tenantId);

/** "Here is a client I got you." */
export function handoverCard(c: Company, tenantId = currentTenantId()) {
  const s = settings(tenantId);
  const said = [['Need', c.said.need], ['People', c.said.people], ['When', c.said.timing], ['Budget', c.said.budget], ['Decides', c.said.decider]].filter(([, v]) => v).map(([k, v]) => `**${k}:** ${plain(String(v), 160)}`);
  const last = [...c.thread].reverse().find((m) => m.who === 'them');
  return {
    content: `🤝 **A client I got you${s.callsWith ? `, ${plain(s.callsWith, 60)}` : ''}:** ${plain(c.name, 80)} is ready for a call.`,
    embeds: [{
      title: plain(c.name, 120), url: page(tenantId), color: 0xff7300,
      description: [
        `${facts(c)}`, plain(c.what, 240), '',
        ...(said.length ? said : ['They asked to talk.']), '',
        `**Who:** ${plain([c.contact.name, c.contact.role].filter(Boolean).join(', ') || 'see the conversation', 120)}${c.contact.phone ? ` · ${plain(c.contact.phone, 40)}` : ''}`,
        last ? `**Last thing they said:** "${plain(last.text, 300)}"` : '',
        c.summary ? `**In short:** ${plain(c.summary, 240)}` : '',
      ].filter((x, i, all) => x || all[i - 1]).join('\n').slice(0, 3900),
      fields: [{ name: 'Everything about them', value: page(tenantId) }],
    }],
  };
}

export const postHandover = (c: Company, tenantId = currentTenantId()) => post(handoverCard(c, tenantId), tenantId);

/** Cards, in as many messages as it takes: Discord takes 10 cards and 6000 characters a message, and a card is never cut. */
export async function postCards(content: string, cards: Record<string, unknown>[], tenantId = currentTenantId()): Promise<boolean> {
  const batches: Record<string, unknown>[][] = [];
  let cur: Record<string, unknown>[] = [];
  let size = content.length;
  for (const card of cards) {
    const n = JSON.stringify(card).length;
    if (cur.length && (cur.length >= 10 || size + n > 5400)) { batches.push(cur); cur = []; size = 0; }
    cur.push(card);
    size += n;
  }
  if (cur.length) batches.push(cur);
  let ok = true;
  for (let i = 0; i < batches.length; i++) ok = (await post({ ...(i === 0 ? { content: content.slice(0, 1900) } : {}), embeds: batches[i] }, tenantId)) && ok;
  return ok;
}

/** A link written so Discord never breaks it (a bracket in the address would end it early). */
const link = (url: string, words: string) => `[${words}](${url.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\s/g, '%20')})`;
const shortDay = (d: string) => { const t = Date.parse(d); return Number.isFinite(t) ? new Date(t).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', timeZone: 'Africa/Johannesburg' }) : ''; };

/** Lines into card descriptions of at most `max` characters each: a line is never split. */
function chunks(lines: string[], max = 3600): string[] {
  const out: string[] = [];
  let cur = '';
  for (const l of lines) { if (cur && cur.length + l.length + 2 > max) { out.push(cur); cur = ''; } cur = cur ? `${cur}\n\n${l}` : l; }
  if (cur) out.push(cur);
  return out;
}

/** Something new about the team's companies: a card for each person, each item with its date, what to talk about, and the page. */
export function watchCards(groups: { owner: string; items: { company: string; text: string; date: string; url: string; talk?: string }[] }[], tenantId = currentTenantId()): Record<string, unknown>[] {
  return groups.flatMap(({ owner, items }) => chunks(items.map((i) => [
    `**${plain(i.company, 80)}**${shortDay(i.date) ? ` · ${shortDay(i.date)}` : ''}`,
    plain(i.text, 260),
    `${i.talk ? `_Talk about:_ ${plain(i.talk, 140)} · ` : ''}${link(i.url, 'Read it')}`,
  ].join('\n'))).map((description, n) => ({
    title: `${plain(owner, 60)}${n ? ' (more)' : ''}`, url: `${page(tenantId)}`, color: owner === 'Not assigned' ? 0x8a94ad : 0xff7300, description,
  })));
}

/** The companies to call today, in a card (or a few). */
export function callCards(rows: { name: string; phone: string; who: string; emailed: string; why: string }[], tenantId = currentTenantId()): Record<string, unknown>[] {
  return chunks(rows.map((r) => `**${plain(r.name, 80)}** · ${plain(r.phone, 30)}\nAsk for ${plain(r.who, 100)} · ${plain(r.emailed, 160)}${r.why ? `\n_Why them:_ ${plain(r.why, 200)}` : ''}`))
    .map((description, n) => ({ title: n ? 'More to call' : 'To call today', url: page(tenantId), color: 0x0a1733, description, ...(n ? {} : { footer: { text: 'Say what came of each call on the B2B page (Today, Call them).' } }) }));
}
export const postNote = (text: string, tenantId = currentTenantId()) => post({ content: text.slice(0, 1900) }, tenantId);
/** Anything, by the webhook (it can tag people listed in allowed_mentions). */
export const postBody = (body: Record<string, unknown>, tenantId = currentTenantId()) => post(body, tenantId);
export const postTest = (tenantId = currentTenantId()) => post({ content: '🧪 Test from Thuso: the B2B channel works. Nothing to do.' }, tenantId);
