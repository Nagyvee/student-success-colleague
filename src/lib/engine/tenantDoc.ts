import path from 'node:path';
import { DEFAULT_TENANT_ID, currentTenantId } from '@/lib/auth/tenantContext';
import { dbConfigured, kvGetRow, kvSetJson } from '@/lib/db/postgres';
import { serialWriter } from '@/lib/db/serialWriter';
import { confirmedAt, fileTime, localWins, markSynced } from '@/lib/db/syncState';
import { readJsonFile, writeFileSafe } from './safeFile';

/* One persisted document per workspace.
 *
 * In memory for speed, written to .data/ so a restart keeps it, and to
 * Postgres (tenant_kv) when DATABASE_URL is set so a redeploy keeps it too.
 * Writes are debounced; hydrate() reads the database copy once on boot.
 * New stores use this instead of inventing another persistence pattern.
 *
 * A file that cannot be read (cut short when the disk was full) is never
 * loaded as empty: it is moved aside (safeFile.ts), and until the database's
 * copy has been read nothing is saved, so the stand-in never replaces it. */

interface Slot<T> { value: T; timer: ReturnType<typeof setTimeout> | null; hydrated: boolean; damaged?: string }

export interface TenantDoc<T> {
  get(tenantId?: string): T;
  set(value: T, tenantId?: string): void;
  /** Persist after an in-place change to get()'s value. */
  save(tenantId?: string): void;
  hydrate(tenantId?: string): Promise<void>;
}

export function tenantDoc<T>(name: string, init: () => T): TenantDoc<T> {
  const g = globalThis as unknown as Record<string, Map<string, Slot<T>> | undefined>;
  const key = `__thusoDoc_${name}`;
  const map: Map<string, Slot<T>> = (g[key] ??= new Map());

  const fileFor = (tid: string) => (tid === DEFAULT_TENANT_ID
    ? path.join(process.cwd(), '.data', `${name}.json`)
    : path.join(process.cwd(), '.data', 'tenants', tid, `${name}.json`));

  function slot(tid: string): Slot<T> {
    let s = map.get(tid);
    if (!s) {
      const r = readJsonFile<T>(fileFor(tid));
      s = { value: 'value' in r ? r.value : init(), timer: null, hydrated: false, damaged: 'broken' in r ? r.broken : undefined };
      map.set(tid, s);
      if (s.damaged) {
        console.warn(`[thuso] ${name}: the saved file could not be read (kept as ${s.damaged}); the database copy is used if there is one.`);
        void hydrateSlot(tid);
      }
    }
    return s;
  }

  const mark = `doc:${name}`;

  function writeFile(tid: string) {
    try { writeFileSafe(fileFor(tid), JSON.stringify(slot(tid).value)); } catch { /* disk full or read-only: the last good copy stays */ }
  }

  // One copy at a time to the database, the newest last (see serialWriter); "synced" is the time of the
  // copy the database actually holds, so a later change that reached only the file wins on the next start.
  const pushers = new Map<string, ReturnType<typeof serialWriter<string>>>();
  function pushUp(tid: string) {
    if (slot(tid).damaged) return;
    let push = pushers.get(tid);
    if (!push) {
      push = serialWriter<string>((json) => kvSetJson(name, json, tid), (takenAt) => markSynced(mark, tid, takenAt));
      pushers.set(tid, push);
    }
    void push(() => JSON.stringify(slot(tid).value));
  }
  function flush(tid: string) {
    if (slot(tid).damaged) return;
    writeFile(tid);
    pushUp(tid);
  }

  /** The file was damaged: the database's copy, once it can be read. */
  async function recover(tid: string, s: Slot<T>) {
    const row = await kvGetRow<T>(name, tid);
    if (row === undefined && dbConfigured()) {
      // The database cannot be reached yet: asked again in a minute; nothing is saved meanwhile.
      s.hydrated = false;
      setTimeout(() => { void hydrateSlot(tid); }, 60_000).unref?.();
      return;
    }
    const was = s.damaged;
    s.damaged = undefined;
    if (row) {
      s.value = row.value;
      markSynced(mark, tid);
    }
    writeFile(tid);
    if (!row) pushUp(tid);
    const text = row
      ? `Thuso's saved copy of "${name}" could not be read (the disk was full when it was saved), so it was loaded from the database. The damaged file is kept as ${was}.`
      : `Thuso's saved copy of "${name}" could not be read (the disk was full when it was saved) and the database has no copy, so it started again empty. The damaged file is kept as ${was}.`;
    void import('./store').then((st) => st.log('system', row ? 'info' : 'error', text)).catch(() => {});
  }

  async function hydrateSlot(tid: string) {
    const s = slot(tid);
    if (s.hydrated) return;
    s.hydrated = true;
    if (s.damaged) return recover(tid, s);
    const row = await kvGetRow<T>(name, tid);
    // Database unreachable: keep the local copy; the next save sends it up.
    if (row === undefined) return;
    const local = fileTime(fileFor(tid));
    if (row === null || localWins(local, confirmedAt(mark, tid), row.updatedAt)) {
      // Nothing in the database yet, or this copy changed while the database was unreachable: send it up.
      if (local != null || row === null) pushUp(tid);
      return;
    }
    s.value = row.value;
    writeFile(tid);
    markSynced(mark, tid);
  }

  return {
    get(tid = currentTenantId()) { return slot(tid).value; },
    set(value: T, tid = currentTenantId()) { slot(tid).value = value; this.save(tid); },
    save(tid = currentTenantId()) {
      const s = slot(tid);
      if (s.timer) return;
      s.timer = setTimeout(() => { s.timer = null; flush(tid); }, 400);
    },
    hydrate(tid = currentTenantId()) { return hydrateSlot(tid); },
  };
}
