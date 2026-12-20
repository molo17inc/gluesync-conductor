import { access, constants, readdir, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type Docker from 'dockerode';
import type { Logger } from 'pino';

import {
  STACK_TARGET_LINUX,
  STACK_TARGET_WINDOWS,
} from '../addStackMountToCoreHub/addStackMountToCoreHub';
import listStackServices from '../swarm/listStackServices/listStackServices';
import scaleService from '../swarm/scaleService/scaleService';
import updateServiceImage from '../swarm/updateServiceImage/updateServiceImage';
import waitForServiceConverged from '../swarm/waitForServiceConverged/waitForServiceConverged';
import waitForServiceStopped from '../swarm/waitForServiceStopped/waitForServiceStopped';
import type { Orchestrator } from '../orchestrator/getOrchestrator/getOrchestrator.model';
import { getLogger } from '../../utils/logger';
import {
  CLI_EXIT_CODES,
  GS_RESTORE_JSON_SENTINEL,
  RECOVERY_KEY_MOUNT_LINUX,
  RECOVERY_KEY_MOUNT_WINDOWS,
  type CliRestoreReport,
  type RestorePhase,
} from './backupRestore.model';
import {
  enterRestoreBlocking,
  exitRestoreBlocking,
  updateRestoreBlockingPhase,
} from './restoreBlocker';
import type { RestoreLockManager } from './restoreLock';
import { redactSensitiveText } from './supervisorClient';

export type KeyFileValidationResult = Readonly<{
  ready: boolean;
  reason?: string;
}>;

/**
 * Validates that the host-local recovery key file exists, is a non-empty
 * regular file, and on Linux has no group/world permission bits (`0600`/`0400`).
 * Never reads or logs the key contents.
 */
export const validateRecoveryKeyFile = async (
  keyFilePath: string,
  isWindows: boolean,
): Promise<KeyFileValidationResult> => {
  if (!keyFilePath || keyFilePath.trim().length === 0) {
    return { ready: false, reason: 'Recovery key file path is not configured' };
  }
  try {
    const info = await stat(keyFilePath);
    if (!info.isFile()) {
      return {
        ready: false,
        reason: 'Recovery key path is not a regular file',
      };
    }
    if (info.size <= 0) {
      return { ready: false, reason: 'Recovery key file is empty' };
    }
    await access(keyFilePath, constants.R_OK);
    if (!isWindows) {
      // eslint-disable-next-line no-bitwise -- POSIX permission mask check
      const worldOrGroupBits = info.mode & 0o077;
      if (worldOrGroupBits !== 0) {
        return {
          ready: false,
          reason:
            'Recovery key file permissions are too permissive; expected 0600 or 0400 on Linux',
        };
      }
    }
    return { ready: true };
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return {
      ready: false,
      reason:
        code === 'ENOENT'
          ? 'Recovery key file does not exist'
          : `Recovery key file is not accessible: ${code ?? 'unknown error'}`,
    };
  }
};

export type BuildRestoreCmdParams = Readonly<{
  downloadUrl: string;
  isWindows: boolean;
  recoveryKeyMountPath?: string;
  expectedKeyId?: string | null;
  expectedSiteId?: string | null;
  minCreatedAt?: string | null;
  expectedVersion?: string | null;
  failOnStackError?: boolean;
  jsonOutPath?: string | null;
  resetOneglue?: boolean;
}>;

/**
 * Builds the ephemeral Core Hub restore container `Cmd`.
 *
 * On Linux, keeps `./entrypoint.sh` as `Cmd[0]` because Core Hub's Linux
 * `Dockerfile` `ENTRYPOINT` is `./startup-entrypoint.sh` which execs via
 * `setpriv -- "$@"`.
 * On Windows, `Dockerfile.windows.nanoserver` already has `ENTRYPOINT`
 * `["pwsh", ..., "-File", "./startup-entrypoint.ps1"]`, which detects
 * `--restore-backup` in `$args` and forwards `$args` verbatim to `java -jar`,
 * so no script prefix is prepended.
 * Always passes `--recovery-key-file` (never Env) and omits `--reset-oneglue`
 * on normal in-place restores.
 */
export const buildRestoreCmd = (
  params: BuildRestoreCmdParams,
): readonly string[] => {
  const keyMount =
    params.recoveryKeyMountPath ??
    (params.isWindows ? RECOVERY_KEY_MOUNT_WINDOWS : RECOVERY_KEY_MOUNT_LINUX);

  const prefix: readonly string[] = params.isWindows ? [] : ['./entrypoint.sh'];

  const baseArgs: readonly string[] = [
    ...prefix,
    '--restore-backup',
    params.downloadUrl,
    '--recovery-key-file',
    keyMount,
    '--force',
    '--core-hub-stopped',
    '--json',
  ];

  const optionalArgs: readonly string[] = [
    ...(params.expectedKeyId
      ? ['--expected-key-id', params.expectedKeyId]
      : []),
    ...(params.expectedSiteId
      ? ['--expected-site-id', params.expectedSiteId]
      : []),
    ...(params.minCreatedAt ? ['--min-created-at', params.minCreatedAt] : []),
    ...(params.expectedVersion
      ? ['--expected-version', params.expectedVersion]
      : []),
    ...(params.failOnStackError ? ['--fail-on-stack-error'] : []),
    ...(params.jsonOutPath ? ['--json-out', params.jsonOutPath] : []),
    ...(params.resetOneglue ? ['--reset-oneglue'] : []),
  ];

  return [...baseArgs, ...optionalArgs];
};

const PRESERVED_ENV_PREFIXES: readonly string[] = [
  'DATA_DIR=',
  'COMMONS_CONFIG_DIR=',
  'GLUESYNC_STACK_DIR=',
  'HTTP_PROXY=',
  'HTTPS_PROXY=',
  'NO_PROXY=',
  'http_proxy=',
  'https_proxy=',
  'no_proxy=',
  'TZ=',
  'JAVA_OPTS=',
  'SSL_CERT_FILE=',
  'NODE_EXTRA_CA_CERTS=',
];

/**
 * Builds the ephemeral container `Env` array from Core Hub's runtime env.
 * Explicitly strips any `GS_RESTORE_RECOVERY_KEY` entry so the plaintext
 * recovery key is never placed in Docker `Config.Env` or `config.v2.json`.
 */
export const buildRestoreEnv = (
  coreHubEnv: readonly string[] = [],
  isWindows = false,
): readonly string[] => {
  const filtered = coreHubEnv.filter(entry => {
    const upper = entry.toUpperCase();
    if (upper.startsWith('GS_RESTORE_RECOVERY_KEY=')) {
      return false;
    }
    return PRESERVED_ENV_PREFIXES.some(prefix => entry.startsWith(prefix));
  });

  const hasStackDir = filtered.some(entry =>
    entry.startsWith('GLUESYNC_STACK_DIR='),
  );
  if (hasStackDir) {
    return filtered;
  }

  const stackTarget = isWindows ? STACK_TARGET_WINDOWS : STACK_TARGET_LINUX;
  return [...filtered, `GLUESYNC_STACK_DIR=${stackTarget}`];
};

/**
 * Strips Docker multiplexed stream 8-byte frame headers when logs come from
 * Dockerode `container.logs()` on a non-TTY container.
 */
export const decodeDockerLogPayload = (payload: Buffer | string): string => {
  if (typeof payload === 'string') {
    return payload;
  }
  if (payload.length < 8) {
    return payload.toString('utf8');
  }
  // Check if buffer looks like Docker multiplexed frames:
  // byte 0 is 0|1|2, bytes 1..3 are 0x00, bytes 4..7 are big-endian frame length
  const firstType = payload[0];
  const looksMultiplexed =
    (firstType === 0 || firstType === 1 || firstType === 2) &&
    payload[1] === 0 &&
    payload[2] === 0 &&
    payload[3] === 0;

  if (!looksMultiplexed) {
    return payload.toString('utf8');
  }

  /* eslint-disable functional/no-let, functional/no-loop-statements, functional/immutable-data -- frame cursor over Buffer */
  const chunks: string[] = [];
  let offset = 0;
  while (offset + 8 <= payload.length) {
    const streamType = payload[offset];
    if (
      (streamType !== 0 && streamType !== 1 && streamType !== 2) ||
      payload[offset + 1] !== 0 ||
      payload[offset + 2] !== 0 ||
      payload[offset + 3] !== 0
    ) {
      return payload.toString('utf8');
    }
    const frameLen = payload.readUInt32BE(offset + 4);
    offset += 8;
    const end = Math.min(offset + frameLen, payload.length);
    chunks.push(payload.subarray(offset, end).toString('utf8'));
    offset = end;
  }
  /* eslint-enable functional/no-let, functional/no-loop-statements, functional/immutable-data */

  return chunks.join('');
};

const errorCodeFromExitCode = (exitCode: number): string | null => {
  switch (exitCode) {
    case CLI_EXIT_CODES.EXIT_OK:
      return null;
    case CLI_EXIT_CODES.EXIT_BAD_KEY:
      return 'BAD_KEY';
    case CLI_EXIT_CODES.EXIT_INCOMPATIBLE:
      return 'INCOMPATIBLE';
    case CLI_EXIT_CODES.EXIT_CORRUPT_BUNDLE:
      return 'CORRUPT_BUNDLE';
    case CLI_EXIT_CODES.EXIT_TARGET_BUSY:
      return 'TARGET_BUSY';
    case CLI_EXIT_CODES.EXIT_USAGE:
      return 'USAGE';
    default:
      return 'FAILURE';
  }
};

/**
 * Parses the `GS_RESTORE_JSON:<json>` single-line sentinel from container
 * stdout/logs. Falls back to a structured report derived from `exitCode` if
 * the sentinel is absent.
 */
export const parseRestoreJsonFromLogs = (
  rawLogs: Buffer | string,
  exitCode: number,
): CliRestoreReport => {
  const text = decodeDockerLogPayload(rawLogs);
  const lines = text.split(/\r?\n/);
  const sentinelLine = [...lines]
    .reverse()
    .find(line => line.includes(GS_RESTORE_JSON_SENTINEL));

  if (sentinelLine) {
    const idx = sentinelLine.indexOf(GS_RESTORE_JSON_SENTINEL);
    const jsonPart = sentinelLine
      .slice(idx + GS_RESTORE_JSON_SENTINEL.length)
      .trim();
    try {
      const parsed = JSON.parse(jsonPart) as Partial<CliRestoreReport>;
      return {
        ok: Boolean(parsed.ok) && exitCode === CLI_EXIT_CODES.EXIT_OK,
        mode: typeof parsed.mode === 'string' ? parsed.mode : 'restore',
        exitCode:
          typeof parsed.exitCode === 'number' ? parsed.exitCode : exitCode,
        errorCode: parsed.errorCode ?? errorCodeFromExitCode(exitCode),
        errorMessage: parsed.errorMessage
          ? redactSensitiveText(parsed.errorMessage)
          : null,
        backupSiteId: parsed.backupSiteId ?? null,
        backupCoreHubVersion: parsed.backupCoreHubVersion ?? null,
        backupCreatedAt: parsed.backupCreatedAt ?? null,
        schemaVersions: parsed.schemaVersions ?? {},
        filesPlaced:
          typeof parsed.filesPlaced === 'number' ? parsed.filesPlaced : 0,
        asideDirectory: parsed.asideDirectory ?? null,
        chronosRestored: Boolean(parsed.chronosRestored),
        stackErrors: Array.isArray(parsed.stackErrors)
          ? parsed.stackErrors.map(String)
          : [],
        resync: Array.isArray(parsed.resync) ? parsed.resync : [],
        warnings: Array.isArray(parsed.warnings)
          ? parsed.warnings.map(String)
          : [],
      };
    } catch {
      // Fall through to structured fallback report
    }
  }

  return {
    ok: exitCode === CLI_EXIT_CODES.EXIT_OK,
    mode: 'restore',
    exitCode,
    errorCode: errorCodeFromExitCode(exitCode),
    errorMessage:
      exitCode === CLI_EXIT_CODES.EXIT_OK
        ? null
        : redactSensitiveText(
            `Restore container exited with code ${exitCode} without GS_RESTORE_JSON sentinel`,
          ),
    schemaVersions: {},
    filesPlaced: 0,
    asideDirectory: null,
    chronosRestored: false,
    stackErrors: [],
    resync: [],
    warnings: [],
  };
};

const isAsideDirectoryName = (name: string): boolean => {
  const lower = name.toLowerCase();
  return (
    lower.startsWith('backup-restore-aside-') ||
    lower.startsWith('restore-aside-') ||
    lower.includes('.aside-')
  );
};

/**
 * Prunes older `asideDirectory` snapshots created by `BackupRestorer.kt`,
 * keeping the `keepCount` most recent directories (default 2).
 */
export const pruneAsideDirectories = async (
  baseDir: string,
  keepCount = 2,
  logger: Pick<Logger, 'info' | 'warn'> = getLogger(),
): Promise<readonly string[]> => {
  const safeKeep = Math.max(0, Math.floor(keepCount));
  try {
    const entries = await readdir(baseDir, { withFileTypes: true });
    const asideDirs = entries.filter(
      entry => entry.isDirectory() && isAsideDirectoryName(entry.name),
    );
    if (asideDirs.length <= safeKeep) {
      return [];
    }

    const withStats = await Promise.all(
      asideDirs.map(async entry => {
        const fullPath = join(baseDir, entry.name);
        const info = await stat(fullPath).catch(() => null);
        return {
          fullPath,
          name: entry.name,
          mtimeMs: info?.mtimeMs ?? 0,
        };
      }),
    );

    const sorted = [...withStats].sort(
      (a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name),
    );
    const toRemove = sorted.slice(safeKeep);

    const removed = await Promise.all(
      toRemove.map(async item => {
        try {
          await rm(item.fullPath, { recursive: true, force: true });
          logger.info(
            { asideDirectory: item.fullPath },
            '[backup-restore] pruned old asideDirectory snapshot',
          );
          return item.fullPath;
        } catch (error) {
          logger.warn(
            { error, asideDirectory: item.fullPath },
            '[backup-restore] failed to prune old asideDirectory snapshot',
          );
          return null;
        }
      }),
    );

    return removed.filter((p): p is string => p !== null);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn(
        { error, baseDir },
        '[backup-restore] failed to scan for old asideDirectory snapshots',
      );
    }
    return [];
  }
};

