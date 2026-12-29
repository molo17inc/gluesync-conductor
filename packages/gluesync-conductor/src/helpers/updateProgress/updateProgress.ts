/**
 * The update this Conductor is running, for the UI to follow while its update
 * request waits: which step it is on and how far the new image of each
 * component has got. `GET /containers` returns it as `data.update`, in the
 * shape the Kubernetes operator (GKO) uses, plus the bytes downloaded, which
 * Docker reports and Kubernetes does not.
 *
 * In memory only: one update runs at a time, and a Conductor that restarts
 * (its own update) starts with none.
 */

export type UpdateStep = 'Preparing' | 'Draining' | 'Updating' | 'Finishing';

// Pulling: the image is being downloaded. Pulled: it is on this host.
// Failed: the pull failed (the update of that component fails with it).
export type PullPhase = 'Pulling' | 'Pulled' | 'Failed';

export type PullBytes = Readonly<{
  // Compressed bytes downloaded so far, over the layers whose size is known
  downloadedBytes: number;
  // Compressed size of the image's new layers, 0 until every one is known
  totalBytes: number;
  layersDone: number;
  layersTotal: number;
}>;

export type PullProgress = PullBytes &
  Readonly<{
    component: string;
    image: string;
    phase: PullPhase;
    since: string;
    // false when Docker gave no per-layer progress (a registry that needs the
    // credentials only `docker compose` reads): phase and times only
    detailed: boolean;
    message?: string;
    // Size of the image once pulled (uncompressed, as `docker images` shows)
    sizeBytes?: number;
    durationMs?: number;
  }>;

export type UpdateProgressView = Readonly<{
  targets: ReadonlyArray<string>;
  step: UpdateStep;
  startedAt: string;
  message: string;
  // Every component pulled by this update, Core Hub first
  pulls: ReadonlyArray<PullProgress & Readonly<{ summary: string }>>;
  // The pull of Core Hub, else the one still running, else the latest: the
  // single `pull` the operator reports
  pull?: PullProgress & Readonly<{ summary: string }>;
}>;

type Running = Readonly<{
  targets: ReadonlyArray<string>;
  step: UpdateStep;
  startedAt: number;
  pulls: ReadonlyMap<string, PullProgress & Readonly<{ startedAt: number }>>;
}>;

const CORE_HUB = (): string => process.env.CORE_HUB_NAME || 'gluesync-core-hub';

const cell = new Map<'current', Running>();

const NO_BYTES: PullBytes = {
  downloadedBytes: 0,
  totalBytes: 0,
  layersDone: 0,
  layersTotal: 0,
};

const iso = (ms: number): string => new Date(ms).toISOString();

const change = (fn: (running: Running) => Running): void => {
  const running = cell.get('current');
  if (running) {
    cell.set('current', fn(running));
  }
};

const changePull = (
  component: string,
  fn: (
    pull: PullProgress & Readonly<{ startedAt: number }>,
  ) => PullProgress & Readonly<{ startedAt: number }>,
): void =>
  change(running => {
    const pull = running.pulls.get(component);
    return pull
      ? {
          ...running,
          pulls: new Map([...running.pulls, [component, fn(pull)]]),
        }
      : running;
  });

export const beginUpdate = (
  targets: ReadonlyArray<string>,
  now: number = Date.now(),
): void => {
  cell.set('current', {
    targets,
    step: 'Preparing',
    startedAt: now,
    pulls: new Map(),
  });
};

export const setUpdateStep = (step: UpdateStep): void =>
  change(running => ({ ...running, step }));

export const isTrackingUpdate = (): boolean => cell.has('current');

export const endUpdate = (): void => {
  cell.delete('current');
};

// A pull outside an update (none running) is not tracked
export const startPull = (
  component: string,
  image: string,
  now: number = Date.now(),
): void =>
  change(running => ({
    ...running,
    pulls: new Map([
      ...running.pulls,
      [
        component,
        {
          component,
          image,
          phase: 'Pulling',
          since: iso(now),
          startedAt: now,
          detailed: false,
          ...NO_BYTES,
        },
      ],
    ]),
  }));

export const reportPullBytes = (component: string, bytes: PullBytes): void =>
  changePull(component, pull => ({ ...pull, ...bytes, detailed: true }));

export const notePull = (component: string, message: string): void =>
  changePull(component, pull => ({ ...pull, message }));

