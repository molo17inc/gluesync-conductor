import type Docker from 'dockerode';

import type { AbortableDocker } from './dockerAnswer.model';

/**
 * How long a question the engine answers from memory (`/info`, `/version`, an
 * inspect) may take. An engine that is down refuses at once; one that hangs
 * accepts the connection and never answers, and without a limit whoever asked
 * would wait forever. Generous, since a loaded host is only slow.
 */
export const DOCKER_ANSWER_TIMEOUT_MS = 10_000;

export const dockerAnswerLimit = (): AbortSignal =>
  AbortSignal.timeout(DOCKER_ANSWER_TIMEOUT_MS);

/**
 * The answer to `ask`, or a rejection as soon as `abortSignal` fires. The
 * signal alone is not enough: Node reports an abort only once the request has
 * its socket, and a connect to a busy named pipe can stay pending well past it.
 */
const answerWithin = <T>(
  ask: () => Promise<T>,
  abortSignal: Readonly<AbortSignal>,
): Promise<T> => {
  if (abortSignal.aborted) {
    return Promise.reject(abortSignal.reason);
  }

  const answer = ask();

  return new Promise<T>((resolve, reject) => {
    const giveUp = (): void => reject(abortSignal.reason);

    abortSignal.addEventListener('abort', giveUp, { once: true });
    answer
      .finally(() => abortSignal.removeEventListener('abort', giveUp))
      .then(resolve, reject);
  });
};

// dockerode takes the signal on both calls; its types do not say so
const abortable = (docker: Readonly<Docker>): AbortableDocker =>
  docker as unknown as AbortableDocker;

/** `/info`, rejected when the engine does not answer before the limit. */
export const dockerInfo = (
  docker: Readonly<Docker>,
  abortSignal: AbortSignal = dockerAnswerLimit(),
): ReturnType<AbortableDocker['info']> =>
  answerWithin(() => abortable(docker).info({ abortSignal }), abortSignal);

/** `/version`, rejected when the engine does not answer before the limit. */
export const dockerVersion = (
  docker: Readonly<Docker>,
  abortSignal: AbortSignal = dockerAnswerLimit(),
): ReturnType<AbortableDocker['version']> =>
  answerWithin(() => abortable(docker).version({ abortSignal }), abortSignal);

export default answerWithin;
