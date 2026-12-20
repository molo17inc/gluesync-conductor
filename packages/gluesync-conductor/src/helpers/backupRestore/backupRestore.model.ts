import type { ManagedEnvironment } from '../containerRuntime/managedEnvironment';

export type SupervisorKind = ManagedEnvironment;

export type RestorePolicyMode = 'disabled' | 'approval_required' | 'auto';

export type RestoreRunStatus =
  | 'pending_approval'
  | 'approved'
  | 'claimed'
  | 'restoring'
  | 'verifying'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'expired';

export type RestorePhase =
  | 'idle'
  | 'claiming'
  | 'draining'
  | 'stopping'
  | 'restoring'
  | 'starting'
  | 'verifying'
  | 'reporting'
  | 'failed';

export const CLI_EXIT_CODES = {
  EXIT_OK: 0,
  EXIT_USAGE: 1,
  EXIT_FAILURE: 2,
  EXIT_BAD_KEY: 3,
  EXIT_INCOMPATIBLE: 4,
  EXIT_CORRUPT_BUNDLE: 5,
  EXIT_TARGET_BUSY: 6,
} as const;

export const GS_RESTORE_JSON_SENTINEL = 'GS_RESTORE_JSON:';

export const RECOVERY_KEY_MOUNT_LINUX = '/run/secrets/gs-recovery-key';
export const RECOVERY_KEY_MOUNT_WINDOWS = String.raw`C:\run\secrets\gs-recovery-key`;

export const RESTORE_LOCK_FILENAME = '.restore-lock.json';

export type ResyncPipeline = Readonly<{
  pipelineId?: string;
  entityName?: string;
  reason?: string;
  [key: string]: unknown;
}>;

export type CliRestoreReport = Readonly<{
  ok: boolean;
  mode: string;
  exitCode: number;
  errorCode?: string | null;
  errorMessage?: string | null;
  backupSiteId?: string | null;
  backupCoreHubVersion?: string | null;
  backupCreatedAt?: string | null;
  schemaVersions?: Readonly<Record<string, number>>;
  filesPlaced?: number;
  asideDirectory?: string | null;
  chronosRestored?: boolean;
  stackErrors?: readonly string[];
  resync?: readonly ResyncPipeline[];
  warnings?: readonly string[];
}>;

export type RestoreLockRecord = Readonly<{
  runId: string;
  pid: number;
  containerId: string | null;
  swarmServiceId: string | null;
  startedAt: string;
  phase: RestorePhase;
}>;

export type SupervisorCommand = Readonly<{
  runId: string;
  backupId: string;
  expectedKeyId?: string | null;
  expectedSiteId?: string | null;
  minCreatedAt?: string | null;
  expectedVersion?: string | null;
  restoreChronos?: boolean;
  failOnStackError?: boolean;
  overrideImage?: string | null;
}>;

export type ClaimRestoreResponse = Readonly<{
  runId: string;
  backupId: string;
  downloadUrl: string;
  expectedKeyId?: string | null;
  expectedSiteId?: string | null;
  minCreatedAt?: string | null;
  expectedVersion?: string | null;
  restoreChronos?: boolean;
  failOnStackError?: boolean;
  backupSizeBytes?: number | null;
}>;

export type AutoRestoreRequest = Readonly<{
  reason: string;
  restarts: number;
  lastExitCode: number | null;
  runningVersion?: string | null;
  freeDiskBytes?: number | null;
}>;

export type RollbackRestoreRequest = Readonly<{
  preUpgradeBackupId: string;
  updateRunId?: string | null;
}>;

export type HeartbeatPayload = Readonly<{
  supervisorKind: SupervisorKind;
  conductorVersion?: string | null;
  coreHubState: 'running' | 'stopped' | 'restarting' | 'missing' | 'unknown';
  chronosState: 'running' | 'stopped' | 'restarting' | 'missing' | 'unknown';
  exitCode: number | null;
  restarts: number;
  keyFileReady: boolean;
  freeDiskBytes: number | null;
  restorePhase: RestorePhase;
  activeRunId: string | null;
}>;

export type CompleteRestorePayload = Readonly<{
  status: 'succeeded' | 'failed';
  report: CliRestoreReport;
  durationMs: number;
  errorMessage?: string | null;
}>;

export type EnrollRequest = Readonly<{
  enrollmentToken: string;
  supervisorKind: SupervisorKind;
  conductorVersion?: string | null;
  hostname?: string | null;
}>;

export type EnrollResponse = Readonly<{
  supervisorId: string;
  supervisorToken: string;
  siteId: string;
}>;

export type CrashCategory =
  | 'startup_db'
  | 'oom_killed'
  | 'disk_full'
  | 'bad_license'
  | 'clean_exit'
  | 'unknown';

export type CrashClassification = Readonly<{
  eligible: boolean;
  category: CrashCategory;
  reason: string;
}>;

