import { tenantDoc } from '@/lib/engine/tenantDoc';
import { currentTenantId } from '@/lib/auth/tenantContext';
import { log as storeLog } from '@/lib/engine/store';
import { getRecord } from '@/lib/data/records';
import { LEADS_SOURCE_ID } from '@/lib/data/sources';
import { settings as outboundSettings } from '@/lib/outbound/store';
import { discordWebhook, dialerConnection, dialerLeadUrl, isDiscordHook, leadCard, type CardView } from './qualify';

/* The lead cards Thuso posted before they were made short (the whole brief,
 * phone and email, ten lines or more) are shortened in place, by themselves:
 * no button. Once a minute Thuso reads the channel back from the newest
 * message, a page at a time, and rewrites each long card of its own into the
 * short one (lib/nurture/qualify.ts, leadCard) from what the card itself
 * says. The brief is in the lead's notes in the dialer, so nothing is lost.
 *
 * It needs Thuso's Discord bot (the one B2B uses) to read the channel: a
 * webhook can edit what it posted but cannot read the channel. The edits go
 * through the webhook. It stops for good once it reaches the channel's first
 * message; short cards, reports and notes are left as they are. */

const log: typeof storeLog = (actor, level, text, extra = {}) => storeLog(actor, level, text, { dept: 'admissions', ...extra });

const API = 'https://discord.com/api/v10';
const PAGE = 100;
const GAP_MS = 400;

type TidyState = { done: boolean; before?: string; looked: number; shortened: number; failed: number; problem?: string; tryAt?: number; doneAt?: number };
const tidyDoc = tenantDoc<TidyState>('discord-tidy', () => ({ done: false, looked: 0, shortened: 0, failed: 0 }));
const running = new Set<string>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface OldCard { title?: string; description?: string }

const RANK = [/^took the quiz/, /^watched/, /^opened/, /^holds/];

/** The old card's "Engagement" list in the short card's words ("opened 1 email", "took the quiz"). */
function oldDid(text: string, programme: string): string[] {
  const parts = text.replace(/,? ?last opened "[^"]*"/g, '').split(/, (?![^(]*\))/).map((x) => x.trim()).filter(Boolean);
  const out: string[] = [];
  for (const p of parts) {
    const quiz = /^took the career-fit quiz(?: \((.*)\))?$/.exec(p);
    if (quiz) {
      const best = /best fit ([^)]+)$/.exec(quiz[1] || '')?.[1]?.trim() || '';
      out.push(`took the quiz${best && !programme.toLowerCase().startsWith(best.toLowerCase()) ? ` (best fit ${best})` : ''}`);
    } else if (/^opened \d+ emails?$/.test(p)) out.push(p);
    else if (/video/.test(p)) out.push('watched their video');
    else if (/^holds voucher/.test(p)) out.push('holds a voucher');
  }
  const rank = (x: string) => RANK.findIndex((r) => r.test(x));
  return out.sort((a, b) => rank(a) - rank(b));
}

/** What Thuso knows now about a lead on an old card: their page in the dialer, and who has them there today. */
export type LeadNow = (email: string) => { url?: string; assignee?: string };

/**
 * A long lead card Thuso posted before, read back into the short card's facts; null when it is not one (a report,
 * a note, a card that is short already). `now` finds the lead by their email: their page in the dialer, and who has
 * them today (the card may be weeks old).
 */
export function parseOldCard(card: OldCard, now: LeadNow = () => ({})): CardView | null {
  const d = String(card.description || '');
  if (!/^Thuso (qualified|sent):/.test(d) || !/^Engagement: /m.test(d)) return null;
  const title = String(card.title || '').replace(/^\[TEST\] /, '');
  const cut = title.indexOf(': ');
  if (cut < 1) return null;
  const reason = title.slice(cut + 2).trim();
  const hot = /^is hot\b/.test(reason);
  const line = (label: string) => new RegExp(`^${label}: (.+)$`, 'm').exec(d)?.[1]?.trim() || '';
  const programme = line('Programme').replace(/^not chosen yet$/, '');
  const eng = /^Engagement: (\d+) points?(?: · (.+))?$/m.exec(d);
  const inDialer = /^In the dialer: /m.test(d);
  const outside = /^Not in the dialer \((.*)\): call from here\.$/m.exec(d);
  // "Call this number" on the cards posted before; "Number to call" in the brief since.
  const phone = (/^(?:Call this number|Number to call): (\S+)/m.exec(d)?.[1] || line('Phone')).replace(/^none$/, '');
  const today = inDialer ? now(line('Email').toLowerCase()) : {};
  return {
    name: title.slice(0, cut).trim(),
    said: hot ? 'is hot' : reason,
    hot,
    programme,
    points: eng?.[1] || '0',
    did: oldDid(eng?.[2] || '', programme),
    bestTime: line('Best time to call') || undefined,
    quote: /^(?:They said|Their last reply): "(.*)"$/m.exec(d)?.[1] || undefined,
    assignee: today.assignee || /^In the dialer: .*?, assigned to ([^.\n]+)\./m.exec(d)?.[1]?.trim() || '',
    inDialer,
    ...(outside ? { outside: { why: outside[1], phone } } : {}),
    ...(today.url ? { url: today.url } : {}),
  };
}

