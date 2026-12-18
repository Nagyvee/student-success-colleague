import { tenantDoc } from '@/lib/engine/tenantDoc';
import { currentTenantId } from '@/lib/auth/tenantContext';
import { getAcademyContext } from '@/lib/auth/accounts';
import { log as storeLog } from '@/lib/engine/store';
import { approveMessage, getMessage, saveMessage } from './library';
import type { NurtureMessage } from './types';

/* The academy's current offers, from its own pages, put in Thuso's message
 * library as drafts. A person reads one and approves it (Lead Nurturing →
 * Messages). Nobody is sent to the website: the button is Thuso's own
 * "yes" (like every offer), so a lead who taps it, or replies yes, is
 * qualified, the team hears in Discord, and the dialer gives them to someone,
 * as always. From the approval on:
 *   - the reply agents know it ("Current offers", library.ts liveOffersText),
 *     and say it as written, with when it ends;
 *   - the journey's offer step emails it to leads who reach that step;
 *   - a campaign can send it to everyone being nurtured.
 * It stops by itself when it ends (expiresAt). Each offer is added once per
 * workspace, and only to Melsoft's: a draft someone deleted stays deleted. */

const log: typeof storeLog = (actor, level, text, extra = {}) => storeLog(actor, level, text, { dept: 'admissions', ...extra });

type Seed = Pick<NurtureMessage, 'name' | 'subject' | 'body' | 'waBody' | 'stage' | 'audience' | 'programme' | 'channel' | 'cta' | 'expiresAt' | 'infoUrl'> & {
  key: string;
  academy: RegExp;
  /** An earlier version of this offer that Thuso added: brought up to date (the button, the link), the rest as it is. */
  older?: { is: (m: NurtureMessage) => boolean; fix: (m: NurtureMessage, seed: Seed) => Partial<NurtureMessage> };
};

/** 25 January 2027, 23:59 in South Africa: applications close (melsoftacademy.com/scholarship). */
export const SCHOLARSHIP_ENDS = Date.parse('2027-01-25T23:59:00+02:00');

/** The 60% scholarship, from https://www.melsoftacademy.com/scholarship (read 18 December 2026). */
export const SCHOLARSHIP: Seed = {
  key: 'scholarship-2027-01',
  academy: /melsoft/i,
  name: '60% scholarship, closes 25 January 2027',
  subject: '{{first_name}}, 60% off an accredited tech qualification',
  body: [
    'Hi {{first_name}},',
    'If you have been thinking about studying tech with us, our 60% scholarship is open. It takes R 45 000 off an accredited qualification: you pay R 29 999 instead of R 74 999, in one upfront payment once your scholarship is confirmed. Nothing is paid when you apply.',
    'It covers Software Developer, AI Software Developer, Data Science Practitioner and Cybersecurity Analyst (NQF Level 5), and Cybersecurity Practitioner (NQF Level 6, for those who already have the Cybersecurity Analyst qualification or equivalent). Each runs 12 to 18 months, 100% online, with live classes and a guaranteed internship when you complete (T&Cs apply).',
    'You need a completed matric and a short motivation, which our admissions team reads. Applications close on 25 January 2027, the day classes start.',
  ].join('\n\n'),
  waBody: 'Hi {{first_name}}, our 60% scholarship is open: an accredited tech qualification for R 29 999 instead of R 74 999, paid once upfront after your scholarship is confirmed. You need a completed matric. 12 to 18 months, 100% online. Applications close on 25 January 2027.',
  stage: 'offer',
  audience: 'everyone',
  programme: '',
  channel: 'email',
  // Thuso's own yes: qualified, Discord, the dialer. Under it the email says "Or simply reply yes".
  cta: { target: 'enrol', label: 'Yes, I want the scholarship' },
  expiresAt: SCHOLARSHIP_ENDS,
  // For the agents, only when someone asks for a page about it.
  infoUrl: 'https://www.melsoftacademy.com/scholarship',
  // The first version (live for a few minutes on 18 December) sent people to the website to apply.
  older: {
    is: (m) => m.cta.target === 'url' && /melsoftacademy\.com\/apply\?scholarship=1/.test(m.cta.url || ''),
    fix: (m, seed) => ({
      cta: seed.cta, infoUrl: seed.infoUrl,
      ...(m.name === '60% scholarship (apply by 25 January 2027)' ? { name: seed.name } : {}),
      ...(m.waBody ? { waBody: m.waBody.replace(/\s*Shall I send you the link to apply\?\s*$/, '') } : {}),
    }),
  },
};

export const OFFER_SEEDS: Seed[] = [SCHOLARSHIP];

const seedDoc = tenantDoc<{ added: Record<string, { id: string; at: number }> }>('offer-seeds', () => ({ added: {} }));

/** Adds the offers this workspace does not have yet, as drafts. Returns the messages added. Called by the pump. */
export function seedOffers(tenantId = currentTenantId(), now = Date.now(), seeds = OFFER_SEEDS): NurtureMessage[] {
  const state = seedDoc.get(tenantId);
  const academy = getAcademyContext(tenantId).academyName;
  const added: NurtureMessage[] = [];
  for (const s of seeds) {
    const had = state.added[s.key] ? getMessage(state.added[s.key].id) : null;
    if (had && s.older?.is(had)) upgrade(had, s);
    if (state.added[s.key] || !s.academy.test(academy) || (s.expiresAt && s.expiresAt <= now)) continue;
    const { key: _key, academy: _academy, ...fields } = s;
    const m = saveMessage(fields, 'starter');
    state.added[s.key] = { id: m.id, at: now };
    seedDoc.set(state, tenantId);
    added.push(m);
    log('system', 'info', `A new offer is waiting to be approved in Lead Nurturing → Messages: "${m.name}". Once approved, the agents use it, and it stops by itself when it ends.${m.check.pass ? '' : ` First: ${m.check.notes[0]}`}`);
  }
  return added;
}

/** An earlier version brought up to date. Approved stays approved: the change is the team's own request. */
function upgrade(m: NurtureMessage, s: Seed): void {
  const fix = s.older!.fix(m, s);
  const next = saveMessage({ ...m, ...fix, id: m.id, name: fix.name || m.name, subject: m.subject, body: m.body });
  if (m.status === 'approved') approveMessage(next.id, m.approvedBy || 'Thuso');
  log('system', 'info', `"${next.name}": its button is now Thuso's own yes (${next.cta.label}), so leads are qualified and handed to the team as before, not sent to the website.${m.status === 'approved' ? ' Still approved.' : ' It waits for approval.'}`);
}

/** The library message made for a seed, if it is still there. */
export const seededMessage = (key: string, tenantId = currentTenantId()) => {
  const id = seedDoc.get(tenantId).added[key]?.id;
  return id ? getMessage(id) : null;
};
