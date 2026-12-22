import path from 'node:path';
import { readJsonFile, writeFileSafe } from './safeFile';

/* When was Thuso last working?
 *
 * Written once a minute (.data/heartbeat.json). On a start, the time in it is
 * when the server went quiet, so whatever came in after that and could not
 * reach Thuso (a WhatsApp ManyChat gave up on) can be picked up
 * (automation.ts, which also notices a pause in the ticks while running). */

const FILE = () => path.join(process.cwd(), '.data', 'heartbeat.json');
const g = globalThis as unknown as { __thusoBeat?: { before: number | null; written: number } };

function state() {
  if (!g.__thusoBeat) {
    // Read before the first write, so it is the time from before this start.
    const r = readJsonFile<{ at?: number }>(FILE());
    const at = 'value' in r ? Number(r.value?.at) : NaN;
    g.__thusoBeat = { before: Number.isFinite(at) && at > 0 ? at : null, written: 0 };
  }
  return g.__thusoBeat;
}

/** When the server was last known to be working before this start (null: never written, e.g. the first start with this). */
export const aliveBeforeStart = (): number | null => state().before;

/** Called on every tick; written once a minute. */
export function beat(now = Date.now()): void {
  const s = state();
  if (now - s.written < 60_000) return;
  try { writeFileSafe(FILE(), JSON.stringify({ at: now })); s.written = now; } catch { /* disk full: the older time stands, which is right */ }
}