type Msg = { id: string; webhook_id?: string; embeds?: { title?: string; description?: string; color?: number; timestamp?: string }[] };

async function discord(url: string, init: RequestInit = {}): Promise<{ ok: boolean; status: number; json: unknown }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(12_000) }).catch(() => null);
    if (!res) return { ok: false, status: 0, json: null };
    const json = await res.json().catch(() => null);
    // Discord asks to slow down: wait as long as it says, then once more.
    if (res.status === 429) { await sleep(Math.min(10_000, Math.ceil(Number((json as { retry_after?: number })?.retry_after || 1) * 1000))); continue; }
    return { ok: res.ok, status: res.status, json };
  }
  return { ok: false, status: 429, json: null };
}

function stop(tenantId: string, st: TidyState, problem: string, retryMs: number, now: number) {
  if (st.problem !== problem) log('system', 'error', `Shortening Thuso's past lead cards in Discord is waiting: ${problem}`);
  tidyDoc.set({ ...st, problem, tryAt: now + retryMs }, tenantId);
}

/** Called once a minute by the pump: shortens the next past cards, for up to `budgetMs`, until it reaches the first. */
export async function tidyPastCards(tenantId = currentTenantId(), now = Date.now(), budgetMs = 40_000): Promise<TidyState> {
  const st = tidyDoc.get(tenantId);
  if (st.done || (st.tryAt && now < st.tryAt) || running.has(tenantId)) return st;
  const hook = discordWebhook(tenantId);
  if (!isDiscordHook(hook)) return st;
  running.add(tenantId);
  try {
    const token = outboundSettings(tenantId).discordBot;
    if (!token) { stop(tenantId, st, 'it needs Thuso’s Discord bot to read the channel (B2B → Settings → Discord bot).', 6 * 3_600_000, now); return tidyDoc.get(tenantId); }
    const hookInfo = await discord(hook);
    const info = hookInfo.json as { id?: string; channel_id?: string } | null;
    if (!hookInfo.ok || !info?.id || !info.channel_id) { stop(tenantId, st, `Discord did not say which channel the webhook posts in (HTTP ${hookInfo.status}).`, 30 * 60_000, now); return tidyDoc.get(tenantId); }

    const { url: dialerUrl } = dialerConnection(tenantId);
    const leadNow: LeadNow = (email) => {
      const f = email ? getRecord(LEADS_SOURCE_ID, email)?.fields : undefined;
      return f ? { url: dialerLeadUrl(dialerUrl, f.dialer_lead_id), assignee: f.dialer_assigned_to || '' } : {};
    };
    const auth = { Authorization: `Bot ${token}`, 'User-Agent': 'DiscordBot (thuso, 1)' };
    const start = Date.now();
    const s: TidyState = { ...st, problem: undefined, tryAt: undefined };

    while (Date.now() - start < budgetMs) {
      const page = await discord(`${API}/channels/${info.channel_id}/messages?limit=${PAGE}${s.before ? `&before=${s.before}` : ''}`, { headers: auth });
      if (!page.ok) {
        tidyDoc.set(s, tenantId);
        const words = page.status === 403 || page.status === 404
          ? 'Thuso’s Discord bot cannot read the leads channel. In Discord, open the channel’s settings → Permissions, add the bot, and allow View Channel and Read Message History.'
          : `Discord did not answer (HTTP ${page.status}).`;
        stop(tenantId, s, words, page.status === 403 || page.status === 404 ? 6 * 3_600_000 : 10 * 60_000, now);
        return tidyDoc.get(tenantId);
      }
      const msgs = (Array.isArray(page.json) ? page.json : []) as Msg[];
      for (const m of msgs) {
        if (Date.now() - start >= budgetMs) { tidyDoc.set(s, tenantId); return s; }
        const old = m.webhook_id === info.id ? m.embeds?.[0] : undefined;
        const view = old ? parseOldCard(old, leadNow) : null;
        if (old && view) {
          const card = leadCard(view);
          const edited = await discord(`${hook}/messages/${m.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ embeds: [{
              title: `${/^\[TEST\] /.test(old.title || '') ? '[TEST] ' : ''}${card.title}`.slice(0, 250), ...(card.url ? { url: card.url } : {}),
              description: card.description, footer: { text: card.footer }, color: old.color, ...(old.timestamp ? { timestamp: old.timestamp } : {}),
            }] }),
          });
          if (edited.ok) s.shortened++; else s.failed++;
          await sleep(GAP_MS);
        }
        s.looked++;
        s.before = m.id;
      }
      if (msgs.length < PAGE) {
        const done = { ...s, done: true, doneAt: Date.now() };
        tidyDoc.set(done, tenantId);
        log('system', 'info', `Thuso's past lead cards in Discord are short now: ${done.shortened} shortened${done.failed ? `, ${done.failed} could not be changed` : ''} (${done.looked} messages read). The full brief of each lead is in their notes in the dialer.`);
        return done;
      }
      tidyDoc.set(s, tenantId);
    }
    return s;
  } finally {
    running.delete(tenantId);
  }
}
