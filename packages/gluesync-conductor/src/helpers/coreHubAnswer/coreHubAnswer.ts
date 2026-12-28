import https from 'node:https';

import axios from 'axios';

import { resolveCoreHubUrl } from '../../security/corehubIntrospect';
import { getLogger } from '../../utils/logger';
import { readComposeFile } from '../composeFile/readComposeFile/readComposeFile';
import describeFailure from '../describeFailure/describeFailure';
import { withTimeout } from '../dockerImageLookup/dockerImageLookup';
import {
  coreHubName,
  declaredValue,
  isDisasterRecoveryEnabled,
} from '../disasterRecovery/disasterRecovery';
import {
  DR_ROLE_STANDBY,
  readDisasterRecoveryRoleAt,
} from '../disasterRecoveryStandby/disasterRecoveryStandby';
import {
  AnswerMemory,
  CoreHubAnswer,
  CreateCoreHubProbe,
  LogSource,
  ReachableContainer,
} from './coreHubAnswer.model';

const LOG = '[update-verify]';
const DEFAULT_PORT = '1717';
// Short: the same loop also watches the container for a crash
const PROBE_TIMEOUT_MS = 3000;

// Only whether something answers is read, on the container's own address, and
// nothing is sent: the certificate names the service, often self-signed
const agent = new https.Agent({ rejectUnauthorized: false }); // NOSONAR

// UPDATE_VERIFY_CORE_HUB_ANSWER=false: Core Hub counts as good once it stayed
// up for the window, like every other service
const isEnabled = (): boolean =>
  process.env.UPDATE_VERIFY_CORE_HUB_ANSWER?.trim().toLowerCase() !== 'false';

type Settings = Readonly<{ port: string; pair: boolean }>;

// Never fails an update: a compose file that cannot be read now leaves the defaults
const readSettings = async (serviceId: string): Promise<Settings> => {
  try {
    const compose = await readComposeFile({ raw: true });
    const service = compose.services?.[serviceId];
    const port = service ? await declaredValue(service, 'GLUESYNC_PORT') : '';

    return {
      port: port.trim() || DEFAULT_PORT,
      pair: await isDisasterRecoveryEnabled(compose),
    };
  } catch (error) {
    getLogger().warn(
      { error: describeFailure(error) },
      `${LOG} could not read the Core Hub settings from the compose file, using the defaults`,
    );

    return { port: DEFAULT_PORT, pair: false };
  }
};

// Any answer counts, a redirect or a 401 too: an older Core Hub has no
// /health. Only a 5xx does not.
const serves = async (url: string): Promise<true> => {
  await axios.get(url, {
    timeout: PROBE_TIMEOUT_MS,
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    httpsAgent: agent,
    proxy: false,
    maxRedirects: 0,
    validateStatus: status => status < 500,
  });

  return true;
};

const isStandby = async (address: string): Promise<true> => {
  const role = await readDisasterRecoveryRoleAt(
    address,
    // HTTPS, then HTTP: together as long as the main port gets
    PROBE_TIMEOUT_MS / 2,
  );

  if (role !== DR_ROLE_STANDBY) {
    throw new Error(`the role is ${role || 'unknown'}`);
  }

  return true;
};

const anyOf = (attempts: ReadonlyArray<Promise<true>>): Promise<boolean> =>
  Promise.any(attempts).catch(() => false);

/**
 * Asks Core Hub itself whether it is up, for the check that follows its update.
 * undefined for any other service, and when UPDATE_VERIFY_CORE_HUB_ANSWER is
 * `false`. The probe never throws: a Core Hub that cannot be reached is `silent`.
 */
export const createCoreHubProbe: CreateCoreHubProbe = async serviceId => {
  if (serviceId !== coreHubName() || !isEnabled()) {
    return undefined;
  }

  const { port, pair } = await readSettings(serviceId);

  return async addresses => {
    const urls = addresses.flatMap(address => [
      `https://${address}:${port}/health`,
      `http://${address}:${port}/health`,
    ]);

    const [serving, standby] = await Promise.all([
      anyOf(urls.map(serves)),
      pair && anyOf(addresses.map(isStandby)),
    ]);

    if (serving) {
      return 'serving';
    }

    return standby ? 'standby' : 'silent';
  };
};

const configuredHost = (): ReadonlyArray<string> => {
  const url = resolveCoreHubUrl();

  return url && URL.canParse(url) ? [new URL(url).hostname] : [];
};

/**
 * Where a container answers: its own addresses, not its name. On Windows the
 * name still resolves to the replaced container until this Conductor restarts,
 * and another service may have taken that address. A container on the host's
 * network has none, and is reached where Core Hub is configured to be.
 */
export const containerAddresses = (
  container: ReachableContainer,
): ReadonlyArray<string> =>
  container.HostConfig?.NetworkMode === 'host'
    ? configuredHost()
    : Object.values(container.NetworkSettings?.Networks ?? {})
        .map(network => network.IPAddress ?? '')
        .filter(Boolean);

/**
 * Keeps the last answer. `serving` is final, the database stays migrated
 * whatever happens to Core Hub next, and one `silent` does not undo a `standby`.
 */
export const createAnswerMemory = (): AnswerMemory => {
  const heard = new Map<'answer', CoreHubAnswer>();

  return {
    ask: async probe => {
      if (heard.get('answer') === 'serving') {
        return;
      }

      const answer = await probe();

      if (answer !== 'silent' || !heard.has('answer')) {
        heard.set('answer', answer);
      }
    },
    answer: () => heard.get('answer'),
  };
};

// How Core Hub ends when its port or its certificate cannot be used, which it
// finds out with its database open (logged from 2.2.11.9; an older version stays
// up without answering). Any other end between the two, such as a kill, leaves
// no such line and is not recognised.
const PORT_NOT_OPENED = 'The Gluesync web server could not start on port';
// The stack trace follows the line, and nothing after it
const LOG_TAIL = 1000;
// Docker may drop meanwhile, and the update request is still open
const LOG_TIMEOUT_MS = 5000;

/**
 * Whether a Core Hub that crashed without an answer had opened its database all
 * the same, by its log. A log that cannot be read, or does not come, says no.
 */
export const hadOpenedDatabase = async (
  source: LogSource,
): Promise<boolean> => {
  try {
    const log = await withTimeout(
      source.logs({ stdout: true, stderr: true, tail: LOG_TAIL }),
      LOG_TIMEOUT_MS,
    );

    return String(log).includes(PORT_NOT_OPENED);
  } catch (error) {
    getLogger().warn(
      { error: describeFailure(error) },
      `${LOG} could not read the log of the crashed Core Hub`,
    );

    return false;
  }
};

/** What the reply of an update adds for a Core Hub that is up but `silent`. */
export const SILENT_CORE_HUB_NOTE =
  ' Core Hub is running but did not answer before the check ended (UPDATE_VERIFY_MAX_WAIT_SECONDS): it may still be migrating its database. It was left on the new version; check its log if it does not come up.';

export default createCoreHubProbe;