// eslint-disable-next-line functional/no-mixed-types -- config next to lifecycle callbacks
export type ExecuteRestoreParams = Readonly<{
  runId: string;
  downloadUrl: string;
  recoveryKeyFile: string;
  isWindows: boolean;
  expectedKeyId?: string | null;
  expectedSiteId?: string | null;
  minCreatedAt?: string | null;
  expectedVersion?: string | null;
  restoreChronos?: boolean;
  failOnStackError?: boolean;
  overrideImage?: string | null;
  keepAsideCopies?: number;
  containerTimeoutMs?: number;
  stabilityWindowMs?: number;
  sharedVolumeDriverVerified?: boolean;
  onPhaseChange?: (phase: RestorePhase) => void;
  drainPipelines?: () => Promise<void>;
}>;

export type ExecuteRestoreResult = Readonly<{
  report: CliRestoreReport;
  durationMs: number;
  prunedAsideDirectories: readonly string[];
}>;

const sleep = (ms: number): Promise<void> =>
  new Promise(resolve => {
    setTimeout(resolve, ms);
  });

const isCoreHubContainer = (info: Readonly<Docker.ContainerInfo>): boolean => {
  const type = info.Labels?.['com.molo17.conductor.type'];
  if (type === 'core-hub') {
    return true;
  }
  return info.Names.some(name => /core-?hub/i.test(name));
};

