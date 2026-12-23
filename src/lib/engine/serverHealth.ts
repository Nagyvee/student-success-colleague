import fs from 'node:fs';
import os from 'node:os';
import { currentTenantId } from '@/lib/auth/tenantContext';
import { failedTogether, noteFine, noteProblem, SERVICE_LABEL } from './problems';

/* The server itself: its CPU, memory and storage.
 *
 * On 21 December 2026 the server's storage filled up; on 22–23 December
 * something else on it held the CPU at 100% (bots trying to log in through
 * SSH). Both times Thuso only saw its own calls time out (emails, the
 * mailbox, the AI, ManyChat, the dialer), and sent the team to check keys
 * and billing. Now it measures the three itself, once a minute for the whole
 * server, and every workspace hears of it: a heads-up that names only the
 * CPU, the memory or the storage (never which program), and a note when it
 * is over, with what to look at first next time. Only what lasts counts: a
 * build or an update can keep the CPU busy for a few minutes. When several
 * services fail at once and the three look fine, it still says it is
 * probably the server (or its connection), not the accounts. */

const MIN = 60_000;
/** Storage: below this the team is told, in red (and the hourly tidy-up removes more); above OK_BYTES it is over. */
export const LOW_BYTES = 5 * 1024 ** 3;
export const OK_BYTES = 8 * 1024 ** 3;
/** CPU: this busy on average over WINDOW is too much; it is over when the last OK_WINDOW averaged below CPU_OK. */
const CPU_HIGH = 90;
const CPU_OK = 70;
/** Memory: this full for the whole WINDOW is too much; it is over when it stayed below MEM_OK for OK_WINDOW. */
const MEM_HIGH = 90;
const MEM_OK = 85;
const WINDOW = 15 * MIN;
const OK_WINDOW = 10 * MIN;

/** The machine at one moment: CPU time used and idle since it started (all cores), and the share of memory in use. */
export interface Reading { busy: number; idle: number; memUsed: number }
interface Sample extends Reading { at: number }
interface Watch { samples: Sample[]; storage: number | null; storageAt: number; triedAt: number; freed: number; freedAt: number; measuring: boolean }

// The server is one for all workspaces: measured once, kept across hot reloads.
const g = globalThis as unknown as { __thusoServerWatch?: Watch };
const fresh = (): Watch => ({ samples: [], storage: null, storageAt: 0, triedAt: 0, freed: 0, freedAt: 0, measuring: false });
const w = (): Watch => (g.__thusoServerWatch ??= fresh());

/** Forget every reading (tests). */
export function resetServerWatch(): void { g.__thusoServerWatch = fresh(); }

export function readOs(): Reading {
  let busy = 0;
  let idle = 0;
  for (const c of os.cpus()) {
    const t = c.times;
    busy += t.user + t.nice + t.sys + t.irq;
    idle += t.idle;
  }
  const total = os.totalmem();
  return { busy, idle, memUsed: total > 0 ? 1 - os.freemem() / total : 0 };
}

/** Free space on the storage the app runs from, or null when it cannot be read. */
export async function freeBytes(dir = process.cwd()): Promise<number | null> {
  try {
    const s = await fs.promises.statfs(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

/** One reading a minute at most; the last half hour is kept. */
export function sampleServer(now = Date.now(), read: () => Reading = readOs): void {
  const s = w();
  const last = s.samples.at(-1);
  if (last && now - last.at < 55_000) return;
  try { s.samples.push({ at: now, ...read() }); } catch { return; }
  s.samples = s.samples.filter((x) => x.at > now - 30 * MIN);
}

/** The CPU (average %) and the memory (lowest and highest % in use) over the last `ms`, or null when the server has
 *  not been watched that long yet (Thuso just started). A late minute (a busy server) still counts. */
export function serverOver(ms: number, now = Date.now()): { cpu: number; memLow: number; memHigh: number } | null {
  const s = w().samples.filter((x) => x.at >= now - ms - 90_000 && x.at <= now);
  const first = s[0];
  const last = s.at(-1);
  if (!first || !last || last.at - first.at < ms - 2 * MIN) return null;
  const busy = last.busy - first.busy;
  const idle = last.idle - first.idle;
  const mem = s.map((x) => x.memUsed * 100);
  return { cpu: busy + idle > 0 ? (busy / (busy + idle)) * 100 : 0, memLow: Math.min(...mem), memHigh: Math.max(...mem) };
}

/** The storage reading, and what Thuso's hourly tidy-up freed (housekeeping.ts records both). */
export function recordStorage(free: number | null, now = Date.now(), freed = 0): void {
  const s = w();
  s.triedAt = now;
  if (free !== null) { s.storage = free; s.storageAt = now; }
  if (freed > 0) { s.freed = freed; s.freedAt = now; }
}

const gb = (b: number) => `${(b / 1024 ** 3).toFixed(1)} GB`;
const pct = (n: number) => `${Math.round(n)}%`;
const listWords = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}` : xs[0] || '');
const capital = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

/** What the readings mean for one workspace: its storage, CPU, memory and "everything at once" problems. The same
 *  server for every workspace, so each one hears it (its report, its page, its Discord). */
export function mirrorServer(tenantId = currentTenantId(), now = Date.now()): void {
  const s = w();
  if (s.storage !== null && now - s.storageAt < 2 * 3_600_000) {
    const freed = s.freed && now - s.freedAt < 3_600_000 ? s.freed : 0;
    if (s.storage < LOW_BYTES) noteProblem('disk', { why: `Only ${gb(s.storage)} free on the server's storage${freed ? `, after Thuso removed ${gb(freed)} of its own old files` : ''}.`, sure: true }, tenantId, now);
    else if (s.storage > OK_BYTES) noteFine('disk', tenantId, now);
  }
  const long = serverOver(WINDOW, now);
  const recent = serverOver(OK_WINDOW, now);
  if (long && long.cpu >= CPU_HIGH) noteProblem('cpu', { why: `The server's CPU has been at ${pct(long.cpu)} on average for the last ${WINDOW / MIN} minutes.`, sure: true }, tenantId, now);
  else if (recent && recent.cpu < CPU_OK) noteFine('cpu', tenantId, now);
  if (long && long.memLow >= MEM_HIGH) noteProblem('memory', { why: `The server's memory has been more than ${MEM_HIGH}% full for the last ${WINDOW / MIN} minutes (up to ${pct(long.memHigh)}).`, sure: true }, tenantId, now);
  else if (recent && recent.memHigh < MEM_OK) noteFine('memory', tenantId, now);
  // Three services out of reach at once: one cause, the server or its connection.
  const together = failedTogether(tenantId, now);
  if (together.length >= 3) noteProblem('server', { why: `${capital(listWords(together.map((k) => SERVICE_LABEL[k] || k)))} all failed at the same time (no answer, or the connection dropped).`, sure: true }, tenantId, now);
  else if (together.length <= 1) noteFine('server', tenantId, now);
}

/** Once a minute, from the always-on pump of every workspace: the server is measured once for all (its storage every
 *  5 minutes), and this workspace hears what it means. */
export async function watchServer(tenantId = currentTenantId(), now = Date.now(), o: { read?: () => Reading; measure?: (dir: string) => Promise<number | null> } = {}): Promise<void> {
  sampleServer(now, o.read);
  const s = w();
  if (!s.measuring && now - s.triedAt >= 5 * MIN) {
    s.measuring = true;
    try { recordStorage(await (o.measure || freeBytes)(process.cwd()), now); } finally { s.measuring = false; }
  }
  mirrorServer(tenantId, now);
}
