'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import Icon, { type IconName } from '@/components/Icon';
import type { Magnet, OutboundSettings } from '@/lib/outbound/types';
import type { Overview } from './api';
import type { Act } from './OutboundClient';

/* What Thuso looks for, what it may spend, what we give away, and the mailbox
 * it writes from. Both switches are off until someone turns them on. */

/** What a setup file may fill in: never a switch, a password or a webhook. */
const FROM_FILE = ['services', 'about', 'ideal', 'profile', 'searchIdeas', 'signals', 'rules', 'never', 'sectors', 'provinces', 'sizeMin', 'sizeMax', 'avoid', 'perDay', 'showPerDay', 'minScore', 'budgetUsd', 'hour', 'fromName', 'fromTitle', 'callsWith', 'bookingLink', 'address', 'magnets', 'callAfterDays', 'secondAfterDays', 'watchOn'] as const;

function Card({ icon, title, sub, children }: { icon: IconName; title: string; sub: string; children: ReactNode }) {
  return <section className="pg-card"><div className="pg-card-h"><div><h2><Icon name={icon} size={16} /> {title}</h2><p className="pg-sub">{sub}</p></div></div>{children}</section>;
}

function Switch({ on, set, title, children, disabled }: { on: boolean; set: (v: boolean) => void; title: string; children: ReactNode; disabled?: boolean }) {
  return <label className="switch ob-switch"><input type="checkbox" checked={on} disabled={disabled} onChange={(e) => set(e.target.checked)} /><i /><span><b>{title}</b><br />{children}</span></label>;
}

