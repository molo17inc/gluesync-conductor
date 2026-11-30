import type { Logger } from 'pino';

import createCoreHubPipelinesApi from '../pipelineMaintenance/coreHubPipelinesApi';
import type { CoreHubPipelinesApi } from '../pipelineMaintenance/coreHubPipelinesApi.model';
import { CoreHubUnreachableError } from '../pipelineMaintenance/pipelineMaintenance.errors';
import { getLogger } from '../../utils/logger';

// Chronos checks every 5 minutes too (CHRONOS_HEALTH_CHECK_INTERVAL_SECONDS)
export const DEFAULT_KEEPALIVE_SECONDS = 300;

// A new token refused at once again is not fixed by more handshakes: after this
// many renewals in a row the keepalive stops renewing until a check finds the
// token working, or RETRY_AFTER_SKIPPED_CHECKS checks have passed (an hour at
// the default interval). A request that gets a 401 still renews on its own.
export const MAX_RENEWALS_IN_A_ROW = 2;
export const RETRY_AFTER_SKIPPED_CHECKS = 12;

// eslint-disable-next-line functional/no-mixed-types -- providers next to settings
export type CoreHubKeepaliveOptions = Readonly<{
  api?: Pick<CoreHubPipelinesApi, 'touchSession'>;
  intervalMs?: number;
  logger?: Pick<Logger, 'info' | 'warn' | 'debug'>;
}>;

export type CoreHubKeepalive = Readonly<{
  /** One check now; never throws */
  tick: () => Promise<void>;
  stop: () => void;
}>;

/**
 * COREHUB_KEEPALIVE_INTERVAL_SECONDS: how often the session behind the
 * module token is touched; 0 turns it off. Defaults to 300.
 */
export const keepaliveIntervalMs = (): number => {
  const raw = process.env.COREHUB_KEEPALIVE_INTERVAL_SECONDS?.trim();
  const seconds = raw ? Number(raw) : Number.NaN;
  if (!Number.isFinite(seconds) || seconds < 0) {
    return DEFAULT_KEEPALIVE_SECONDS * 1000;
  }
  return seconds * 1000;
};

/**
 * Keeps the Core Hub session behind the Conductor's module token alive.
 *
 * Core Hub ends that session once it goes unused for its session duration
 * (72 hours by default), even while the module WebSocket stays up and pings:
 * the ping does not extend it, only an authenticated REST call does. The
 * Conductor calls Core Hub's REST API only during an update, so without this
 * the first update days after the last handshake got 401 (GS-1499). A
 * refused token is renewed with a new handshake right away, as Chronos does.
 */
const startCoreHubKeepalive = (
  options: CoreHubKeepaliveOptions = {},
): CoreHubKeepalive => {
  const api = options.api ?? createCoreHubPipelinesApi();
  const intervalMs = options.intervalMs ?? keepaliveIntervalMs();
  const logger = options.logger ?? getLogger();
  const cell = new Map<'running', boolean>([['running', false]]);
  const renewals = new Map<'inARow' | 'skipped', number>([
    ['inARow', 0],
    ['skipped', 0],
  ]);

  const tick = async (): Promise<void> => {
    if (cell.get('running')) {
      return;
    }
    cell.set('running', true);
    try {
      const inARow = renewals.get('inARow') ?? 0;
      const outcome = await api.touchSession({
        renew: inARow < MAX_RENEWALS_IN_A_ROW,
      });
      const skipped =
        outcome === 'refused' ? (renewals.get('skipped') ?? 0) + 1 : 0;
      const retry = skipped >= RETRY_AFTER_SKIPPED_CHECKS;
      const nextInARow = (): number => {
        if (outcome === 'renewed') {
          return inARow + 1;
        }
        return outcome === 'refused' && !retry ? inARow : 0;
      };
      renewals.set('inARow', nextInARow());
      renewals.set('skipped', retry ? 0 : skipped);
      if (outcome === 'renewed') {
        logger.info(
          '[corehub-keepalive] Core Hub refused the module token: new token received',
        );
      } else if (outcome === 'not-renewed') {
        logger.warn(
          '[corehub-keepalive] Core Hub refused the module token and gave no new one yet; trying again at the next check',
        );
      } else if (outcome === 'refused' && skipped === 1) {
        logger.warn(
          `[corehub-keepalive] Core Hub refused ${MAX_RENEWALS_IN_A_ROW} new module tokens in a row; the keepalive stops renewing for ${RETRY_AFTER_SKIPPED_CHECKS} checks or until the token works`,
        );
      }
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      // Not connected yet, restarting, or being updated: the SDK reconnects
      if (error instanceof CoreHubUnreachableError) {
        logger.debug(`[corehub-keepalive] ${text}`);
      } else {
        logger.warn(`[corehub-keepalive] ${text}`);
      }
    } finally {
      cell.set('running', false);
    }
  };

  if (intervalMs <= 0) {
    return { tick, stop: () => undefined };
  }
  const timer = setInterval(() => {
    tick().catch(() => undefined);
  }, intervalMs);
  timer.unref();
  return { tick, stop: () => clearInterval(timer) };
};

export default startCoreHubKeepalive;
