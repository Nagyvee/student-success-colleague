/* B2B outbound: Thuso finds companies that look like our ideal ones, people
 * choose, and Thuso starts the conversation. Shared types (server and page). */

export type Stage = 'found' | 'approved' | 'contacted' | 'talking' | 'qualified' | 'call_booked' | 'won' | 'lost' | 'rejected';

/** The pipeline, in order. (Rejected companies are kept, so they are never found again.) */
export const PIPELINE: { id: Stage; label: string; hint: string }[] = [
  { id: 'found', label: 'Found', hint: 'Waiting for a yes or no' },
  { id: 'approved', label: 'Approved', hint: 'First email being checked' },
  { id: 'contacted', label: 'Contacted', hint: 'Asked once, waiting' },
  { id: 'talking', label: 'Talking', hint: 'They said yes or asked something' },
  { id: 'qualified', label: 'Qualified', hint: 'Ready for a call' },
  { id: 'call_booked', label: 'Call booked', hint: 'With the team' },
  { id: 'won', label: 'Won', hint: 'A client' },
  { id: 'lost', label: 'Lost', hint: 'No, or no answer' },
];

export const STAGE_LABEL: Record<Stage, string> = { ...Object.fromEntries(PIPELINE.map((s) => [s.id, s.label])), rejected: 'Not for us' } as Record<Stage, string>;

/** Why a company is not for us: Thuso looks for fewer like it. */
export const REJECT_REASONS = ['Too big', 'Too small', 'Wrong sector', 'Wrong place', 'Already talking to them', 'Not a real fit'] as const;

/** Something true about a company, and the page that says it. `sign`: which sign that it may need us it shows, when it shows one. */
export interface Fact { text: string; url: string; sign?: string }

