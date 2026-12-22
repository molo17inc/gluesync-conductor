const article = (operation: string): string =>
  /^[aeiou]/.test(operation) ? 'an' : 'a';

/** What Gluesync Control runs and since when, for a log line. */
export const controlOperationRunning = (
  operation: string,
  since: string,
): string =>
  `Gluesync Control is running ${article(operation)} ${operation} on this server (started at ${since})`;

/** What Gluesync Control runs and since when, for a refusal. */
const describeOperation = (operation: string, since: string): string =>
  `${controlOperationRunning(operation, since)}; try again when it has finished`;

export default describeOperation;