const isChronosContainer = (info: Readonly<Docker.ContainerInfo>): boolean => {
  const type = info.Labels?.['com.molo17.conductor.type'];
  if (type === 'chronos') {
    return true;
  }
  return (
    (type === 'module' || !type) &&
    (info.Names.some(name => /chronos/i.test(name)) ||
      /chronos/i.test(info.Image))
  );
};

const bindsFromInspect = (
  inspect: Readonly<Docker.ContainerInspectInfo>,
): readonly string[] => {
  const hostBinds = inspect.HostConfig?.Binds ?? [];
  if (hostBinds.length > 0) {
    return hostBinds;
  }
  const mounts = inspect.Mounts ?? [];
  return mounts
    .filter(m => Boolean(m.Source) && Boolean(m.Destination))
    .map(m => `${m.Source}:${m.Destination}${m.RW === false ? ':ro' : ''}`);
};

const waitWithTimeout = async <T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> => {
  const timerCell = new Map<'id', ReturnType<typeof setTimeout> | null>([
    ['id', null],
  ]);
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timerCell.set('id', timer);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    const id = timerCell.get('id');
    if (id) {
      clearTimeout(id);
    }
  }
};

/**
 * Executes an offline Database Vault restore on Docker or Podman via Dockerode.
 *
 * Acquires `.restore-lock.json` + dedicated `restoreBlocker` (never
 * `apiBlockerAsUpdating`), optionally drains pipelines if Core Hub is healthy,
 * stops Core Hub & Chronos, runs an ephemeral restore container with the
 * recovery key bind-mounted read-only (never in Env), parses `GS_RESTORE_JSON:`,
 * always cleans up the ephemeral container in `finally {}`, restarts Core Hub
 * & Chronos, checks stability, and prunes old `asideDirectory` copies.
 */
