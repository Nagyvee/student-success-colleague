/* ManyChat's API, the parts the WhatsApp follow-ups need.
 *
 * Every call answers { ok, data, error, status } and never throws.
 * ManyChat can find a contact by its system phone or email, by a text custom
 * field, or by full name, but not by WhatsApp number: contacts it made itself
 * from a WhatsApp chat have no system phone, so any text field that holds a
 * phone number ("SA Phone") is searched too, and then the lead's name, keeping
 * only a contact whose WhatsApp number is theirs. */

const BASE = 'https://api.manychat.com';

export interface McReply<T = unknown> { ok: boolean; status: number; data: T | null; error: string }

export interface McContact {
  id: string | number;
  first_name?: string | null;
  phone?: string | null;
  whatsapp_phone?: string | null;
  optin_whatsapp?: boolean | null;
  last_interaction?: string | null;
  last_input_text?: string | null;
  tags?: { name?: string }[];
}

interface McField { id: number; name: string; type?: string }

/** What ManyChat says when it is the account (an unpaid plan, a switched-off or pending channel, no funds, a template
 *  Meta paused), not the one lead. An error about the contact is theirs, whatever else it mentions. */
export function accountTrouble(error: string): boolean {
  if (/subscriber|contact|recipient|opt(ed)?[- ]?(in|out)|24.?hour/i.test(error)) return false;
  return /channel|disabled|turned off|subscription|billing|payment|past due|expired|\bpro\b|\bplan\b|upgrade|balance|wallet|credit|funds|suspend|restrict|pending|template|permission|access token|api key|\bapi\b.*(off|disabled|not)/i.test(error);
}

/** The last nine digits: the same number written +27…, 27… or 0…. */
export const samePhoneKey = (v: string | null | undefined) => String(v || '').replace(/\D/g, '').slice(-9);

/** ManyChat's reasons, in whatever shape they come: a list of {message}, or fields with lists of words. */
export function reasonsOf(v: unknown, depth = 0): string[] {
  if (depth > 4 || v === null || v === undefined) return [];
  if (typeof v === 'string') return v.trim() ? [v.trim()] : [];
  if (typeof v === 'number' || typeof v === 'boolean') return [String(v)];
  if (Array.isArray(v)) return v.flatMap((x) => reasonsOf(x, depth + 1));
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (typeof o.message === 'string') return reasonsOf(o.message, depth + 1);
    return Object.entries(o).flatMap(([k, x]) => reasonsOf(x, depth + 1).map((t) => (/^\d+$/.test(k) || k === 'messages' ? t : `${k}: ${t}`)));
  }
  return [];
}