export type CircuitBreakerState = Readonly<{
  tripped: boolean;
  reason: string | null;
  trippedAt: string | null;
  lastAutoRestoreAt: string | null;
  attemptsIn24h: number;
}>;

export type LastRestoreSummary = Readonly<{
  runId: string;
  status: 'succeeded' | 'failed';
  completedAt: string;
  exitCode: number;
  errorCode: string | null;
  chronosRestored: boolean;
  stackErrorsCount: number;
  resyncCount: number;
}>;

export type BackupRestoreStatusSnapshot = Readonly<{
  enabled: boolean;
  enrolled: boolean;
  autoRestoreEnabled: boolean;
  phase: RestorePhase;
  lockActive: boolean;
  activeRunId: string | null;
  lockStartedAt: string | null;
  keyFileReady: boolean;
  circuitBreaker: CircuitBreakerState;
  lastRun: LastRestoreSummary | null;
}>;

export type BackupRestoreConfig = Readonly<{
  enabled: boolean;
  oneglueApiUrl: string;
  supervisorTokenFile: string;
  enrollmentTokenFile: string;
  recoveryKeyFile: string;
  pollMinMs: number;
  pollMaxMs: number;
  heartbeatIntervalMs: number;
  autoRestoreEnabled: boolean;
  minCrashRestarts: number;
  crashWindowSec: number;
  cooldownSec: number;
  maxAutoRestoresPer24h: number;
  keepAsideCopies: number;
  stabilityWindowMs: number;
  containerTimeoutMs: number;
  lockStaleMs: number;
  isWindows: boolean;
  rootPath: string;
}>;

const parsePositiveInt = (
  raw: string | undefined,
  fallback: number,
): number => {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return fallback;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const parseNonNegativeInt = (
  raw: string | undefined,
  fallback: number,
): number => {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return fallback;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

export const loadBackupRestoreConfig = (
  rootPath: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): BackupRestoreConfig => {
  const isWindows = env.IS_WINDOWS?.toLowerCase() === 'true';
  const defaultKeyFile = isWindows
    ? String.raw`C:\ProgramData\Gluesync\recovery.key`
    : '/etc/gluesync/recovery.key';
  const defaultTokenFile = isWindows
    ? String.raw`C:\ProgramData\Gluesync\supervisor.token`
    : '/etc/gluesync/supervisor.token';
  const defaultEnrollFile = isWindows
    ? String.raw`C:\ProgramData\Gluesync\enrollment.token`
    : '/etc/gluesync/enrollment.token';

  const pollMinMs = parsePositiveInt(env.BACKUP_RESTORE_POLL_MIN_MS, 15_000);
  const pollMaxMs = Math.max(
    pollMinMs,
    parsePositiveInt(env.BACKUP_RESTORE_POLL_MAX_MS, 30_000),
  );

  return {
    enabled: env.BACKUP_RESTORE_ENABLED?.toLowerCase() === 'true',
    oneglueApiUrl: (env.ONEGLUE_API_URL ?? '').trim().replace(/\/+$/, ''),
    supervisorTokenFile:
      env.ONEGLUE_SUPERVISOR_TOKEN_FILE?.trim() || defaultTokenFile,
    enrollmentTokenFile:
      env.ONEGLUE_ENROLLMENT_TOKEN_FILE?.trim() || defaultEnrollFile,
    recoveryKeyFile: env.GS_RESTORE_RECOVERY_KEY_FILE?.trim() || defaultKeyFile,
    pollMinMs,
    pollMaxMs,
    heartbeatIntervalMs: parsePositiveInt(
      env.BACKUP_RESTORE_HEARTBEAT_INTERVAL_MS,
      30_000,
    ),
    autoRestoreEnabled:
      env.BACKUP_RESTORE_AUTO_ENABLED?.toLowerCase() === 'true',
    minCrashRestarts: parsePositiveInt(
      env.BACKUP_RESTORE_MIN_CRASH_RESTARTS,
      5,
    ),
    crashWindowSec: parsePositiveInt(env.BACKUP_RESTORE_CRASH_WINDOW_SEC, 600),
    cooldownSec: parseNonNegativeInt(env.BACKUP_RESTORE_COOLDOWN_SEC, 21_600),
    maxAutoRestoresPer24h: parsePositiveInt(
      env.BACKUP_RESTORE_MAX_AUTO_PER_24H,
      1,
    ),
    keepAsideCopies: parseNonNegativeInt(
      env.BACKUP_RESTORE_KEEP_ASIDE_COPIES,
      2,
    ),
    stabilityWindowMs: parseNonNegativeInt(
      env.BACKUP_RESTORE_STABILITY_WINDOW_MS,
      30_000,
    ),
    containerTimeoutMs: parsePositiveInt(
      env.BACKUP_RESTORE_CONTAINER_TIMEOUT_MS,
      900_000,
    ),
    lockStaleMs: parsePositiveInt(env.BACKUP_RESTORE_LOCK_STALE_MS, 1_800_000),
    isWindows,
    rootPath,
  };
};