/** "160+ (global, five offices)" as people read it: "160+ people". Without a number it says nothing. */
export function peopleOf(size: string): string {
  const t = size.split(/[(;]/)[0].trim();
  return !/\d/.test(t) ? '' : /people|staff|employees|experts|specialists|consultants|engineers/i.test(t) ? t : `${t} people`;
}

/** An inbox anyone at the company may read (info@, sales@), not a person's or HR's. */
export const generalAddress = (email: string): boolean => /^(info|enquir\w*|inquir\w*|sales|hello|contact\w*|admin\w*|office|reception|mail|general|marketing|support|service\w*|team|quer\w*|ask|connect|accounts?|orders?|quotes?|bookings?)([._-][a-z0-9]+)?@/i.test(email);

/** Good enough to write to: on the list for its score (a person's own additions always), and with an address when that is asked for. */
export function writable(c: { score: number; from: string; contact: { email: string } }, s: { minScore: number; addressOnly?: boolean }): boolean {
  return c.from === 'manual' || (c.score >= s.minScore && (!s.addressOnly || Boolean(c.contact.email)));
}

/** One "Find 5 now", counted as it goes. */
export interface FindTally {
  asked: number;
  started: number;
  looked: number;
  good: number;
  /** Scored below the minimum (and of those, how many had no sign on a page that could be read). */
  low: number;
  noSign: number;
  /** Good enough, but no email address on their own pages (with "only companies with an address" on). */
  noAddress: number;
  /** Left out before scoring, by reason ("sells training", "too big"...). */
  left: Record<string, number>;
  /** Each company it looked at, in order: its score (0 when left out before scoring) and why, in a line. */
  seen?: { name: string; score: number; why: string; good: boolean }[];
  /** Each search for new names, in a line: what it looked for and what came of it. */
  searches?: string[];
  /** Why it stopped, once it has. */
  ended?: string;
  endedAt?: number;
}

/** Is it one to choose from: on a day's list and good enough? */
export const onList = (c: { listedOn: string; score: number; from: string; contact: { email: string } }, s: { minScore: number; addressOnly?: boolean }) => Boolean(c.listedOn) && writable(c, s);

export interface Contact { name: string; role: string; email: string; phone: string; /** The page the address was read on. */ source: string }

export interface Message {
  id: string;
  who: 'us' | 'them';
  kind: 'first' | 'reply' | 'nurture' | 'in';
  subject: string;
  text: string;
  at: number;
  /** draft: a person checks it. ready: goes when it is due. sent, failed: what happened. */
  status: 'draft' | 'ready' | 'sent' | 'failed' | 'in';
  messageId?: string;
  error?: string;
  /** Magnets this message hands over. */
  magnets?: string[];
  by?: string;
  /** Thuso's plain backup, written when the AI could not write this one: why. '' once a person has read it in Thuso. */
  backup?: string;
  /** How many times the AI was asked to write this first email. */
  tries?: number;
  /** The address it went to (set when it is sent; the company's contact may change to a second person). */
  to?: string;
  /** The first email to the second person at the company (second.ts). */
  second?: boolean;
}

/** What a company told us, read from its replies. */
export interface Qualified { need?: string; people?: string; budget?: string; timing?: string; decider?: string }

export interface Company {
  id: string;
  name: string;
  domain: string;
  website: string;
  what: string;
  sector: string;
  city: string;
  province: string;
  /** Employees, as the source says it ("about 80"), and the number used to compare. */
  size: string;
  employees: number | null;
  facts: Fact[];
  /** Why it fits us, in a line each. */
  fit: string[];
  concerns: string;
  /** What we would sell it, and what we would open with. */
  service: string;
  magnetId: string;
  /** Ideal companies it looks like. */
  like: string[];
  contact: Contact;
  score: number;
  scoreWhy: string;
  stage: Stage;
  from: 'research' | 'ideal' | 'manual';
  foundAt: number;
  /** The day it was on the daily list (YYYY-MM-DD), or ''. */
  listedOn: string;
  decidedAt?: number;
  decidedBy?: string;
  rejectReason?: string;
  lostReason?: string;
  /** POPIA: asked once; yes lets us keep writing; no means never again. */
  consent: 'none' | 'asked' | 'yes' | 'no';
  contactedAt?: number;
  lastAt?: number;
  qualifiedAt?: number;
  toldAt?: number;
  callAt?: string;
  value?: string;
  owner?: string;
  /** Its B-BBEE certificate, as read: the level, when it expires (YYYY-MM-DD), where it is. */
  bbbee?: { level: string; expires: string; url: string };
  /** No answer to the first email: who called, and what came of it. */
  call?: CallState;
  /** A call with the team is booked: when, who is coming, and what Thuso has done about it. */
  booked?: Booking;
  /** What the team needs for that call, written by Thuso when it was booked. */
  brief?: CallBrief;
  /** What came of the call, from whoever was on it. */
  result?: CallResult;
  /** Other people its own pages give an address for, read with the research: the second person comes from here. */
  others?: Contact[];
  /** No answer from the first person: one other person there is asked once (two a company at most). */
  second?: SecondPerson;
  notes: string;
  said: Qualified;
  summary: string;
  nurtured: number;
  thread: Message[];
  updatedAt: number;
}

/** One of our ideal companies. `pattern`: learn from it, never contact it (the team may be talking to it already). `research`: it may be researched and contacted too. */
export interface IdealCompany { id: string; name: string; domain: string; sector: string; size: string; province: string; note: string; use: 'pattern' | 'research'; watch?: Watch }

/** Something new about one of the team's companies: news, an advert or an announcement that shows a sign. */
export interface WatchItem { text: string; sign: string; url: string; date: string; at: number; /** What our team could talk to them about because of it. */ talk?: string }
/** The weekly look at one of the team's companies: when, which pages were already seen, and what was new. */
export interface Watch { checkedAt: number; seen: string[]; found: WatchItem[] }

/** Who on the team a company belongs to, from its note ("the team is working it (Nkosi)"), or ''. */
export const ownerOf = (note: string): string => /working it \(([^)]{2,40})\)/i.exec(note)?.[1].trim() || '';

/**
 * The second person at a company. POPIA lets us ask each person once, so when the first says nothing, one other
 * person there (an address on its own pages) gets one first email of their own; then a person calls. From the
 * moment one is found, the company's contact is the second person, and the first is kept here.
 */
export interface SecondPerson {
  /** Who was asked first, and when. */
  first: Contact;
  firstAt: number;
  /** When Thuso looked for the second person. */
  at: number;
  /** Nobody else could be found, or their address came back: why. The company goes to the call list as before. */
  none?: string;
  /** The team chose not to write to them (in Discord or on the page), or it was not OK'd in time: who, or why. */
  skipped?: string;
}

