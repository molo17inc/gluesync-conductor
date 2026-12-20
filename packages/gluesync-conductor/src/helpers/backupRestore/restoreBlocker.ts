import type { RestoreLockManager } from './restoreLock';
import type { RestoreLockRecord, RestorePhase } from './backupRestore.model';

type ActiveRestoreState = Readonly<{
  runId: string;
  phase: RestorePhase;
  startedAt: string;
}>;

const stateCell = new Map<'active', ActiveRestoreState | null>([
  ['active', null],
]);

export const enterRestoreBlocking = (state: ActiveRestoreState): void => {
  stateCell.set('active', state);
};

export const updateRestoreBlockingPhase = (phase: RestorePhase): void => {
  const current = stateCell.get('active');
  if (current) {
    stateCell.set('active', { ...current, phase });
  }
};

export const exitRestoreBlocking = (): void => {
  stateCell.set('active', null);
};

export const getInMemoryRestoreState = (): ActiveRestoreState | null =>
  stateCell.get('active') ?? null;

export const isRestoreBlockingActive = (): boolean =>
  getInMemoryRestoreState() !== null;

const ALLOWED_GET_PATHS: ReadonlySet<string> = new Set([
  '/health',
  '/backup-restore/status',
  '/docs',
  '/docs/',
  '/openapi.json',
  '/documentation',
  '/documentation/',
]);

/**
 * Decides whether a request is allowed through while a Database Vault restore
 * is active. Only read-only `GET /health`, `GET /backup-restore/status`, and
 * API docs bypass; `POST /containers`, update routes, and all other mutating
 * endpoints are blocked with 503.
 */
export const isAllowedDuringRestore = (
  method: string,
  url: string,
): boolean => {
  if (method.toUpperCase() !== 'GET') {
    return false;
  }
  const path = url.split('?')[0];
  if (ALLOWED_GET_PATHS.has(path)) {
    return true;
  }
  return [...ALLOWED_GET_PATHS].some(
    allowed => allowed.endsWith('/') && path.startsWith(allowed),
  );
};

/**
 * Resolves whether a restore is currently active from either the in-memory
 * state cell or the on-disk `<rootPath>/.restore-lock.json` lock file.
 */
export const resolveActiveRestore = async (
  lockManager?: Pick<RestoreLockManager, 'read'>,
): Promise<ActiveRestoreState | null> => {
  const inMemory = getInMemoryRestoreState();
  if (inMemory) {
    return inMemory;
  }
  if (!lockManager) {
    return null;
  }
  const diskLock: RestoreLockRecord | null = await lockManager
    .read()
    .catch(() => null);
  if (!diskLock) {
    return null;
  }
  return {
    runId: diskLock.runId,
    phase: diskLock.phase,
    startedAt: diskLock.startedAt,
  };
};