export default function SettingsTab({ data, act }: { data: Overview; act: Act }) {
  const [f, setF] = useState<OutboundSettings>(data.settings);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState('');
  // What was saved elsewhere (learnt from the ideal companies) shows here, unless something is being typed.
  useEffect(() => { if (!dirty) setF(data.settings); }, [data.settings, dirty]);
  const set = <K extends keyof OutboundSettings>(k: K, v: OutboundSettings[K]) => { setF((x) => ({ ...x, [k]: v })); setDirty(true); };
  const text = (k: keyof OutboundSettings) => ({ value: String(f[k] ?? ''), onChange: (e: { target: { value: string } }) => set(k, e.target.value as never) });
  // A box as tall as what is in it (up to about 16 lines), so long text is read without scrolling inside a small box.
  const area = (k: keyof OutboundSettings, min = 3) => {
    const v = String(f[k] ?? '');
    const lines = v.split(/\n/).reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 105)), 0);
    return { ...text(k), rows: Math.min(16, Math.max(min, lines + 1)) };
  };
  const num = (k: keyof OutboundSettings) => ({ type: 'number', value: String(f[k] ?? ''), onChange: (e: { target: { value: string } }) => set(k, (e.target.value === '' ? '' : Number(e.target.value)) as never) });
  const run = async (key: string, body: Record<string, unknown>) => { setBusy(key); const ok = await act(body); setBusy(''); return ok; };
  const save = async (extra: Partial<OutboundSettings> = {}) => { await run('save', { action: 'saveSettings', settings: { ...f, ...extra } }); setDirty(false); };
  const magnet = (i: number, p: Partial<Magnet>) => set('magnets', f.magnets.map((m, j) => (j === i ? { ...m, ...p } : m)));
  const daily = f.perDay * data.spend.each * 21;
  const kinds = ([['find', 'finding names'], ['read', 'reading about companies'], ['write', 'writing']] as const).map(([k, l]) => (data.spend.kinds[k] ? `${l} $${data.spend.kinds[k].usd.toFixed(2)} (${data.spend.kinds[k].calls}×)` : '')).filter(Boolean);
  const file = useRef<HTMLInputElement>(null);
  const [loaded, setLoaded] = useState('');
  async function loadFile(x: File) {
    let j: { settings?: Partial<OutboundSettings>; ideals?: string } | null = null;
    try { j = JSON.parse((await x.text()).replace(/^\uFEFF/, '')); } catch { /* said below */ }
    if (!j || typeof j !== 'object' || (!j.settings && !j.ideals)) { setLoaded('That is not a setup file.'); return; }
    if (j.settings) {
      const given = j.settings as Record<string, unknown>;
      // "Never contact" only grows from a file: what is there already stays.
      const avoid = (old: string) => [...new Set([...old.split(/\n+/), ...String(given.avoid || '').split(/\n+/)].map((x) => x.trim()).filter(Boolean))].join('\n');
      setF((old) => ({ ...old, ...Object.fromEntries(FROM_FILE.filter((k) => given[k] !== undefined).map((k) => [k, k === 'avoid' ? avoid(old.avoid) : given[k]])) }));
      setDirty(true);
    }
    if (typeof j.ideals === 'string' && j.ideals.trim()) await run('file', { action: 'importIdeals', text: j.ideals });
    setLoaded(j.settings ? 'Filled in below. Read it, change what is not right, then press Save.' : 'The ideal companies are in.');
  }

  if (!data.canManage) return <section className="pg-card"><p className="nu-hint">Only owners and admins can change these.</p></section>;
  return (
    <div className="nu-tab">
      <div className="ob-file">
        <input ref={file} type="file" accept=".json,application/json" hidden onChange={(e) => { const x = e.target.files?.[0]; e.target.value = ''; if (x) void loadFile(x); }} />
        <button type="button" className="btn ghost sm" disabled={Boolean(busy)} onClick={() => file.current?.click()}><Icon name="upload" size={14} /> {busy === 'file' ? 'Reading…' : 'Load a setup file'}</button>
        <span className="nu-hint">{loaded || 'Fills in these settings and the ideal companies from one file. Switches, passwords and webhooks are never in it.'}</span>
      </div>
      <Card icon="target" title="What we look for" sub="Thuso reads this before every search. Nothing is searched until what we sell, and what an ideal company looks like, are filled in.">
        <div className="nu-form">
          <label className="field is-full"><span>What we sell (one per line, the most important first)</span><textarea {...area('services')} placeholder={'Learnerships: we train your people or new juniors in software, data or cybersecurity\nTeam training for the people you have'} /></label>
          <label className="field is-full"><span>About us, in facts it may use</span><textarea {...area('about')} placeholder="Who we are, how we train, accreditation, clients we may name" /></label>
          <label className="field is-full"><span>Our ideal company, in your words</span><textarea {...area('ideal')} placeholder="Growing, employs juniors in numbers, struggles to find tech skills…" /></label>
          <label className="field is-full"><span>What our ideal companies have in common {f.profile ? '' : '(learnt on the Ideal companies tab)'}</span><textarea {...area('profile')} /></label>
          <label className="field is-full"><span>What may show they need us now (one per line)</span><textarea {...area('signals')} placeholder={'Announces an AI strategy\nAdvertises learnerships or junior technical roles'} /></label>
          <label className="field"><span>Sectors</span><input {...text('sectors')} placeholder="Logistics, Retail, Financial services" /></label>
          <label className="field"><span>Places</span><input {...text('provinces')} placeholder="Gauteng, KwaZulu-Natal" /></label>
          <label className="field"><span>Smallest (people)</span><input {...num('sizeMin')} min={1} /></label>
          <label className="field"><span>Largest (people)</span><input {...num('sizeMax')} min={2} /></label>
          <label className="field is-full"><span>Never contact (names or websites, one per line: clients, companies the team is talking to)</span><textarea {...area('avoid')} placeholder={'acme.co.za\nBeta Retail'} /></label>
        </div>
      </Card>

      <Card icon="scanSearch" title="Research" sub={`At ${f.perDay} a day this is about $${daily.toFixed(0)} a month, at $${data.spend.each.toFixed(3)} a company lately. It stops at the limit, whatever happens.${kinds.length ? ` This month: ${kinds.join(', ')}.` : ''}`}>
        <div className="nu-form">
          <label className="field"><span>Companies to look at a day</span><input {...num('perDay')} min={1} max={120} /></label>
          <label className="field"><span>Best ones to show</span><input {...num('showPerDay')} min={1} max={40} /></label>
          <label className="nu-check is-full"><input type="checkbox" checked={f.addressOnly} onChange={(e) => set('addressOnly', e.target.checked)} /> Only show companies whose website gives an email address (so nobody has to look for one)</label>
          <label className="field"><span>Lowest score to show (of 10)</span><input {...num('minScore')} min={1} max={10} /></label>
          <label className="field"><span>Limit a month (US dollars)</span><input {...num('budgetUsd')} min={1} /></label>
          <label className="field"><span>Starts at (weekdays)</span><select value={f.hour} onChange={(e) => set('hour', Number(e.target.value))}>{[5, 6, 7, 8, 9, 10].map((h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}</select></label>
          <label className="field is-full"><span>Who writes the emails</span><select value={f.writer} onChange={(e) => set('writer', e.target.value as 'haiku' | 'sonnet')}><option value="haiku">Haiku 5.5 (cheapest)</option><option value="sonnet">Sonnet 5.5 (better words, about $4 a month more)</option></select></label>
        </div>
        <Switch on={f.researchOn} set={(v) => set('researchOn', v)} title="Look for companies every weekday">Sends nothing to anyone. The best are listed here, and in the B2B channel if it is connected.</Switch>
      </Card>

      <Card icon="phoneCall" title="Calls and the team's companies" sub="What a person does after Thuso's one email, and a weekly look at the companies your team is already working.">
        <div className="nu-form">
          <label className="field"><span>Ask one other person at the company after this many working days without an answer (0: never)</span><input {...num('secondAfterDays')} min={0} max={20} /></label>
          <label className="field"><span>Then call after this many working days without an answer (0: never)</span><input {...num('callAfterDays')} min={0} max={20} /></label>
        </div>
        <Switch on={f.watchOn} set={(v) => set('watchOn', v)} title="Look at the team's companies once a week">Each company marked &quot;learn from it only&quot; (the Dream 100 and the team&apos;s lists) gets one web search a week for news, adverts or announcements that show a sign. What is new goes to whoever owns it, in the Ideal companies tab and the B2B channel. About ${data.watch.usd.toFixed(0)} a month for {data.watch.total} companies, inside the month&apos;s limit, after the day&apos;s research. Thuso never writes to them.</Switch>
      </Card>

      <Card icon="calendar" title="Closed for a break" sub="While companies are shut, nobody reads a first email. From the first day to the day before it opens again Thuso does no research, sends no first emails, asks no second person and posts no call list; anyone who writes still gets an answer, and the days do not count towards any wait. Public holidays are skipped on their own.">
        <div className="nu-form">
          <label className="field"><span>Closed from</span><input type="date" {...text('closedFrom')} /></label>
          <label className="field"><span>Open again on</span><input type="date" {...text('openOn')} /></label>
        </div>
      </Card>

      <Card icon="chat" title="How we speak" sub="The AI follows this in every email. An email with words from the second list is never sent until a person changes it.">
        <div className="nu-form">
          <label className="field is-full"><span>How we speak, and to whom about what</span><textarea {...area('rules', 7)} placeholder="To a head of learning: completion and reporting first…" /></label>
          <label className="field is-full"><span>Never say (one per line; &quot;92% only with reported&quot; means never 92% without the word reported)</span><textarea {...area('never', 5)} placeholder={'guarantee\n92% only with reported'} /></label>
        </div>
      </Card>

      <Card icon="file" title="What we give away" sub="The first email only offers one thing and asks if we may send it. The links go out after they say yes, so each one needs its link.">
        <div className="ob-magnets">
          {f.magnets.map((m, i) => (
            <div key={m.id} className="ob-magnet">
              <label className="field"><span>Name</span><input value={m.name} onChange={(e) => magnet(i, { name: e.target.value })} /></label>
              <label className="field"><span>What it gives them, one sentence</span><input value={m.about} onChange={(e) => magnet(i, { about: e.target.value })} /></label>
              <label className="field"><span>Link</span><input value={m.link} onChange={(e) => magnet(i, { link: e.target.value })} placeholder="https://" /></label>
              <label className="field"><span>When</span><select value={m.when} onChange={(e) => magnet(i, { when: e.target.value as 'open' | 'yes' })}><option value="open">Offered in the first email</option><option value="yes">After they say yes</option></select></label>
              <div className="ob-magnet-end">
                <label className="nu-check"><input type="checkbox" checked={m.on} onChange={(e) => magnet(i, { on: e.target.checked })} /> On</label>
                <button type="button" className="nu-x" aria-label={`Remove ${m.name}`} onClick={() => set('magnets', f.magnets.filter((_, j) => j !== i))}><Icon name="trash" size={15} /></button>
              </div>
              {m.on && !m.link && <p className="ob-con"><Icon name="warn" size={12} /> No link yet: it cannot be sent.</p>}
            </div>
          ))}
          <p className="nu-hint">A date that comes closer: write {'{time left to 1 April 2027}'} here or above, and Thuso says &quot;4 months left&quot;, counted on the day.</p>
          <button type="button" className="btn ghost sm" onClick={() => set('magnets', [...f.magnets, { id: `mg_${Date.now().toString(36)}`, name: '', about: '', link: '', when: 'yes', on: true }])}><Icon name="plus" size={14} /> Add another</button>
        </div>
      </Card>

      <Card icon="chat" title="The B2B Discord channel" sub="The morning's companies, and a card when one is ready for a call. Not the Admissions channel.">
        <div className="nu-form"><label className="field is-full"><span>Webhook address</span><input {...text('discordWebhook')} placeholder="https://discord.com/api/webhooks/…" autoComplete="off" /></label></div>
        <h3 className="ob-sub-h">Tick them in Discord</h3>
        <p className="nu-hint">With a bot, Thuso writes the first email for each good company and asks in this channel each weekday: two lines a company, a link to the research and the email (it opens without signing in), and a list to tick. A tick is the same as OK here.</p>
        <div className="nu-form">
          <label className="field is-full"><span>Bot token</span><input type="password" {...text('discordBot')} placeholder="From the Discord Developer Portal: your app → Bot → Reset Token" autoComplete="new-password" /></label>
          <label className="field"><span>Ask at</span><select value={f.askHour} onChange={(e) => set('askHour', Number(e.target.value))}>{Array.from({ length: 11 }, (_, i) => i + 6).map((h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}</select></label>
          <label className="field"><span>Who may tick (their Discord username)</span><input {...text('askWho')} placeholder="Anyone in the channel" autoComplete="off" /></label>
        </div>
        {data.ask.ready
          ? <p className="ob-ok"><Icon name="check" size={13} /> Connected. Each weekday at {String(data.ask.hour).padStart(2, '0')}:00 Thuso asks here about the first emails waiting ({data.ask.waiting} now).{data.settings.bot?.notFound?.length ? ` Not found: ${data.settings.bot.notFound.join(', ')}.` : ''}</p>
          : data.ask.problem && <p className="ob-con"><Icon name="warn" size={12} /> {data.ask.problem}{data.ask.invite && !data.settings.bot?.inServer && <> <a href={data.ask.invite} target="_blank" rel="noreferrer">The invite link</a></>}</p>}
        <details className="ob-how">
          <summary>How to make the bot (five minutes, once)</summary>
          <ol>
            <li>Open <a href="https://discord.com/developers/applications" target="_blank" rel="noreferrer">the Discord Developer Portal</a>, press New Application, name it Thuso and create it. Its picture (App Icon) is the one people see beside its messages.</li>
            <li>Open Bot on the left, press Reset Token, and copy the token. Paste it above and press Save.</li>
            <li>Thuso then shows an invite link here: open it, choose your server and press Authorise. Press Save again.</li>
            <li>That is all: Thuso finds the channel from the webhook above and tells Discord where to send the ticks ({data.ask.endpoint}).</li>
          </ol>
        </details>
        <div className="pg-actions"><button type="button" className="btn ghost sm" disabled={Boolean(busy) || dirty} onClick={() => void run('discord', { action: 'testDiscord' })}>{busy === 'discord' ? 'Posting…' : 'Send a test'}</button>{dirty && <span className="nu-hint">Save first.</span>}</div>
      </Card>

      <Card icon="calendar" title="Calls booked" sub="When a company we wrote to books a call, Thuso cheers in the B2B channel and gives the people on the call a page with everything for it. An hour after the call it asks them how it went. Other bookings are never kept.">
        <div className="nu-form">
          <label className="field is-full"><span>Calendly: a personal access token (the account whose link is the Booking link)</span><input type="password" {...text('calendlyToken')} placeholder="Calendly → Integrations & apps → API and webhooks → Generate new token" autoComplete="new-password" /></label>
          <label className="field"><span>Who is cheered (their Discord username)</span><input {...text('cheerWho')} placeholder="Who gets the Great job" autoComplete="off" /></label>
          <label className="field"><span>Who is on the calls (Discord usernames)</span><input {...text('briefWho')} placeholder="Comma-separated" autoComplete="off" /></label>
        </div>
        {(data.booked.calendly || data.booked.calendars > 0) && (data.booked.problem
          ? <p className="ob-con"><Icon name="warn" size={12} /> {data.booked.problem}.</p>
          : data.booked.checkedAt > 0 && <p className="ob-ok"><Icon name="check" size={13} /> Read at {new Date(data.booked.checkedAt).toLocaleTimeString('en-ZA', { hour: '2-digit', minute: '2-digit' })}: {data.booked.events} calls. {data.booked.scope ? `${data.booked.scope}. ` : ''}Thuso looks every ten minutes and keeps only the calls with companies we wrote to.</p>)}
        {!f.discordBot && (f.cheerWho || f.briefWho) && <p className="nu-hint">Without the bot above, they are named but not tagged, and how a call went is said on this page.</p>}
        <details className="ob-how">
          <summary>How to connect Calendly (two minutes, once)</summary>
          <ol>
            <li>Best: give B2B calls their own event type in Calendly (for example &quot;B2B call, 25 minutes&quot;) and put its link in Booking link (The outreach mailbox, below). Thuso then reads only that event type&apos;s calls; your other bookings are never opened.</li>
            <li>In Calendly: Integrations &amp; apps → API and webhooks → Personal access tokens → Generate new token. Name it Thuso. Under Token scopes tick only three: in Scheduling, event_types:read and scheduled_events:read; in User management, users:read. Nothing else. Copy the token, paste it above and press Save.</li>
            <li>The booking link in Thuso&apos;s emails says which company it went to, so a call booked from it is theirs whoever books it. Calls booked another way count when the person is from a company we wrote to.</li>
          </ol>
        </details>
        <details className="ob-how">
          <summary>Not Calendly: read a calendar instead</summary>
          <div className="nu-form"><label className="field is-full"><span>The calendar the bookings go into: its secret address in iCal format (one per line)</span><textarea {...area('calendars', 2)} placeholder="https://calendar.google.com/calendar/ical/…/private-…/basic.ics" autoComplete="off" spellCheck={false} /></label></div>
          <ol>
            <li>Google Calendar: on a computer, Settings → the calendar under &quot;Settings for my calendars&quot; → Integrate calendar → &quot;Secret address in iCal format&quot;.</li>
            <li>Outlook or Microsoft 365: Settings → Calendar → Shared calendars → Publish a calendar, &quot;Can view all details&quot;, then copy the ICS link.</li>
            <li>Keep it private: anyone with it can see that calendar. Thuso keeps only the calls with companies we wrote to.</li>
          </ol>
        </details>
      </Card>

      <Card icon="mail" title="The outreach mailbox" sub="The domain you use already is fine: give B2B its own address on it (like partnerships@), so its replies and limits stay apart from Admissions, and start with 5 a day. Only a brand-new domain needs three to four weeks of warming up.">
        <div className="nu-form">
          <label className="field"><span>Outgoing server</span><input {...text('smtpHost')} placeholder="smtp.gmail.com" /></label>
          <label className="field"><span>Port</span><input {...num('smtpPort')} /></label>
          <label className="field"><span>Address</span><input {...text('smtpUser')} placeholder="name@yourdomain.co.za" autoComplete="off" /></label>
          <label className="field"><span>Password (an app password for Gmail)</span><input type="password" {...text('smtpPass')} autoComplete="new-password" /></label>
          <label className="field"><span>Incoming server (empty: worked out)</span><input {...text('imapHost')} placeholder="imap.gmail.com" /></label>
          <label className="field"><span>Emails are from</span><input {...text('fromName')} placeholder="A real person's name" /></label>
          <label className="field"><span>Their title</span><input {...text('fromTitle')} placeholder="Partnerships" /></label>
          <label className="field"><span>Who takes the calls</span><input {...text('callsWith')} /></label>
          <label className="field"><span>Booking link</span><input {...text('bookingLink')} placeholder="https://" /></label>
          <label className="field"><span>Our address (in every email)</span><input {...text('address')} /></label>
        </div>
        <div className="pg-actions"><button type="button" className="btn ghost sm" disabled={Boolean(busy) || dirty} onClick={() => void run('mailbox', { action: 'testMailbox' })}>{busy === 'mailbox' ? 'Signing in…' : 'Check the mailbox'}</button>{dirty && <span className="nu-hint">Save first.</span>}</div>
      </Card>

      <Card icon="send" title="Sending" sub="One email to each company, asking if we may send something useful. No answer: no more emails. No: never again. Have the wording checked by whoever handles POPIA for you before you switch it on.">
        <div className="nu-form"><label className="field"><span>First emails a day (start with 5)</span><input {...num('sendPerDay')} min={1} max={40} /></label></div>
        <Switch on={f.checkFirst} set={(v) => set('checkFirst', v)} title="A person checks every first email">Off: they go by themselves once a company is approved.</Switch>
        <Switch on={f.checkReplies} set={(v) => set('checkReplies', v)} title="A person checks every answer">Off: Thuso answers by itself, in office hours.</Switch>
        <Switch on={f.sendingOn} set={(v) => set('sendingOn', v)} title="Send emails to companies">{data.missingForSending.length ? `Still missing: ${data.missingForSending.join(', ')}.` : 'Weekdays 08:30 to 16:30, spread out over the day. Also needs Live Outreach.'}</Switch>
      </Card>

      <div className={`ob-save${dirty ? ' on' : ''}`}>
        <span>{dirty ? 'Not saved yet.' : 'Saved.'}</span>
        <button type="button" className="btn primary sm" disabled={!dirty || Boolean(busy)} onClick={() => { if (f.sendingOn && !data.settings.sendingOn && !window.confirm('Saving this lets Thuso email real companies (the ones you approved). Carry on?')) return; void save(); }}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
      </div>
    </div>
  );
}
