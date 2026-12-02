'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Icon, { type IconName } from '@/components/Icon';
import type { JourneyEvent } from '@/lib/nurture/journey';
import { LEAD_STAGE_LABEL, type LeadStage } from '@/lib/nurture/stage';
import { ago, type LeadRow } from './api';
import { Chip, Empty } from './ui';

/* Conversations: everything between each lead and Thuso, in order.
 *
 * On the left, everyone Thuso has been in touch with, the latest first, with
 * what happened last. On the right, one lead's whole journey: every email and
 * WhatsApp that went out (who wrote it, whether it went, whether they opened
 * it or clicked), everything they wrote back, and what happened around them
 * (the quiz, a voucher, qualified, given to an advisor, closed). */

export type Row = {
  key: string; name: string; email: string; phone: string; stage: LeadStage; score: number; programme: string;
  last: { ts: number; dir: JourneyEvent['dir']; ch: JourneyEvent['ch']; title: string; text: string; by: string };
  emails: number; whatsapps: number; replies: number; waiting: number; failed: number; unanswered: boolean; advisor: string; closed: boolean;
};
export type Detail = { lead: LeadRow; events: JourneyEvent[]; about: { cameFrom: string; advisor: string; dialerStage: string; withAdvisor: boolean; closed: boolean; voucher: string } };

const FILTERS: { id: string; label: string }[] = [
  { id: '', label: 'Everyone' }, { id: 'replied', label: 'They replied' }, { id: 'whatsapp', label: 'WhatsApp' },
  { id: 'waiting', label: 'Waiting for approval' }, { id: 'advisor', label: 'With an advisor' }, { id: 'failed', label: 'Could not send' },
];

const CHANNEL: Record<JourneyEvent['ch'], { label: string; icon: IconName }> = {
  email: { label: 'Email', icon: 'mail' }, whatsapp: { label: 'WhatsApp', icon: 'chat' }, web: { label: 'On our pages', icon: 'eye' },
  dialer: { label: 'Dialer', icon: 'phoneCall' }, thuso: { label: 'Thuso', icon: 'circle' },
};

const STATUS: Record<NonNullable<JourneyEvent['status']>, { label: string; tone: 'good' | 'warn' | 'bad'; icon: IconName }> = {
  sent: { label: 'Sent', tone: 'good', icon: 'ok' },
  kept: { label: 'Kept in the Inbox (sending paused)', tone: 'warn', icon: 'pause' },
  failed: { label: 'Could not send', tone: 'bad', icon: 'warn' },
  waiting: { label: 'Waiting for a person to approve', tone: 'warn', icon: 'clock' },
};

const heat = (s: LeadStage) => (s === 'hot' ? 'hot' : s === 'warm' ? 'warm' : s === 'qualified' || s === 'applied' ? 'good' : s === 'opted_out' ? 'muted' : 'cold');
const initials = (n: string) => n.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]?.toUpperCase() || '').join('') || '?';
const time = (ts: number) => new Date(ts).toLocaleTimeString('en-ZA', { hour: '2-digit', minute: '2-digit' });
const dayLabel = (ts: number) => {
  const d = new Date(ts);
  const today = new Date();
  const y = new Date(); y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString('en-ZA', { weekday: 'long', day: 'numeric', month: 'long', ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}) });
};