const beginRestoreSession = async (
  lockManager: RestoreLockManager,
  params: ExecuteRestoreParams,
): Promise<Readonly<{ setPhase: (phase: RestorePhase) => Promise<void> }>> => {
  const keyCheck = await validateRecoveryKeyFile(
    params.recoveryKeyFile,
    params.isWindows,
  );
  if (!keyCheck.ready) {
    throw new Error(
      `Recovery key file validation failed: ${keyCheck.reason ?? 'unknown'}`,
    );
  }

  const setPhase = async (phase: RestorePhase): Promise<void> => {
    updateRestoreBlockingPhase(phase);
    params.onPhaseChange?.(phase);
    await lockManager.update({ phase }).catch(() => undefined);
  };

  const lock = await lockManager.acquire({
    runId: params.runId,
    phase: 'claiming',
  });
  enterRestoreBlocking({
    runId: lock.runId,
    phase: lock.phase,
    startedAt: lock.startedAt,
  });

  return { setPhase };
};

const buildCmdForParams = (
  params: ExecuteRestoreParams,
  keyMountTarget: string,
): readonly string[] =>
  buildRestoreCmd({
    downloadUrl: params.downloadUrl,
    isWindows: params.isWindows,
    recoveryKeyMountPath: keyMountTarget,
    expectedKeyId: params.expectedKeyId,
    expectedSiteId: params.expectedSiteId,
    minCreatedAt: params.minCreatedAt,
    expectedVersion: params.expectedVersion,
    failOnStackError: params.failOnStackError,
  });