/** Is a second person being written to (found, and not given up on)? */
export const secondOn = (c: { second?: SecondPerson }): boolean => Boolean(c.second && !c.second.none && !c.second.skipped);

/** What a call after a silence came to. */
export type CallOutcome = 'interested' | 'later' | 'no_answer' | 'not_interested' | 'wrong_number';
export const CALL_OUTCOMES: { id: CallOutcome; label: string }[] = [
  { id: 'interested', label: 'Interested: send it' }, { id: 'later', label: 'Call again in a month' }, { id: 'no_answer', label: 'No answer' },
  { id: 'not_interested', label: 'Not interested' }, { id: 'wrong_number', label: 'Wrong number' },
];
/** No answer to the one email: a person calls. `due`: from when (again, after no answer). `done`: off the list, and why. */
export interface CallState { tries: number; due?: number; last?: { at: number; by: string; outcome: CallOutcome; note: string }; done?: string }

/** A call booked with the team. `when`: the time of the call. `by`: the calendar, or the person who said so. `uid`: the
 *  calendar's own name for it (to follow a move or a cancellation). The rest: when Thuso told the team, and asked how it went. */
export interface Booking { at: number; when: number; who: string[]; by: string; uid?: string; cheeredAt?: number; askedAt?: number; movedFrom?: number; cancelledAt?: number; briefTries?: number }

/** Thuso's notes for the people on the call (only from what we know about them, never invented). */
export interface CallBrief { at: number; goal: string; opener: string; agenda: string[]; learn: string[]; offer: string; worries: { they: string; we: string }[]; avoid: string[]; next: string }

/** What came of a call. */
export type CallResultKind = 'going_ahead' | 'next_step' | 'not_now' | 'not_for_them' | 'no_show';
export const CALL_RESULTS: { id: CallResultKind; label: string; hint: string }[] = [
  { id: 'going_ahead', label: 'Going ahead', hint: 'They want to start: a client' },
  { id: 'next_step', label: 'Next step agreed', hint: 'A proposal, another meeting or someone else to talk to' },
  { id: 'not_now', label: 'Not now', hint: 'Interested, but later' },
  { id: 'not_for_them', label: 'Not for them', hint: 'They said no' },
  { id: 'no_show', label: 'They did not come', hint: 'Book it again' },
];
export interface CallResult { at: number; by: string; what: CallResultKind; note?: string }

/** Something free we can give. `open`: what the first email offers. `yes`: sent once they are interested. */
export interface Magnet { id: string; name: string; about: string; link: string; when: 'open' | 'yes'; on: boolean }

export interface OutboundSettings {
  researchOn: boolean;
  perDay: number;
  showPerDay: number;
  /** A company is only put on the list with this score or more. */
  minScore: number;
  /** Only companies whose website gives an email address (so nobody has to look for one). */
  addressOnly: boolean;
  hour: number;
  budgetUsd: number;
  about: string;
  services: string;
  ideal: string;
  /** The pattern Thuso read from the ideal companies (it can be edited). */
  profile: string;
  searchIdeas: string[];
  /** What shows a company may need us now (one per line). */
  signals: string;
  /** How we speak, and to whom about what. */
  rules: string;
  /** Words no email may have, one per line; "92% only with reported" allows one only beside the other. */
  never: string;
  sectors: string;
  provinces: string;
  sizeMin: number;
  sizeMax: number;
  avoid: string;
  writer: 'haiku' | 'sonnet';
  discordWebhook: string;
  /** The Discord bot's token: with it, Thuso asks in the B2B channel each weekday which first emails may go, with tick-boxes. */
  discordBot: string;
  /** The hour (South African time) the day's companies are asked about in Discord. */
  askHour: number;
  /** Who may tick them (Discord usernames or IDs, comma-separated); empty: anyone in the channel. They are tagged. */
  askWho: string;
  /** What Thuso learnt from the bot token and the webhook (set by Thuso, never typed). */
  bot?: DiscordBot;
  /** The calendars calls are booked into: their secret iCal addresses, one per line. A booking from a company we wrote to is found there. */
  calendars: string;
  /** A Calendly personal access token: the calls booked through our booking link are read from Calendly itself. */
  calendlyToken: string;
  /** Who is cheered when a call is booked (Discord usernames or IDs, comma-separated). */
  cheerWho: string;
  /** Who is on the calls: tagged with the call brief, and asked how it went (Discord usernames or IDs). */
  briefWho: string;
  sendingOn: boolean;
  checkFirst: boolean;
  checkReplies: boolean;
  sendPerDay: number;
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  smtpPass: string;
  imapHost: string;
  fromName: string;
  fromTitle: string;
  bookingLink: string;
  address: string;
  callsWith: string;
  magnets: Magnet[];
  /** Working days without an answer to the first email before a person calls them (0: never). */
  callAfterDays: number;
  /** Working days without an answer before one other person at the company is asked (0: never). */
  secondAfterDays: number;
  /** Closed for a break (YYYY-MM-DD, '' for none): from this day, up to the day before `openOn`. No research, no first
   *  emails, no call list; anyone who writes still gets an answer, and the days do not count towards any wait. */
  closedFrom: string;
  openOn: string;
  /** Once a week, a look at each of the team's own companies for something new (news, adverts, a certificate). */
  watchOn: boolean;
  /** One-time changes already made to these settings (so one a person undid is not made again). */
  added?: string[];
}