export const finishPull = (
  component: string,
  outcome: Readonly<
    { ok: true; sizeBytes?: number } | { ok: false; error: string }
  >,
  now: number = Date.now(),
): void =>
  changePull(component, pull => ({
    ...pull,
    phase: outcome.ok ? 'Pulled' : 'Failed',
    since: iso(now),
    durationMs: now - pull.startedAt,
    ...(outcome.ok
      ? {
          ...(outcome.sizeBytes !== undefined && {
            sizeBytes: outcome.sizeBytes,
          }),
          // Every layer is on the host now, whatever the last event said
          ...(pull.detailed && {
            downloadedBytes: pull.totalBytes,
            layersDone: pull.layersTotal,
          }),
        }
      : { message: outcome.error }),
  }));

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

export const formatBytes = (bytes: number): string => {
  const exponent = Math.min(
    UNITS.length - 1,
    bytes > 0 ? Math.floor(Math.log10(bytes) / 3) : 0,
  );
  const value = bytes / 1000 ** exponent;
  const digits = exponent === 0 || value >= 100 ? 0 : Number(value < 10) + 1;
  return `${value.toFixed(digits)} ${UNITS[exponent]}`;
};

export const formatDuration = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes > 0
    ? `${minutes}m${String(seconds % 60).padStart(2, '0')}s`
    : `${seconds}s`;
};

const bytesPart = (pull: PullProgress): string => {
  if (!pull.detailed || pull.downloadedBytes === 0) {
    return '';
  }
  // Not every layer has a size yet: what has come so far, no percentage
  if (pull.totalBytes === 0) {
    return `: ${formatBytes(pull.downloadedBytes)} so far, ${pull.layersDone} of ${pull.layersTotal} layers`;
  }
  const percent = Math.floor((pull.downloadedBytes / pull.totalBytes) * 100);
  return `: ${formatBytes(pull.downloadedBytes)} of ${formatBytes(pull.totalBytes)} (${percent}%), ${pull.layersDone} of ${pull.layersTotal} layers`;
};

/** One line for the UI, e.g. "Pulling molo17/x:1: 812 MB of 1.71 GB (47%), 9 of 14 layers, for 1m02s". */
export const pullSummary = (
  pull: PullProgress & Readonly<{ startedAt?: number }>,
  now: number = Date.now(),
): string => {
  switch (pull.phase) {
    case 'Pulling': {
      const elapsed = now - (pull.startedAt ?? Date.parse(pull.since));
      return `Pulling ${pull.image}${bytesPart(pull)}, for ${formatDuration(elapsed)}`;
    }
    case 'Pulled': {
      const size =
        pull.sizeBytes === undefined ? '' : ` (${formatBytes(pull.sizeBytes)})`;
      return `Pulled ${pull.image}${size} in ${formatDuration(pull.durationMs ?? 0)}`;
    }
    default:
      return `Pull of ${pull.image} failed: ${pull.message ?? 'unknown error'}`;
  }
};

const STEP_MESSAGES: Readonly<Record<UpdateStep, string>> = {
  Preparing: 'Checking the versions to install',
  Draining: 'Putting the running pipelines in maintenance mode',
  Updating: 'Pulling the new images and recreating the services',
  Finishing: 'Checking the services after the update',
};

const shown = (
  running: Running,
): (PullProgress & Readonly<{ startedAt: number }>) | undefined => {
  const pulls = [...running.pulls.values()];
  return (
    running.pulls.get(CORE_HUB()) ??
    pulls.find(p => p.phase === 'Pulling') ??
    pulls.at(-1)
  );
};

export const getUpdateProgress = (
  now: number = Date.now(),
): UpdateProgressView | undefined => {
  const running = cell.get('current');
  if (!running) {
    return undefined;
  }
  const view = ({
    startedAt,
    ...pull
  }: PullProgress & Readonly<{ startedAt: number }>) => ({
    ...pull,
    summary: pullSummary({ ...pull, startedAt }, now),
  });
  const pulls = [...running.pulls.values()].sort(
    (a, b) =>
      Number(b.component === CORE_HUB()) - Number(a.component === CORE_HUB()),
  );
  const current = shown(running);
  const active = pulls.filter(p => p.phase === 'Pulling').map(view);

  return {
    targets: running.targets,
    step: running.step,
    startedAt: iso(running.startedAt),
    message:
      running.step === 'Updating' && active.length > 0
        ? active.map(p => p.summary).join('; ')
        : STEP_MESSAGES[running.step],
    pulls: pulls.map(view),
    ...(current && { pull: view(current) }),
  };
};
