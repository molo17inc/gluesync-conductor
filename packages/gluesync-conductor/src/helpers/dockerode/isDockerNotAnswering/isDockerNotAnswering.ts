import isTransientDockerConnError from '../isTransientDockerConnError/isTransientDockerConnError';

/**
 * A refused or reset connection, or no answer before the time limit: Docker
 * may answer later. Anything else is Docker's answer.
 */
const isDockerNotAnswering = (error: unknown): boolean =>
  isTransientDockerConnError(error) ||
  (error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError'));

export default isDockerNotAnswering;