/** The Discord bot, as Thuso found it: its app, the B2B channel (from the webhook), who may tick, and what is not right yet. */
export interface DiscordBot {
  appId: string;
  publicKey: string;
  name: string;
  channelId: string;
  guildId: string;
  /** Discord user IDs of the people who may tick (from askWho), and the names that were not found. */
  who: string[];
  notFound: string[];
  /** Discord user IDs of the people cheered when a call is booked, and of the people on the calls. */
  cheer?: string[];
  brief?: string[];
  /** In the server, and Discord sends the ticks to Thuso. */
  inServer: boolean;
  endpoint: boolean;
  /** Why it does not work yet, in words, or ''. */
  problem: string;
  checkedAt: number;
}

export interface Candidate { name: string; website: string; domain: string; why: string; url: string; from: 'research' | 'ideal'; /** The sign it was found for. */ sign?: string }

export interface RunState {
  /** The day the numbers are for (YYYY-MM-DD, South African time). */
  day: string;
  researched: number;
  kept: number;
  /** Good companies someone asked for on top of the daily ones ("Find 5 now"), and how many more may be looked at to find them. */
  extra: number;
  looks?: number;
  /** "Find 5 now" stops when the month's spending reaches this (US dollars). */
  stopAt?: number;
  done: boolean;
  /** Rounds in a row that found nobody new. */
  dry: number;
  posted: boolean;
  angle: number;
  doing: string;
  lastError: string;
  lastErrorAt: number;
  /** What the last search for names came to, in words (why nothing new was found, when it was not). */
  lastFind?: string;
  /** The last "Find 5 now", counted: what it looked at, what was good enough, why the rest were not, and why it stopped. */
  find?: FindTally;
  /** The weekly watch on the team's companies: the last one looked at, and the day its news last went to Discord. */
  lastWatchAt?: number;
  watchPostedDay?: string;
  /** The day the companies to call were last posted to Discord. */
  callPostedDay?: string;
  /** The break the team was told about in Discord (its first day). */
  breakTold?: string;
  /** The day the first emails were last asked about in Discord, the last try, and what was ticked that day. */
  askPostedDay?: string;
  askTriedAt?: number;
  askDone?: { day: string; lines: string[] };
  /** The calendars: when they were last read, and what was wrong, in words. */
  calendar?: { checkedAt: number; problem: string; events: number; /** Which of the Calendly calls are read, in words. */ scope?: string };
  lastSendAt: number;
  /** The mailbox refused: nothing is sent before this. */
  pausedUntil?: number;
  sentDay: string;
  sentToday: number;
  mail: { uidValidity: string; lastUid: number; lastCheck: number | null; lastError: string };
}

/** What the AI was asked for: to find names, to read about a company, to write. */
export type AskKind = 'find' | 'read' | 'write' | 'watch';

export interface Spend { month: string; usd: number; searches: number; calls: number; companies: number; days: Record<string, number>; kinds?: Partial<Record<AskKind, { usd: number; calls: number }>>; /** The same, weighed to the last thirty companies or so. */ lately?: { usd: number; companies: number } }
