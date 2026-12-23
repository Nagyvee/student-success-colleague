import { currentTenantId } from '@/lib/auth/tenantContext';
import { getTenantIntegrations } from '@/lib/auth/accounts';
import { isFailing, KINDS, markTold, NEXT_TIME, problemsBetween, SERVER_KEYS, unreached, untold, type Problem } from '@/lib/engine/problems';
import { discordWebhook, isDiscordHook } from './qualify';
import { whatsappDay } from './whatsapp';

/* Something critical broke: the team hears at once, in Discord, instead of at
 * 17:00. One message when it breaks, one when it works again, nobody pinged.
 * Off until it is switched on (Channels & API → Qualified leads).
 *
 * The server's own (its storage, CPU or memory, or several services failing at
 * once) have their own switch, on unless switched off, and go from live
 * workspaces only (a practice one shares the channel and would say it twice).
 * When one is over, the message says what it was, what failed with it, and
 * what to look at first next time. */

const when = (t: number) => new Date(t).toLocaleString('en-ZA', { timeZone: 'Africa/Johannesburg', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });

const busy = new Set<string>();

const stop = (t: string) => `${t}${/[.!?]$/.test(t) ? '' : '.'}`;

/** The message about one problem. Pure. `along`: what else failed while a server problem lasted. `server`: the server
 *  is struggling now, so a service failing is probably not its account. */
export function alertCard(p: Problem, waiting = 0, o: { along?: string[]; server?: boolean } = {}): { title: string; description: string; color: number } {
  const k = KINDS[p.key];
  if (p.fixedAt && SERVER_KEYS.has(p.key)) {
    return {
      title: `✅ Resolved: ${k.was}`,
      description: [
        `From **${when(p.firstAt)}** to **${when(p.fixedAt)}**.`,
        `What it was: ${stop(p.why)}`,
        o.along?.length ? `Meanwhile: ${o.along.join('; ')}.` : '',
        `**Next time:** ${NEXT_TIME}`,
      ].filter(Boolean).join('\n'),
      color: 0x12805c,
    };
  }
  if (p.fixedAt) return { title: `✅ Working again: ${k.was}`, description: `From **${when(p.firstAt)}** to **${when(p.fixedAt)}**.${p.people.length ? ` Not reached: ${p.people.slice(0, 8).join(', ')}${p.people.length > 8 ? ` and ${p.people.length - 8} more` : ''}.` : ''}`, color: 0x12805c };
  return {
    title: `🚨 Critical: ${k.what}`,
    description: [
      `Since **${when(p.firstAt)}**.`,
      `Why: ${stop(p.why)}`,
      p.people.length ? `Not reached: ${p.people.slice(0, 8).join(', ')}${p.people.length > 8 ? ` and ${p.people.length - 8} more` : ''}.` : '',
      waiting ? `${waiting} lead${waiting === 1 ? ' is' : 's are'} waiting for one.` : '',
      o.server && unreached(p) ? 'The server is struggling right now, so this is probably not the account: look at the server first.' : '',
      `**What to do:** ${k.fix}`,
    ].filter(Boolean).join('\n'),
    color: 0xd92d20,
  };
}

/** The server's alerts: on unless switched off, and from a live workspace only. */
export function serverAlertsOn(tenantId = currentTenantId()): boolean {
  const ti = getTenantIntegrations(tenantId);
  return ti.liveOutreachEnabled === true && ti.handoff?.serverAlertsOn !== false;
}

/** Called once a minute by the always-on pump. Returns how many messages went. */
export async function alertProblems(tenantId = currentTenantId(), now = Date.now()): Promise<number> {
  const all = getTenantIntegrations(tenantId).handoff?.alertsOn === true;
  const server = serverAlertsOn(tenantId);
  if ((!all && !server) || busy.has(tenantId)) return 0;
  const hook = discordWebhook(tenantId);
  if (!isDiscordHook(hook)) return 0;
  const { broke, fixed } = untold(tenantId, now);
  const struggling = ['disk', 'cpu', 'memory', 'server'].some((k) => isFailing(k as Problem['key'], tenantId));
  let n = 0;
  busy.add(tenantId);
  try {
    for (const p of [...broke, ...fixed].filter((x) => (SERVER_KEYS.has(x.key) ? server : all))) {
      const waiting = p.key === 'whatsapp' && !p.fixedAt ? whatsappDay(now, now, tenantId, now).waiting : 0;
      const along = p.fixedAt && SERVER_KEYS.has(p.key)
        ? problemsBetween(p.firstAt, p.fixedAt, tenantId).filter((x) => !SERVER_KEYS.has(x.key)).map((x) => KINDS[x.key].was)
        : [];
      const res = await fetch(`${hook}?wait=true`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'Thuso', allowed_mentions: { parse: [] }, embeds: [{ ...alertCard(p, waiting, { along, server: struggling && !SERVER_KEYS.has(p.key) }), timestamp: new Date(now).toISOString() }] }),
        signal: AbortSignal.timeout(10_000),
      }).catch(() => null);
      // Not posted: next minute.
      if (!res?.ok) break;
      markTold(p, tenantId, now);
      n++;
    }
  } finally {
    busy.delete(tenantId);
  }
  return n;
}
