import { NextResponse } from 'next/server';
import { listTenantIds } from '@/lib/auth/accounts';
import { withTenant } from '@/lib/auth/tenantContext';
import { bootReady } from '@/lib/engine/automation';
import { onInteraction, signedByDiscord, type Interaction } from '@/lib/outbound/ask-discord';
import { onCallResult } from '@/lib/outbound/booked';
import { settings } from '@/lib/outbound/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/* Where Discord sends the ticks from the B2B channel (the app's Interactions
 * Endpoint URL). Only a request signed with the workspace's own Discord app
 * key, from the last five minutes, does anything. */

const no = () => new Response('invalid request signature', { status: 401 });

export async function POST(req: Request) {
  const body = await req.text();
  if (body.length > 100_000) return no();
  const signature = req.headers.get('x-signature-ed25519') || '';
  const timestamp = req.headers.get('x-signature-timestamp') || '';
  let i: Interaction;
  try { i = JSON.parse(body) as Interaction; } catch { return no(); }
  if (!i || typeof i.application_id !== 'string') return no();
  // The workspace whose Discord app this is.
  const tenantId = listTenantIds().find((t) => withTenant(t, () => settings(t).bot?.appId === i.application_id));
  if (!tenantId) return no();
  await bootReady(tenantId);
  return withTenant(tenantId, () => {
    const key = settings(tenantId).bot?.publicKey || '';
    if (!signedByDiscord(key, signature, timestamp, body) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return no();
    // How a call went, or the day's first emails.
    return NextResponse.json(String(i.data?.custom_id || '').startsWith('b2b:call:') && i.type === 3 ? onCallResult(i, tenantId) : onInteraction(i, tenantId));
  });
}
