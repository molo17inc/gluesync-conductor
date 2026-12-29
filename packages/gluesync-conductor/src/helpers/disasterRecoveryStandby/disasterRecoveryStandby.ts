import https from 'node:https';

import axios from 'axios';

import { coreHubName } from '../disasterRecovery/disasterRecovery';
import { getLogger } from '../../utils/logger';
import {
  DrRoleReader,
  StandbyUpdateDecision,
} from './disasterRecoveryStandby.model';
import { CONTROL_PORT } from '../disasterRecoveryCompose/disasterRecoveryCompose';

// The role Core Hub reports while it follows the active site (DrRole.STANDBY)
export const DR_ROLE_STANDBY = 'STANDBY';

// A pair run ID longer than this is refused
export const MAX_PAIR_RUN_ID = 128;

const PROBE_TIMEOUT_MS = 5000;

// Only the open GET /health is read, and nothing is sent: the certificate of
// Core Hub's control port is often self-signed
const agent = new https.Agent({ rejectUnauthorized: false }); // NOSONAR

const controlPort = (): string =>
  process.env.GS_DR_CONTROL_PORT?.trim() || String(CONTROL_PORT);

const roleAt = async (url: string, timeout: number): Promise<string> => {
  const reply = await axios.get<{ role?: string }>(url, {
    timeout,
    httpsAgent: agent,
    proxy: false,
  });
  return String(reply.data?.role ?? '').toUpperCase();
};

/**
 * The disaster-recovery role of the Core Hub at `address` (a name or an IP),
 * from the open `GET /health` of its control port (`{status, role, epoch,
 * serving}`). A standby Core Hub does not serve its main port, but its control
 * port answers. HTTPS first (Core Hub with SSL), then HTTP.
 */
export const readDisasterRecoveryRoleAt = async (
  address: string,
  // Of each of the two requests
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<string> => {
  const host = `${address}:${controlPort()}`;
  try {
    return await roleAt(`https://${host}/health`, timeoutMs);
  } catch {
    return roleAt(`http://${host}/health`, timeoutMs);
  }
};

/** The disaster-recovery role of this host's Core Hub. */
export const readDisasterRecoveryRole: DrRoleReader = () =>
  readDisasterRecoveryRoleAt(coreHubName());

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Whether an update of Core Hub and Chronos may go on on a disaster-recovery
 * host: only as one step of a pair update cycle (`pairRunId`) and only while
 * this host's Core Hub reports STANDBY. The active site, and a request
 * without a pair run ID, stay refused as before.
 */
export const decideStandbyUpdate = async (
  pairRunId: string | undefined,
  readRole: DrRoleReader = readDisasterRecoveryRole,
): Promise<StandbyUpdateDecision> => {
  const id = pairRunId?.trim() ?? '';
  if (id === '') {
    return { allowed: false };
  }
  if (id.length > MAX_PAIR_RUN_ID) {
    return { allowed: false, reason: 'pairRunId is too long' };
  }
  try {
    const role = await readRole();
    if (role === DR_ROLE_STANDBY) {
      getLogger().info(
        { pairRunId: id },
        '[disaster-recovery] updating the standby site as a step of a pair update',
      );
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: `this Core Hub is ${role || 'of an unknown role'}, not STANDBY: only the standby site of a pair is updated in place; switch over first`,
    };
  } catch (error) {
    return {
      allowed: false,
      reason: `the disaster-recovery role of this Core Hub could not be read: ${errorText(error)}`,
    };
  }
};

export default decideStandbyUpdate;
