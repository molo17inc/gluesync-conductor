import { getLogger } from '../../../utils/logger';
import { dockerVersion } from '../../dockerode/dockerAnswer/dockerAnswer';
import isDockerNotAnswering from '../../dockerode/isDockerNotAnswering/isDockerNotAnswering';
import awaitDecidedOrchestrator from '../awaitDecidedOrchestrator/awaitDecidedOrchestrator';
import { AwaitLateOrchestrator } from './awaitLateOrchestrator.model';

const sleepMs = (ms: number): Promise<void> =>
  new Promise(resolve => {
    setTimeout(resolve, ms).unref();
  });

/**
 * The mode when Docker answers later than startup waits for it. There is no
 * deadline for Docker to answer, but once it does the mode is asked for within
 * the usual bound: a configuration that decides no mode (Swarm forced on
 * Podman, or without a namespace) does not get better by asking again.
 */
const awaitLateOrchestrator: AwaitLateOrchestrator = async (
  docker,
  { initialDelayMs = 5000, maxDelayMs = 60_000, sleep = sleepMs } = {},
) => {
  const answers = async (): Promise<boolean> => {
    try {
      await dockerVersion(docker);

      return true;
    } catch (error) {
      return !isDockerNotAnswering(error);
    }
  };

  const untilDockerAnswers = async (delayMs: number): Promise<void> => {
    if (await answers()) {
      return;
    }

    await sleep(delayMs);
    await untilDockerAnswers(Math.min(delayMs * 2, maxDelayMs));
  };

  getLogger().warn(
    '[orchestrator] Docker still does not answer: waiting for it in the background',
  );
  await untilDockerAnswers(initialDelayMs);

  return awaitDecidedOrchestrator(docker);
};

export default awaitLateOrchestrator;