export default function ConversationsTab({ initialKey = '' }: { initialKey?: string }) {
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState('');
  const [rows, setRows] = useState<Row[] | null>(null);
  const [total, setTotal] = useState(0);
  const [open, setOpen] = useState(initialKey);

  const load = useCallback(async () => {
    const r = await fetch(`/api/nurture?journeys=1&filter=${encodeURIComponent(filter)}&q=${encodeURIComponent(q)}`, { cache: 'no-store' });
    const j = await r.json().catch(() => ({}));
    setRows(Array.isArray(j.rows) ? j.rows : []);
    setTotal(Number(j.total) || 0);
  }, [filter, q]);
  useEffect(() => { const t = setTimeout(() => void load(), q ? 250 : 0); return () => clearTimeout(t); }, [load, q]);
  useEffect(() => { if (initialKey) setOpen(initialKey); }, [initialKey]);
  // New replies and sends show up by themselves.
  useEffect(() => { const t = setInterval(() => void load(), 30_000); return () => clearInterval(t); }, [load]);

  return (
    <div className="nu-tab">
      <section className={`pg-card nu-cv${open ? ' has-open' : ''}`}>
        <aside className="nu-cv-side">
          <div className="nu-cv-side-h">
            <h2><Icon name="chat" size={16} /> Conversations</h2>
            <p className="pg-sub">Every email and WhatsApp between a lead and Thuso, and what they did with it. The latest first.</p>
            <div className="nu-cv-search"><Icon name="search" size={14} /><input className="in" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search a name, email or number…" aria-label="Search conversations" /></div>
            <div className="nu-cv-filters" role="tablist" aria-label="Show">
              {FILTERS.map((x) => <button key={x.id} type="button" role="tab" aria-selected={filter === x.id} className={filter === x.id ? 'on' : ''} onClick={() => setFilter(x.id)}>{x.label}</button>)}
            </div>
          </div>
          <div className="nu-cv-list">
            {!rows ? <div className="nu-loading"><Icon name="spinner" size={15} className="spin" /> Loading…</div> : rows.length ? <ConversationRows rows={rows} open={open} onOpen={setOpen} />
              : <Empty icon="chat" title={q || filter ? 'Nobody matches' : 'No conversations yet'}>{q || filter ? 'Try another filter.' : 'Leads show up here once Thuso has written to them.'}</Empty>}
            {rows && total > rows.length && <p className="nu-hint nu-cv-more">Showing the latest {rows.length} of {total}. Search to find someone else.</p>}
          </div>
        </aside>
        <div className="nu-cv-main">
          {open ? <Journey key={open} leadKey={open} onBack={() => setOpen('')} /> : (
            <div className="nu-cv-pick"><Empty icon="chat" title="Choose a conversation">Everything that went to them and came back, in order: the channel, who wrote it, whether it went, and what they did with it.</Empty></div>
          )}
        </div>
      </section>
    </div>
  );
}

/** The people in the list: the latest moment with each, and what to look at. */
export function ConversationRows({ rows, open, onOpen }: { rows: Row[]; open: string; onOpen: (key: string) => void }) {
  return (
    <>
      {rows.map((r) => (
        <button key={r.key} type="button" className={`nu-cv-row${open === r.key ? ' on' : ''}`} onClick={() => onOpen(r.key)}>
          <span className={`nu-cv-av t-${heat(r.stage)}`} aria-hidden="true">{initials(r.name)}</span>
          <span className="nu-cv-row-b">
            <span className="nu-cv-row-top"><b>{r.name}</b><time>{ago(r.last.ts)}</time></span>
            <span className="nu-cv-row-last">
              <Icon name={CHANNEL[r.last.ch].icon} size={12} />
              {r.last.dir === 'in' ? <em>They:</em> : r.last.dir === 'out' ? <em>{r.last.by || 'Thuso'}:</em> : null}
              <span>{r.last.dir === 'in' || r.last.dir === 'out' ? r.last.text || r.last.title : r.last.title}</span>
            </span>
            <span className="nu-cv-row-tags">
              <Chip tone={heat(r.stage)}>{LEAD_STAGE_LABEL[r.stage]} · {r.score}</Chip>
              {r.unanswered && <Chip tone="brand">Wrote last</Chip>}
              {r.waiting > 0 && <Chip tone="warn">Approval</Chip>}
              {r.failed > 0 && <Chip tone="bad">{r.failed} not sent</Chip>}
              {r.closed ? <Chip tone="muted">Closed</Chip> : r.advisor ? <Chip tone="good">{r.advisor.split(' ')[0]}</Chip> : null}
            </span>
          </span>
        </button>
      ))}
    </>
  );
}

