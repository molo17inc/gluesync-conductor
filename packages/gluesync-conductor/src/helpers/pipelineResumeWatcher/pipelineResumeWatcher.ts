import { getLogger } from '../../utils/logger';
import {
  PipelineResumeWatcher,
  PipelineResumeWatcherDeps,
} from './pipelineResumeWatcher.model';

export const DEFAULT_RETRY_DELAY_MS = 10_000;
export const DEFAULT_MAX_RETRY_DELAY_MS = 5 * 60 * 1000;
// With the default delays: about 5 minutes of attempts (10, 20, 40, 80, 160 s)
export const DEFAULT_MAX_ATTEMPTS_PER_ROUND = 6;

/** UPDATE_MAINTENANCE_RESUME_ON_RECONNECT=false: no attempt on handshakes. */
export const isResumeOnReconnectEnabled = (): boolean =>
  process.env.UPDATE_MAINTENANCE_RESUME_ON_RECONNECT?.trim().toLowerCase() !==
  'false';

const realSleep = (ms: number): Promise<void> =>
  new Promise(resolve => {
    setTimeout(resolve, ms);
  });

type Phase = 'idle' | 'running';

/**
 * Takes the pipelines an update left in maintenance mode (their list is on
 * disk) out of it as soon as Core Hub is back, however long that took
 * (GS-1567). The Conductor knows when Core Hub is back: the module link
 * makes a new handshake. So waiting for Core Hub has no deadline: a round of
 * attempts starts on every handshake, when an update ends, and at start.
 *
 * A round ends when the list is empty or the link is down (the next
 * handshake starts a new one). While Core Hub is connected but does not take
 * the pipelines out, the round tries again, backing off up to
 * maxRetryDelayMs, at most maxAttemptsPerRound times: Core Hub answered, so
 * waiting longer is not what helps, and every attempt holds the update lock.
 * A request that comes during a round (a handshake, an update that ended)
 * ends the wait and starts the count again.
 */
const createPipelineResumeWatcher = (
  deps: PipelineResumeWatcherDeps,
): PipelineResumeWatcher => {
  const {
    hasPausedPipelines,
    isCoreHubConnected,
    onCoreHubConnected,
    resumeExclusively,
    sleep = realSleep,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    maxRetryDelayMs = DEFAULT_MAX_RETRY_DELAY_MS,
    maxAttemptsPerRound = DEFAULT_MAX_ATTEMPTS_PER_ROUND,
    resumeOnReconnect = true,
  } = deps;
  const logger = getLogger();
  const state = new Map<'phase', Phase>([['phase', 'idle']]);
  const again = new Map<'requested', boolean>([['requested', false]]);
  const round = new Map<'promise', Promise<void>>();
  const subscription = new Map<'unsubscribe', () => void>();
  // Ends the wait between two attempts: a handshake or an update that ends
  // must not wait out a backoff of up to maxRetryDelayMs
  const waker = new Map<'wake', () => void>();

  const waitOrWake = (ms: number): Promise<void> =>
    Promise.race([
      sleep(ms),
      new Promise<void>(resolve => {
        waker.set('wake', resolve);
      }),
    ]).finally(() => {
      waker.delete('wake');
    });

  const pendingWork = async (): Promise<boolean> => {
    try {
      return await hasPausedPipelines();
    } catch (error) {
      logger.error(
        { error },
        '[pipeline-resume] could not read the paused pipelines file',
      );
      return false;
    }
  };

  // One attempt: true when another one should follow after a wait
  const attempt = async (): Promise<boolean> => {
    if (!(await pendingWork())) {
      return false;
    }
    if (!isCoreHubConnected()) {
      logger.info(
        '[pipeline-resume] pipelines left in maintenance mode by an update: resumed once Core Hub is back',
      );
      return false;
    }
    try {
      const outcome = await resumeExclusively();
      if (!outcome) {
        logger.info(
          '[pipeline-resume] another container action is running: trying again after it',
        );
        return true;
      }
      if (outcome.resumed.length > 0) {
        logger.info(
          { resumed: outcome.resumed },
          '[pipeline-resume] pipelines left in maintenance mode by an update resumed',
        );
      }
      return outcome.notResumed.length > 0;
    } catch (error) {
      logger.error(
        { error },
        '[pipeline-resume] resuming the pipelines failed',
      );
      return true;
    }
  };

  /* eslint-disable no-await-in-loop, no-restricted-syntax, functional/no-loop-statements, functional/no-let -- a retry loop: each round waits for the last */
  const runRound = async (reason: string): Promise<void> => {
    logger.debug({ reason }, '[pipeline-resume] checking paused pipelines');
    let delay = retryDelayMs;
    let attempts = 1;
    let more = await attempt();
    while (more || again.get('requested')) {
      if (again.get('requested')) {
        again.set('requested', false);
        delay = retryDelayMs;
        attempts = 0;
      } else if (attempts >= maxAttemptsPerRound) {
        logger.warn(
          { attempts },
          '[pipeline-resume] Core Hub did not take the pipelines out of maintenance mode: trying again at its next handshake, at the next update or at the next start',
        );
        return;
      } else {
        await waitOrWake(delay);
        if (again.get('requested')) {
          // A new request ended the wait: it starts the count again
          // eslint-disable-next-line no-continue
          continue;
        }
        delay = Math.min(delay * 2, maxRetryDelayMs);
      }
      attempts += 1;
      more = await attempt();
    }
  };
  /* eslint-enable no-await-in-loop, no-restricted-syntax, functional/no-loop-statements, functional/no-let */

  const trigger = (reason: string): Promise<void> => {
    if (state.get('phase') === 'running') {
      again.set('requested', true);
      waker.get('wake')?.();
      return round.get('promise') ?? Promise.resolve();
    }
    state.set('phase', 'running');
    again.set('requested', false);
    const promise = runRound(reason)
      .catch((error: unknown) => {
        logger.error({ error }, '[pipeline-resume] unexpected failure');
      })
      .finally(() => {
        state.set('phase', 'idle');
        round.delete('promise');
        // A request between the last check of the loop and here would be
        // lost: it starts the next round
        if (again.get('requested')) {
          trigger('requested-at-round-end').catch(() => undefined);
        }
      });
    round.set('promise', promise);
    return promise;
  };

  return {
    start: () => {
      if (resumeOnReconnect && !subscription.has('unsubscribe')) {
        subscription.set(
          'unsubscribe',
          onCoreHubConnected(() => {
            trigger('core-hub-connected').catch(() => undefined);
          }),
        );
      }
      trigger('startup').catch(() => undefined);
    },
    trigger,
    stop: () => {
      subscription.get('unsubscribe')?.();
      subscription.delete('unsubscribe');
    },
  };
};

// The watcher of this process, set at startup where the Conductor updates
// (Compose, the Swarm manager): an update that ends asks it to resume what
// it could not
const current = new Map<'watcher', PipelineResumeWatcher>();

export const setPipelineResumeWatcher = (
  watcher: PipelineResumeWatcher | undefined,
): void => {
  if (watcher) {
    current.set('watcher', watcher);
  } else {
    current.delete('watcher');
  }
};

/** Asks the process watcher, if any, for an attempt. Never throws, never waits. */
export const requestPipelineResume = (reason: string): void => {
  current
    .get('watcher')
    ?.trigger(reason)
    .catch(() => undefined);
};

export default createPipelineResumeWatcher;
