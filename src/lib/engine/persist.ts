import fs from 'node:fs';
import path from 'node:path';
import type { WorldState } from '@/lib/types';
import { syncWorldToDb } from '@/lib/db/postgres';
import { DEFAULT_TENANT_ID, currentTenantId } from '@/lib/auth/tenantContext';
import { readJsonFile, writeFileSafe } from './safeFile';

/* Per-tenant archive across restarts (.data/world.json or .data/tenants/<id>/world.json)
 * mirrored asynchronously to PostgreSQL when DATABASE_URL is set. */

const DIR = path.join(process.cwd(), '.data');

function fileFor(tenantId = currentTenantId()): string {
  return tenantId === DEFAULT_TENANT_ID
    ? path.join(DIR, 'world.json')
    : path.join(DIR, 'tenants', tenantId, 'world.json');
}

/** Is there a saved copy on this machine? */
export function hasArchive(tenantId = currentTenantId()): boolean {
  return fs.existsSync(fileFor(tenantId));
}

export type Archive = Pick<WorldState, 'deliverables' | 'inbox' | 'learners' | 'metrics' | 'tasks' | 'feed' | 'pendingOutreach'>;

/** The saved copy. One that cannot be read is moved aside (safeFile.ts), so hasArchive() is false and the database's copy is merged in. */
export function loadArchive(tenantId = currentTenantId()): Partial<Archive> | null {
  const r = readJsonFile<Partial<Archive>>(fileFor(tenantId));
  const data = 'value' in r ? r.value : null;
  return data && typeof data === 'object' ? data : null;
}

const timers = new Map<string, NodeJS.Timeout>();
export function scheduleSave(get: () => WorldState, tenantId = currentTenantId()) {
  if (timers.has(tenantId)) return;
  const t = setTimeout(() => {
    timers.delete(tenantId);
    try {
      const s = get();
      const archive: Archive = {
        deliverables: s.deliverables,
        inbox: s.inbox,
        learners: s.learners,
        metrics: s.metrics,
        tasks: s.tasks,
        feed: s.feed.slice(-80),
        pendingOutreach: s.pendingOutreach || [],
      };
      writeFileSafe(fileFor(tenantId), JSON.stringify(archive));
      void syncWorldToDb(archive, tenantId);
    } catch {
      /* no disk, no memory: the demo still runs */
    }
  }, 600);
  timers.set(tenantId, t);
}

export function clearArchive(tenantId = currentTenantId()) {
  try {
    const file = fileFor(tenantId);
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch { /* ignore */ }
}
