import fs from 'node:fs';
import path from 'node:path';
import { currentTenantId } from '@/lib/auth/tenantContext';
import { noteFine, noteProblem } from './problems';
import { log } from './store';

/* Thuso keeps the server's disk from filling up (it did, on 21 December 2026,
 * and everything stopped: leads, replies, the dialer, WhatsApp).
 *
 * Every hour it removes what it made and no longer needs:
 *   - spoken audio for videos nobody has played in 30 days (.data/media; made
 *     again if someone opens that video; playing one keeps it, see tts.ts),
 *   - its own logs older than 14 days (logs/),
 *   - nightly backups beyond the newest 7 (backups/).
 * When the disk is nearly full it removes more (audio after 3 days, logs after
 * 3 days, backups beyond the newest 2) and says so in the report, in red, with
 * what to do (deploy/windows/free-space.ps1 -Apply). Never Thuso's data, its
 * build or anything outside its own folder. */

const DAY = 86_400_000;
/** Below this much free space the report says it in red, and Thuso removes more. */
export const LOW_BYTES = 5 * 1024 ** 3;
/** Above this, the warning is over. */
const OK_BYTES = 8 * 1024 ** 3;

export interface Tidy { freeBytes: number | null; low: boolean; removed: number; freed: number }

/** Free space on the disk the app runs from, or null when it cannot be read. */
export async function freeBytes(dir = process.cwd()): Promise<number | null> {
  try {
    const s = await fs.promises.statfs(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

async function walk(dir: string, out: { file: string; size: number; at: number }[] = []): Promise<typeof out> {
  let names: fs.Dirent[] = [];
  try { names = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const d of names) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) await walk(p, out);
    else if (d.isFile()) {
      try { const st = await fs.promises.stat(p); out.push({ file: p, size: st.size, at: st.mtimeMs }); } catch { /* gone meanwhile */ }
    }
  }
  return out;
}

async function remove(files: { file: string; size: number }[]): Promise<{ removed: number; freed: number }> {
  let removed = 0;
  let freed = 0;
  for (const f of files) {
    try { await fs.promises.unlink(f.file); removed++; freed += f.size; } catch { /* in use: next time */ }
  }
  return { removed, freed };
}

/** What would go, by the rules above. Pure over the lists, so it can be tested. */
export function toRemove(o: { audio: { file: string; size: number; at: number }[]; logs: { file: string; size: number; at: number }[]; backups: { file: string; size: number; at: number }[] }, low: boolean, now = Date.now()) {
  const audioDays = low ? 3 : 30;
  const logDays = low ? 3 : 14;
  const keepBackups = low ? 2 : 7;
  return [
    ...o.audio.filter((f) => f.file.endsWith('.mp3') && f.at < now - audioDays * DAY),
    ...o.logs.filter((f) => f.file.endsWith('.log') && f.at < now - logDays * DAY),
    ...o.backups.filter((f) => /thuso-data-.*\.zip$/.test(f.file)).sort((a, b) => b.at - a.at).slice(keepBackups),
  ];
}

let running = false;

/** The hourly round: how much space is left, what goes, and the warning. The files are the server's, so once. */
export async function housekeeping(root = process.cwd(), tenantId = currentTenantId(), now = Date.now(), measure: (dir: string) => Promise<number | null> = freeBytes): Promise<Tidy> {
  if (running) return { freeBytes: null, low: false, removed: 0, freed: 0 };
  running = true;
  try {
    const before = await measure(root);
    const low = before !== null && before < LOW_BYTES;
    const [audio, logs, backups] = await Promise.all([
      walk(path.join(root, '.data', 'media')),
      walk(path.join(root, 'logs')),
      walk(path.join(root, 'backups')),
    ]);
    const { removed, freed } = await remove(toRemove({ audio, logs, backups }, low, now));
    const after = (await measure(root)) ?? before;
    const gb = (b: number) => `${(b / 1024 ** 3).toFixed(1)} GB`;
    if (removed) log('system', 'info', `Tidied the server: removed ${removed} file${removed === 1 ? '' : 's'} Thuso no longer needs (old video audio, old logs, old backups), ${gb(freed)}.${after !== null ? ` ${gb(after)} free.` : ''}`);
    if (after !== null && after < LOW_BYTES) {
      noteProblem('disk', { why: `Only ${gb(after)} free on the server's disk${removed ? `, after Thuso removed ${gb(freed)} of its own old files` : ''}.`, sure: true }, tenantId, now);
    } else if (after !== null && after > OK_BYTES) {
      noteFine('disk', tenantId, now);
    }
    return { freeBytes: after, low, removed, freed };
  } finally {
    running = false;
  }
}