export function manychat(apiKey: string, timeoutMs = 10_000) {
  async function call<T = unknown>(method: 'GET' | 'POST', path: string, o: { query?: Record<string, string>; body?: unknown } = {}): Promise<McReply<T>> {
    const url = new URL(path, BASE);
    for (const [k, v] of Object.entries(o.query || {})) url.searchParams.set(k, v);
    let res: Response;
    let j: { status?: string; data?: T; message?: string; details?: unknown } | null;
    try {
      res = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json', ...(o.body ? { 'Content-Type': 'application/json' } : {}) },
        ...(o.body ? { body: JSON.stringify(o.body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
        cache: 'no-store',
      });
      j = (await res.json().catch(() => null)) as typeof j;
    } catch (e) {
      // No answer: we cannot know whether ManyChat did it.
      return { ok: false, status: 0, data: null, error: `ManyChat did not answer: ${(e as Error).message}` };
    }
    // It answered: what it said is read here, outside the part that means "no answer", so a reply we did not expect is never taken for silence.
    if (res.ok && j?.status === 'success') return { ok: true, status: res.status, data: j.data ?? null, error: '' };
    const details = [...new Set(reasonsOf(j?.details))].slice(0, 5).join('; ');
    return { ok: false, status: res.status, data: j?.data ?? null, error: [typeof j?.message === 'string' && j.message ? j.message : `ManyChat answered HTTP ${res.status}`, details].filter(Boolean).join(': ').slice(0, 300) };
  }

  const one = (data: unknown): McContact[] => (Array.isArray(data) ? data : data ? [data] : []).filter((c): c is McContact => Boolean(c && (c as McContact).id));

  return {
    pageInfo: () => call<{ id?: number | string; name?: string }>('GET', '/fb/page/getInfo'),
    async flows(): Promise<McReply<{ ns: string; name: string }[]>> {
      const r = await call<{ flows?: { ns: string; name: string }[] } | { ns: string; name: string }[]>('GET', '/fb/page/getFlows');
      const list = Array.isArray(r.data) ? r.data : r.data?.flows || [];
      return { ...r, data: r.ok ? list : null };
    },
    fields: () => call<McField[]>('GET', '/fb/page/getCustomFields'),
    setField: (id: string | number, name: string, value: string) => call('POST', '/fb/subscriber/setCustomFieldByName', { body: { subscriber_id: Number(id), field_name: name, field_value: value } }),
    /** Tags a contact (the tag is made first when ManyChat does not have it). */
    async tag(id: string | number, name: string): Promise<McReply> {
      const add = () => call('POST', '/fb/subscriber/addTagByName', { body: { subscriber_id: Number(id), tag_name: name } });
      const r = await add();
      if (r.ok || !/tag/i.test(r.error)) return r;
      const made = await call('POST', '/fb/page/createTag', { body: { name } });
      return made.ok || /exist/i.test(made.error) ? add() : r;
    },
    /** A typed WhatsApp. Only to someone who wrote in the last 24 hours (WhatsApp refuses it otherwise). */
    sendText: (id: string | number, text: string) => call('POST', '/fb/sending/sendContent', {
      body: { subscriber_id: Number(id), data: { version: 'v2', content: { type: 'whatsapp', messages: [{ type: 'text', text }] } } },
    }),
    info: (id: string | number) => call<McContact>('GET', '/fb/subscriber/getInfo', { query: { subscriber_id: String(id) } }),
    sendFlow: (id: string | number, ns: string) => call('POST', '/fb/sending/sendFlow', { body: { subscriber_id: Number(id), flow_ns: ns } }),

    /** The contact with this WhatsApp number, or null when ManyChat has none. A contact found some other way
     *  (by email or name) with a different number is someone else's phone: never used.
     *  `id`: the contact Thuso already knows for this lead (ManyChat may refuse to keep the phone of one Thuso
     *  added, so a phone search would not find it again). `names`: ManyChat cannot look a WhatsApp number up, so a
     *  contact it made from a WhatsApp chat (no phone, no phone field) is looked for by name, and kept only when
     *  its WhatsApp number is this one. */
    async find(phone: string, email: string, phoneFieldIds: number[], o: { id?: string; names?: string[] } = {}): Promise<{ contact: McContact | null; error: string; status: number }> {
      const want = samePhoneKey(phone);
      const fits = (c: McContact, trusted: boolean) => {
        const has = [c.whatsapp_phone, c.phone].map(samePhoneKey).filter(Boolean);
        return has.length ? has.includes(want) : trusted;
      };
      const bad = (r: McReply) => r.status === 0 || r.status === 401 || r.status === 403 || r.status === 429 || r.status >= 500 || accountTrouble(r.error);
      if (o.id && /^\d+$/.test(o.id)) {
        const r = await call('GET', '/fb/subscriber/getInfo', { query: { subscriber_id: o.id } });
        if (bad(r)) return { contact: null, error: r.error, status: r.status };
        // Gone from ManyChat, or now someone else's number: looked for as if new.
        const known = one(r.data).find((c) => fits(c, true));
        if (known) return { contact: known, error: '', status: 200 };
      }
      const byPhone = await call('GET', '/fb/subscriber/findBySystemField', { query: { phone } });
      if (bad(byPhone)) return { contact: null, error: byPhone.error, status: byPhone.status };
      let hit = one(byPhone.data).find((c) => fits(c, true));
      for (const id of hit ? [] : phoneFieldIds.slice(0, 2)) {
        for (const value of [phone, phone.replace(/^\+/, ''), phone.replace(/^\+27/, '0')]) {
          const r = await call('GET', '/fb/subscriber/findByCustomField', { query: { field_id: String(id), field_value: value } });
          if (bad(r)) return { contact: null, error: r.error, status: r.status };
          hit = one(r.data).find((c) => fits(c, true));
          if (hit) break;
        }
        if (hit) break;
      }
      if (!hit && email) {
        const r = await call('GET', '/fb/subscriber/findBySystemField', { query: { email } });
        if (bad(r)) return { contact: null, error: r.error, status: r.status };
        hit = one(r.data).find((c) => fits(c, false));
      }
      const names = [...new Set((o.names || []).map((x) => x.replace(/\s+/g, ' ').trim()).filter((x) => x.length >= 2))].slice(0, 3);
      for (const name of hit ? [] : names) {
        const r = await call('GET', '/fb/subscriber/findByName', { query: { name } });
        if (bad(r)) return { contact: null, error: r.error, status: r.status };
        // The same name is not the same person: only their WhatsApp number says so.
        hit = one(r.data).find((c) => fits(c, false));
        if (hit) break;
      }
      return { contact: hit || null, error: '', status: 200 };
    },

    /** Adds a WhatsApp contact. Never marked as agreeing to SMS or ManyChat email: they did not. */
    create: (phone: string, firstName: string, lastName: string) => call<McContact>('POST', '/fb/subscriber/createSubscriber', {
      body: { first_name: firstName, last_name: lastName, whatsapp_phone: phone, phone, has_opt_in_sms: false, has_opt_in_email: false },
    }),
  };
}
