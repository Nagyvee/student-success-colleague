import fs from 'node:fs';
import path from 'node:path';

/* Thuso's files, saved so that a full disk can never cut one short.
 *
 * On 21 December 2026 the server's disk filled up. A file saved in place is
 * emptied first and then filled; when the filling fails, what was in it is
 * gone, and the next start would load the leads, the inbox or the settings as
 * nothing (and then copy that nothing over the database's copy). So a save
 * goes to a file beside it first and replaces the real one only once it is
 * complete: a save that fails leaves the last good copy as it was.
 *
 * A file that still cannot be read (one cut short before this) is moved aside
 * to <name>.broken-<time>, kept for a person to look at, and never loaded as
 * empty: with the file gone, each store takes the database's copy. */

const pause = (ms: number) => {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no waiting here */ }
};

/** The whole file or nothing: written beside it, then swapped in. Throws when it could not be saved; the old copy stays. */
export function writeFileSafe(file: string, data: string, o: { mode?: number } = {}): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { encoding: 'utf8', ...(o.mode ? { mode: o.mode } : {}) });
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* never made */ }
    throw e;
  }
  // On Windows a virus scanner or a backup reading the file can hold it for a moment.
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i < 5 && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) { pause(30 * (i + 1)); continue; }
      try { fs.unlinkSync(tmp); } catch { /* gone */ }
      throw e;
    }
  }
}

export type JsonRead<T> = { value: T } | { missing: true } | { broken: string };

const stamp = (now: number) => new Date(now).toISOString().replace(/[:.]/g, '-');

/** A JSON file's value; `missing` when there is none; `broken` (where it was moved) when it cannot be read as JSON. */
export function readJsonFile<T>(file: string, now = Date.now()): JsonRead<T> {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { missing: true };
    // There but unreadable (held by another program): not taken for empty, and left where it is.
    return { broken: file };
  }
  try {
    return { value: JSON.parse(raw) as T };
  } catch {
    const aside = `${file}.broken-${stamp(now)}`;
    try { fs.renameSync(file, aside); return { broken: aside }; } catch { return { broken: file }; }
  }
}

/** The value, or `fallback` when the file is missing or broken. */
export const jsonOr = <T>(r: JsonRead<T>, fallback: T): T => ('value' in r ? r.value : fallback);