export const runContainerRestore = async (
  docker: Readonly<Docker>,
  lockManager: RestoreLockManager,
  params: ExecuteRestoreParams,
  logger: Pick<Logger, 'info' | 'warn' | 'error'> = getLogger(),
): Promise<ExecuteRestoreResult> => {
  const startedAtMs = Date.now();
  const { setPhase } = await beginRestoreSession(lockManager, params);

  const ephemeralContainerIdCell = new Map<'id', string | null>([['id', null]]);
  const stoppedContainersCell = new Map<'list', readonly string[]>([
    ['list', []],
  ]);

  try {
    const allContainers = await docker.listContainers({ all: true });
    const coreHubInfo = allContainers.find(isCoreHubContainer);
    if (!coreHubInfo) {
      throw new Error('Core Hub container not found');
    }
    const chronosInfo =
      params.restoreChronos === false
        ? undefined
        : allContainers.find(isChronosContainer);

    const coreHubContainer = docker.getContainer(coreHubInfo.Id);
    const coreHubInspect = await coreHubContainer.inspect();
    const coreHubWasRunning = Boolean(coreHubInspect.State?.Running);

    if (coreHubWasRunning && params.drainPipelines) {
      await setPhase('draining');
      await params.drainPipelines().catch((error: unknown) => {
        logger.warn(
          { error },
          '[backup-restore] pipeline drain before restore failed; continuing offline stop',
        );
      });
    }

    await setPhase('stopping');
    const containersToStop: readonly Docker.ContainerInfo[] = [
      ...(chronosInfo ? [chronosInfo] : []),
      coreHubInfo,
    ];
    await Promise.all(
      containersToStop.map(async info => {
        const container = docker.getContainer(info.Id);
        const inspected = await container.inspect();
        if (inspected.State?.Running) {
          await container.stop({ t: 30 });
        }
      }),
    );
    stoppedContainersCell.set(
      'list',
      containersToStop.map(c => c.Id),
    );

    await setPhase('restoring');
    const image =
      params.overrideImage?.trim() ||
      coreHubInspect.Config?.Image ||
      coreHubInfo.Image;
    const keyMountTarget = params.isWindows
      ? RECOVERY_KEY_MOUNT_WINDOWS
      : RECOVERY_KEY_MOUNT_LINUX;
    const keyBind = `${params.recoveryKeyFile}:${keyMountTarget}:ro`;
    const coreHubBinds = bindsFromInspect(coreHubInspect);
    const binds = [...coreHubBinds, keyBind];
    const env = buildRestoreEnv(
      coreHubInspect.Config?.Env ?? [],
      params.isWindows,
    );
    const cmd = buildCmdForParams(params, keyMountTarget);

    const ephemeral = await docker.createContainer({
      name: `gluesync-vault-restore-${params.runId.replaceAll(/[^A-Za-z0-9_.-]/g, '').slice(0, 32)}`,
      Image: image,
      Cmd: [...cmd],
      Env: [...env],
      HostConfig: {
        Binds: binds,
        AutoRemove: false,
      },
      Labels: {
        'com.molo17.conductor.restore-run': params.runId,
      },
    });
    ephemeralContainerIdCell.set('id', ephemeral.id);
    await lockManager.update({ containerId: ephemeral.id });

    const timeoutMs = params.containerTimeoutMs ?? 900_000;
    const report = await (async (): Promise<CliRestoreReport> => {
      try {
        await ephemeral.start();
        const waitResult = await waitWithTimeout(
          ephemeral.wait() as Promise<{ StatusCode?: number }>,
          timeoutMs,
          'Ephemeral restore container',
        );
        const exitCode =
          typeof waitResult?.StatusCode === 'number'
            ? waitResult.StatusCode
            : CLI_EXIT_CODES.EXIT_FAILURE;
        const rawLogs = (await ephemeral.logs({
          stdout: true,
          stderr: true,
          follow: false,
        })) as Buffer | string;
        return parseRestoreJsonFromLogs(rawLogs, exitCode);
      } finally {
        const id = ephemeralContainerIdCell.get('id');
        if (id) {
          await docker
            .getContainer(id)
            .remove({ force: true })
            .catch((error: unknown) => {
              logger.warn(
                { error, containerId: id },
                '[backup-restore] failed to remove ephemeral restore container',
              );
            });
          ephemeralContainerIdCell.set('id', null);
          await lockManager
            .update({ containerId: null })
            .catch(() => undefined);
        }
      }
    })();

    await setPhase('starting');
    // Start Core Hub first, then Chronos
    await coreHubContainer.start();
    if (chronosInfo) {
      await docker
        .getContainer(chronosInfo.Id)
        .start()
        .catch((error: unknown) => {
          logger.warn(
            { error, containerId: chronosInfo.Id },
            '[backup-restore] failed to restart Chronos after restore',
          );
        });
    }

    await setPhase('verifying');
    const stabilityMs = params.stabilityWindowMs ?? 0;
    if (stabilityMs > 0) {
      await sleep(stabilityMs);
      const postInspect = await coreHubContainer.inspect();
      if (!postInspect.State?.Running) {
        throw new Error(
          `Core Hub is not running after stability window (${stabilityMs}ms)`,
        );
      }
    }

    const prunedAsideDirectories = report.asideDirectory
      ? await pruneAsideDirectories(
          dirname(report.asideDirectory),
          params.keepAsideCopies ?? 2,
          logger,
        )
      : [];

    return {
      report,
      durationMs: Date.now() - startedAtMs,
      prunedAsideDirectories,
    };
  } catch (error) {
    // Best-effort restart of stopped containers if restore aborted before restart
    const stopped = stoppedContainersCell.get('list') ?? [];
    await Promise.all(
      stopped.map(async id => {
        try {
          const c = docker.getContainer(id);
          const inspected = await c.inspect();
          if (!inspected.State?.Running) {
            await c.start();
          }
        } catch {
          // ignore best-effort recovery error
        }
      }),
    );
    throw error;
  } finally {
    exitRestoreBlocking();
    await lockManager.release(params.runId).catch(() => undefined);
  }
};