function Journey({ leadKey, onBack }: { leadKey: string; onBack: () => void }) {
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState('');
  const end = useRef<HTMLDivElement>(null);
  const load = useCallback(async () => {
    const r = await fetch(`/api/nurture?journey=${encodeURIComponent(leadKey)}`, { cache: 'no-store' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { setError(j.error || 'This lead could not be read.'); return; }
    setD(j);
  }, [leadKey]);
  useEffect(() => { void load(); const t = setInterval(() => void load(), 30_000); return () => clearInterval(t); }, [load]);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [d?.events.length]);

  if (error) return <div className="nu-cv-pick"><Empty icon="warn" title="Could not open this conversation">{error}</Empty></div>;
  if (!d) return <div className="nu-loading"><Icon name="spinner" size={15} className="spin" /> Loading the conversation…</div>;
  return <JourneyView d={d} onBack={onBack} onRefresh={() => void load()} endRef={end} />;
}

/** One lead's journey, drawn: who they are, the counts, then every moment in order. */
export function JourneyView({ d, onBack, onRefresh, endRef }: { d: Detail; onBack: () => void; onRefresh: () => void; endRef?: React.RefObject<HTMLDivElement | null> }) {
  // What they did with a message (opened it, clicked) sits on that message; the rest are lines of their own.
  const { items, onMessage } = useMemo(() => {
    const events = d.events;
    const refs = new Set(events.filter((e) => e.dir === 'out' && e.ref).map((e) => e.ref));
    const on = new Map<string, JourneyEvent[]>();
    const list: JourneyEvent[] = [];
    for (const e of events) {
      if (e.dir === 'did' && e.ref && refs.has(e.ref)) { on.set(e.ref, [...(on.get(e.ref) || []), e]); continue; }
      list.push(e);
    }
    return { items: list, onMessage: on };
  }, [d]);

  const l = d.lead;
  const talk = d.events.filter((e) => e.dir === 'out' && e.status !== 'waiting');
  const counts = {
    emails: talk.filter((e) => e.ch === 'email').length,
    whatsapps: talk.filter((e) => e.ch === 'whatsapp').length,
    replies: d.events.filter((e) => e.dir === 'in').length,
    opened: d.events.filter((e) => e.dir === 'did' && /^Opened/.test(e.title)).length,
    clicked: d.events.filter((e) => e.dir === 'did' && /^Clicked/.test(e.title)).length,
  };
  let lastDay = '';

  return (
    <div className="nu-cv-journey">
      <header className="nu-cv-head">
        <button type="button" className="btn btn-sm btn-ghost nu-cv-back" onClick={onBack}><Icon name="arrowLeft" size={14} /> All conversations</button>
        <div className="nu-cv-who">
          <span className={`nu-cv-av is-big t-${heat(leadStageOf(l))}`} aria-hidden="true">{initials(l.name)}</span>
          <div>
            <h3>{l.name}</h3>
            <p>{[l.email, l.phone].filter(Boolean).join(' · ')}</p>
          </div>
          <button type="button" className="btn btn-sm btn-outline" onClick={onRefresh} title="Refresh" aria-label="Refresh"><Icon name="refresh" size={13} /></button>
        </div>
        <div className="nu-cv-facts">
          <Chip tone={heat(leadStageOf(l))}>{LEAD_STAGE_LABEL[leadStageOf(l)]} · {l.score} points</Chip>
          {l.programme && <Chip>{l.programme}</Chip>}
          {d.about.cameFrom && <Chip>From {d.about.cameFrom}</Chip>}
          {d.about.closed ? <Chip tone="muted">Closed by the sales team{d.about.dialerStage ? ` (${d.about.dialerStage})` : ''}</Chip>
            : d.about.advisor ? <Chip tone="good"><Icon name="phoneCall" size={11} /> {d.about.advisor}{d.about.dialerStage ? ` · ${d.about.dialerStage}` : ''}</Chip> : null}
          {d.about.voucher && <Chip tone="brand"><Icon name="receipt" size={11} /> {d.about.voucher}</Chip>}
          {l.optedOut && <Chip tone="muted">Unsubscribed</Chip>}
        </div>
        <div className="nu-cv-sum">
          <span><Icon name="mail" size={13} /><b>{counts.emails}</b> email{counts.emails === 1 ? '' : 's'}</span>
          <span><Icon name="chat" size={13} /><b>{counts.whatsapps}</b> WhatsApp{counts.whatsapps === 1 ? '' : 's'}</span>
          <span><Icon name="arrowLeft" size={13} /><b>{counts.replies}</b> repl{counts.replies === 1 ? 'y' : 'ies'} from them</span>
          <span><Icon name="eye" size={13} /><b>{counts.opened}</b> opened</span>
          <span><Icon name="target" size={13} /><b>{counts.clicked}</b> clicked</span>
        </div>
      </header>

      <div className="nu-cv-feed" role="log" aria-label={`Conversation with ${l.name}`}>
        {!items.length && <Empty icon="chat" title="Nothing yet">Nothing has gone to {l.name.split(' ')[0]} yet.</Empty>}
        {items.map((e, i) => {
          const day = dayLabel(e.ts);
          const head = day !== lastDay ? <div className="nu-cv-day" key={`d${i}`}><span>{day}</span></div> : null;
          lastDay = day;
          return (
            <div key={`${e.ts}-${i}`} className="nu-cv-item">
              {head}
              {e.dir === 'out' || e.dir === 'in' ? <Bubble e={e} did={e.ref ? onMessage.get(e.ref) || [] : []} first={l.name.split(' ')[0]} /> : <Line e={e} />}
            </div>
          );
        })}
        <div ref={endRef} />
      </div>
    </div>
  );
}

const leadStageOf = (l: LeadRow): LeadStage => (l.optedOut ? 'opted_out' : /^(applied|enrolled|registered|student)$/i.test(l.status || '') ? 'applied' : l.qualified ? 'qualified' : l.engagement === 'hot' ? 'hot' : l.engagement === 'warm' ? 'warm' : 'cold');

/** A message: ours on the right, theirs on the left; the channel, who wrote it, whether it went, what they did with it. */
function Bubble({ e, did, first }: { e: JourneyEvent; did: JourneyEvent[]; first: string }) {
  const [more, setMore] = useState(false);
  const ours = e.dir === 'out';
  const long = (e.text || '').length > 360;
  const ch = CHANNEL[e.ch];
  const st = e.status ? STATUS[e.status] : null;
  const showTitle = e.ch === 'email' || (e.title && !/^(WhatsApp|WhatsApp answer|An email|A message|They wrote)$/i.test(e.title));
  return (
    <article className={`nu-cv-msg ${ours ? 'is-out' : 'is-in'} ch-${e.ch}${e.status === 'failed' ? ' is-failed' : ''}${e.status === 'waiting' ? ' is-waiting' : ''}`}>
      <div className="nu-cv-msg-meta">
        <span className={`nu-cv-ch ch-${e.ch}`}><Icon name={ch.icon} size={11} /> {ch.label}</span>
        <b>{ours ? e.by || 'Thuso' : first}</b>
        <time dateTime={new Date(e.ts).toISOString()}>{time(e.ts)}</time>
        {e.earlier && <span className="nu-cv-earlier" title="From their record: kept before this log began">from their record</span>}
      </div>
      <div className="nu-cv-msg-b">
        {showTitle && <h4>{e.title}</h4>}
        {e.text && <p className={long && !more ? 'is-clamped' : ''}>{e.text}</p>}
        {long && <button type="button" className="nu-cv-more-btn" onClick={() => setMore((x) => !x)}>{more ? 'Show less' : 'Show all'}</button>}
      </div>
      {(ours && st) || did.length ? (
        <div className="nu-cv-msg-foot">
          {ours && st && <span className={`nu-cv-st t-${st.tone}`}><Icon name={st.icon} size={12} /> {st.label}{e.detail && e.status !== 'sent' ? `: ${e.detail}` : ''}</span>}
          {did.map((x, i) => <span key={i} className="nu-cv-did" title={new Date(x.ts).toLocaleString('en-ZA')}><Icon name={/^Opened/.test(x.title) ? 'eye' : 'target'} size={12} /> {x.title.replace(/^Opened the email$/, 'Opened')} · {ago(x.ts)}</span>)}
        </div>
      ) : null}
    </article>
  );
}

/** Something that happened around them: what they did, a voucher, qualified, given to an advisor, closed. */
function Line({ e }: { e: JourneyEvent }) {
  const icon: IconName = e.dir === 'did' ? (/quiz/i.test(e.title) ? 'list' : /video/i.test(e.title) ? 'video' : /unsubscribed/i.test(e.title) ? 'x' : /^Opened/.test(e.title) ? 'eye' : 'target')
    : e.ch === 'dialer' ? 'phoneCall' : /voucher/i.test(e.title) ? 'receipt' : /^Came in/.test(e.title) ? 'user' : /^Not sent/.test(e.title) ? 'x' : 'circle';
  const tone = /closed|not sent|unsubscribed|not handed/i.test(e.title) ? 'is-muted' : e.dir === 'did' ? 'is-did' : e.ch === 'dialer' ? 'is-dialer' : '';
  return (
    <div className={`nu-cv-line ${tone}`}>
      <span className="nu-cv-line-i"><Icon name={icon} size={12} /></span>
      <span className="nu-cv-line-t">
        <b>{e.title}</b>
        {e.detail && <small>{e.detail}</small>}
        {e.text && <q>{e.text.slice(0, 280)}</q>}
      </span>
      <time>{time(e.ts)}{e.earlier ? ' · from their record' : ''}</time>
    </div>
  );
}
