import type { CalEvent } from './calendar';

/* Calls booked through Calendly, read from Calendly itself (a personal access
 * token; reading works on every Calendly plan).
 *
 * Only what is ours is read: when the booking link in our emails is one event
 * type (a "B2B call"), only that type's calls are opened, and our link carries
 * the company it was sent to (utm_content), which Calendly keeps with the
 * booking. Other bookings are never opened, and nothing about them is kept. */

const API = 'https://api.calendly.com';
const DAY = 86_400_000;

/** Replaced by the tests. */
export const calendlyWeb = {
  get: async (url: string, token: string): Promise<{ ok: boolean; status: number; json: Record<string, unknown> | null }> => {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (!r) return { ok: false, status: 0, json: null };
    return { ok: r.ok, status: r.status, json: (await r.json().catch(() => null)) as Record<string, unknown> | null };
  },
};

/** Our booking link as Calendly writes it: no query, no slash at the end, small letters. */
const same = (url: unknown) => String(url || '').split(/[?#]/)[0].replace(/\/+$/, '').toLowerCase();
export const isCalendly = (url: string) => { try { return /(^|\.)calendly\.com$/i.test(new URL(url).hostname); } catch { return false; } };

/** The booking link in an email to this company: Calendly keeps who it was sent to with the booking. */
export function trackedLink(link: string, companyId: string): string {
  if (!isCalendly(link)) return link;
  const u = new URL(link);
  u.searchParams.set('utm_source', 'thuso');
  u.searchParams.set('utm_medium', 'email');
  u.searchParams.set('utm_campaign', 'b2b');
  u.searchParams.set('utm_content', companyId);
  return u.toString();
}

/** The only scopes Thuso needs: all three only read. */
export const SCOPES = 'users:read, event_types:read and scheduled_events:read';
const noScope = (what: string) => `The Calendly token may not ${what}: make a new one with only ${SCOPES} ticked (Calendly → Integrations & apps → API and webhooks)`;

type Row = Record<string, unknown>;
const rows =(j: Row | null): Row[] => (Array.isArray(j?.collection) ? (j!.collection as Row[]) : []);
const str = (v: unknown, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** The calls of the coming three months (and yesterday's), with who booked each and the company our link named. */
export async function readCalendly(token: string, bookingLink: string, now = Date.now()): Promise<{ events: CalEvent[]; problem: string; scope: string }> {
  const get = (url: string) => calendlyWeb.get(url, token);
  const me = await get(`${API}/users/me`);
  const user = str((me.json?.resource as Row | undefined)?.uri, 200);
  if (me.status === 401) return { events: [], problem: `Calendly does not accept that token: make a new one with ${SCOPES} ticked (Calendly → Integrations & apps → API and webhooks)`, scope: '' };
  if (me.status === 403) return { events: [], problem: noScope('read who you are (users:read)'), scope: '' };
  if (!me.ok || !user) return { events: [], problem: `Calendly could not be reached (it said ${me.status || 'nothing'})`, scope: '' };

  // The booking link's own event type: only its calls are opened.
  const t = await get(`${API}/event_types?user=${encodeURIComponent(user)}&count=100`);
  // Without it every call would be looked at: stop instead.
  if (t.status === 401 || t.status === 403) return { events: [], problem: noScope('see your event types (event_types:read), so it cannot keep to the B2B ones'), scope: '' };
  const types = rows(t.json);
  const type = types.find((t) => same(t.scheduling_url) === same(bookingLink));
  const scope = type ? `Only the "${str(type.name, 80)}" calls (the booking link's event type) are read` : 'The booking link is not one event type, so every Calendly call is looked at, and only those with companies we wrote to are kept';

  const events: CalEvent[] = [];
  let url = `${API}/scheduled_events?user=${encodeURIComponent(user)}&min_start_time=${new Date(now - DAY).toISOString()}&max_start_time=${new Date(now + 92 * DAY).toISOString()}&count=100&sort=start_time:asc`;
  for (let page = 0; url && page < 5; page++) {
    const r = await get(url);
    if (r.status === 401 || r.status === 403) return { events: [], problem: noScope('read your calls (scheduled_events:read)'), scope };
    if (!r.ok) return { events, problem: `Calendly's calls could not be read (it said ${r.status || 'nothing'})`, scope };
    for (const ev of rows(r.json)) {
      if (type && ev.event_type !== type.uri) continue;
      const uri = str(ev.uri, 300);
      const start = Date.parse(str(ev.start_time, 40));
      if (!uri.startsWith(`${API}/`) || !Number.isFinite(start)) continue;
      const invitees = rows((await get(`${uri}/invitees?count=20`)).json);
      const ours = (ev.event_memberships as Row[] | undefined)?.[0];
      // Our link said which company.
      const named = invitees.map((i) => i.tracking as Row | undefined).find((t) => t?.utm_source === 'thuso' && /^co_[a-z0-9]+$/i.test(str(t?.utm_content, 60)));
      events.push({
        uid: uri, start, summary: str(ev.name, 200), cancelled: ev.status === 'canceled',
        people: invitees.map((i) => ({ name: str(i.name, 80), email: str(i.email, 160).toLowerCase() })).filter((p) => p.email.includes('@')),
        organizer: str(ours?.user_email, 160).toLowerCase(),
        // What they typed when they booked may name their company's address.
        text: invitees.flatMap((i) => (Array.isArray(i.questions_and_answers) ? (i.questions_and_answers as Row[]).map((q) => str(q.answer, 300)) : [])).join('\n').slice(0, 2000),
        ...(named ? { companyId: str(named.utm_content, 60) } : {}),
        from: 'Calendly',
      });
    }
    // The token only ever goes to Calendly.
    const next = str((r.json?.pagination as Row | undefined)?.next_page, 1000);
    url = next.startsWith(`${API}/`) ? next : '';
  }
  return { events, problem: '', scope };
}
