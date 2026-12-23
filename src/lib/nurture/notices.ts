import { currentTenantId } from '@/lib/auth/tenantContext';
import { getTenantIntegrations } from '@/lib/auth/accounts';
import { problemsBetween } from '@/lib/engine/problems';
import { tenantDoc } from '@/lib/engine/tenantDoc';
import { discordWebhook, isDiscordHook } from './qualify';

/* A note the team reads once, in Discord: what happened in an outage, that it
 * is over, and what to look at first next time, so it is there to look back
 * on. Each goes once per workspace, only to a live one that went through it
 * (it had something failing in that time), and only for two weeks after. */

export interface Notice { id: string; from: number; to: number; until: number; title: string; text: string }

export const NOTICES: Notice[] = [
  {
    id: 'outage-2026-12-21',
    from: Date.parse('2026-12-21T00:00:00+02:00'),
    to: Date.parse('2026-12-23T06:00:00+02:00'),
    until: Date.parse('2027-01-07T00:00:00+02:00'),
    title: '✅ Resolved: Thuso was down from 21 to 23 December',
    text: [
      '**What happened**',
      '• **21 Dec, from about 06:45:** the server\'s storage filled up. Thuso could not save, so new leads, replies, emails, WhatsApp and the AI stopped. Old backups and caches were removed to make room.',
      '• **22–23 Dec:** bots on the internet kept trying to log in to the server through SSH (remote login), over and over. That held the server\'s CPU at 100%, so everything on it froze: the site did not load, and emails, the mailbox, the AI, ManyChat and the dialer all timed out. SSH was switched off and blocked. No login succeeded.',
      '',
      '**Now**',
      'Everything has worked again since about 01:30 on 23 December. Thuso caught up by itself: the qualified leads went to the dialer, the mailbox was read from where it stopped, and people who wrote on WhatsApp in the last 24 hours were picked up and answered. Nothing was wrong with the accounts, keys or billing.',
      '',
      '**If it happens again, look here first**',
      'When several things fail at once (the site is slow, and emails, replies, the AI and WhatsApp all time out), it is the server, not the accounts: don\'t change keys, passwords or billing. On the server, open Task Manager → Performance and check:',
      '1. **CPU**: stuck near 100%?',
      '2. **Memory**: nearly full?',
      '3. **Storage**: less than 5 GB free?',
      'Thuso now watches these three itself. It posts here when one stays too high, and again when it is back to normal, with what happened. It also tidies its own old files every hour.',
    ].join('\n'),
  },
];

const doc = tenantDoc<{ posted: Record<string, number> }>('notices', () => ({ posted: {} }));
const busy = new Set<string>();

/** The notes this workspace is still to get. */
export function noticesDue(tenantId = currentTenantId(), now = Date.now(), list = NOTICES): Notice[] {
  if (getTenantIntegrations(tenantId).liveOutreachEnabled !== true) return [];
  const posted = doc.get(tenantId).posted;
  return list.filter((n) => !posted[n.id] && now < n.until && now >= n.to && problemsBetween(n.from, n.to, tenantId).length > 0);
}

/** Called once a minute by the always-on pump. Returns how many were posted. */
export async function postNotices(tenantId = currentTenantId(), now = Date.now(), list = NOTICES): Promise<number> {
  if (busy.has(tenantId)) return 0;
  const due = noticesDue(tenantId, now, list);
  const hook = discordWebhook(tenantId);
  if (!due.length || !isDiscordHook(hook)) return 0;
  busy.add(tenantId);
  let n = 0;
  try {
    for (const note of due) {
      const res = await fetch(`${hook}?wait=true`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'Thuso', allowed_mentions: { parse: [] }, embeds: [{ title: note.title, description: note.text.slice(0, 4000), color: 0x12805c, timestamp: new Date(now).toISOString() }] }),
        signal: AbortSignal.timeout(10_000),
      }).catch(() => null);
      // Not posted: next minute.
      if (!res?.ok) break;
      doc.get(tenantId).posted[note.id] = now;
      doc.save(tenantId);
      n++;
    }
  } finally {
    busy.delete(tenantId);
  }
  return n;
}