type SwarmTask = Readonly<{
  ID?: string;
  NodeID?: string;
  Status?: Readonly<{
    State?: string;
    ContainerStatus?: Readonly<{ ExitCode?: number }>;
    Err?: string;
  }>;
}>;

const TERMINAL_SWARM_STATES: ReadonlySet<string> = new Set([
  'complete',
  'failed',
  'rejected',
  'shutdown',
  'orphaned',
  'remove',
]);

/**
 * Executes an offline Database Vault restore in `conductor-swarm` mode.
 *
 * Manager-local Dockerode cannot mount a worker-node volume directly, so this
 * scales Core Hub and Chronos services to 0, launches a one-shot Swarm service
 * (`RestartPolicy: none`) pinned to Core Hub's node via `node.id == <nodeId>`
 * (or verified shared volume driver), parses `GS_RESTORE_JSON:` from service
 * logs, always removes the one-shot service in `finally {}`, and scales Core
 * Hub & Chronos back up.
 */
export const runSwarmRestore = async (
  docker: Readonly<Docker>,
  orchestrator: Extract<Orchestrator, { mode: 'swarm' }>,
  lockManager: RestoreLockManager,
  params: ExecuteRestoreParams,
  logger: Pick<Logger, 'info' | 'warn' | 'error'> = getLogger(),
): Promise<ExecuteRestoreResult> => {
  const startedAtMs = Date.now();
  const { setPhase } = await beginRestoreSession(lockManager, params);

  const swarmServiceIdCell = new Map<'id', string | null>([['id', null]]);

  try {
    const services = await listStackServices(docker, orchestrator.namespace);
    const coreHubService = services.find(
      s =>
        s.labels['com.molo17.conductor.type'] === 'core-hub' ||
        s.containerLabels['com.molo17.conductor.type'] === 'core-hub' ||
        /core-?hub/i.test(s.id) ||
        /core-?hub/i.test(s.name),
    );
    if (!coreHubService) {
      throw new Error(
        `Core Hub Swarm service not found in stack ${orchestrator.namespace}`,
      );
    }
    const chronosService =
      params.restoreChronos === false
        ? undefined
        : services.find(
            s =>
              s.labels['com.molo17.conductor.type'] === 'chronos' ||
              /chronos/i.test(s.id) ||
              /chronos/i.test(s.name),
          );

    const coreHubRaw = await docker.getService(coreHubService.name).inspect();
    const coreHubTasks = (await docker.listTasks({
      filters: { service: [coreHubService.name] },
    })) as readonly SwarmTask[];
    const coreHubNodeId =
      coreHubTasks.find(t => t.Status?.State === 'running' && t.NodeID)
        ?.NodeID ?? coreHubTasks.find(t => Boolean(t.NodeID))?.NodeID;

    if (!coreHubNodeId && !params.sharedVolumeDriverVerified) {
      throw new Error(
        'Cannot determine Core Hub Swarm node for node-pinned restore service and sharedVolumeDriverVerified is false',
      );
    }

    if (params.drainPipelines) {
      await setPhase('draining');
      await params.drainPipelines().catch((error: unknown) => {
        logger.warn(
          { error },
          '[backup-restore] Swarm pipeline drain failed; continuing scale-to-0',
        );
      });
    }

    await setPhase('stopping');
    const coreHubBefore = await scaleService(docker, coreHubService.name, 0);
    const chronosBefore = chronosService
      ? await scaleService(docker, chronosService.name, 0)
      : null;

    await waitForServiceStopped(docker, coreHubService.name);
    if (chronosService) {
      await waitForServiceStopped(docker, chronosService.name);
    }

    await setPhase('restoring');
    const containerSpec = coreHubRaw.Spec?.TaskTemplate?.ContainerSpec;
    const image =
      params.overrideImage?.trim() ||
      containerSpec?.Image ||
      coreHubService.image;
    const keyMountTarget = params.isWindows
      ? RECOVERY_KEY_MOUNT_WINDOWS
      : RECOVERY_KEY_MOUNT_LINUX;
    const existingMounts = containerSpec?.Mounts ?? [];
    const mounts = [
      ...existingMounts,
      {
        Type: 'bind' as const,
        Source: params.recoveryKeyFile,
        Target: keyMountTarget,
        ReadOnly: true,
      },
    ];
    const env = buildRestoreEnv(containerSpec?.Env ?? [], params.isWindows);
    const cmd = buildCmdForParams(params, keyMountTarget);

    const restoreServiceName = `${orchestrator.namespace}_vault-restore-${params.runId.replaceAll(/[^A-Za-z0-9_-]/g, '').slice(0, 24)}`;
    const constraints = coreHubNodeId
      ? [`node.id == ${coreHubNodeId}`]
      : undefined;

    const created = (await docker.createService({
      Name: restoreServiceName,
      Labels: {
        'com.docker.stack.namespace': orchestrator.namespace,
        'com.molo17.conductor.restore-run': params.runId,
      },
      TaskTemplate: {
        ContainerSpec: {
          Image: image,
          Args: [...cmd],
          Env: [...env],
          Mounts: mounts,
        },
        RestartPolicy: {
          Condition: 'none',
        },
        ...(constraints ? { Placement: { Constraints: constraints } } : {}),
      },
      Mode: {
        Replicated: { Replicas: 1 },
      },
    })) as unknown as { id?: string; ID?: string };

    const serviceId = created.id ?? created.ID ?? restoreServiceName;
    swarmServiceIdCell.set('id', serviceId);
    await lockManager.update({ swarmServiceId: serviceId });

    const timeoutMs = params.containerTimeoutMs ?? 900_000;
    const pollDeadline = Date.now() + timeoutMs;

    const pollUntilDone = async (): Promise<SwarmTask> => {
      const tasks = (await docker.listTasks({
        filters: { service: [restoreServiceName] },
      })) as readonly SwarmTask[];
      const finished = tasks.find(
        t => t.Status?.State && TERMINAL_SWARM_STATES.has(t.Status.State),
      );
      if (finished) {
        return finished;
      }
      if (Date.now() >= pollDeadline) {
        throw new Error(
          `Swarm restore service ${restoreServiceName} timed out after ${timeoutMs}ms`,
        );
      }
      await sleep(1_000);
      return pollUntilDone();
    };

    const report = await (async (): Promise<CliRestoreReport> => {
      try {
        const finalTask = await pollUntilDone();
        const exitCode =
          finalTask.Status?.ContainerStatus?.ExitCode ??
          (finalTask.Status?.State === 'complete'
            ? CLI_EXIT_CODES.EXIT_OK
            : CLI_EXIT_CODES.EXIT_FAILURE);
        const rawLogs = (await docker.getService(serviceId).logs({
          stdout: true,
          stderr: true,
          follow: false,
        })) as unknown as Buffer | string;
        return parseRestoreJsonFromLogs(rawLogs, exitCode);
      } finally {
        const id = swarmServiceIdCell.get('id');
        if (id) {
          await docker
            .getService(id)
            .remove()
            .catch((error: unknown) => {
              logger.warn(
                { error, swarmServiceId: id },
                '[backup-restore] failed to remove one-shot Swarm restore service',
              );
            });
          swarmServiceIdCell.set('id', null);
          await lockManager
            .update({ swarmServiceId: null })
            .catch(() => undefined);
        }
      }
    })();

    await setPhase('starting');
    if (params.overrideImage?.trim()) {
      await updateServiceImage(
        docker,
        coreHubService.name,
        params.overrideImage.trim(),
      );
    }
    await scaleService(
      docker,
      coreHubService.name,
      Math.max(1, coreHubBefore.replicas ?? 1),
    );
    if (chronosService && chronosBefore) {
      await scaleService(
        docker,
        chronosService.name,
        Math.max(1, chronosBefore.replicas ?? 1),
      );
    }

    await setPhase('verifying');
    await waitForServiceConverged(docker, coreHubService.name);

    return {
      report,
      durationMs: Date.now() - startedAtMs,
      prunedAsideDirectories: [],
    };
  } finally {
    exitRestoreBlocking();
    await lockManager.release(params.runId).catch(() => undefined);
  }
};
