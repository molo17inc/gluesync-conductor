// `docker-unavailable` when Docker did not answer, so the caller can try again;
// every other outcome is final
export type ResolveOutcome = 'settled' | 'docker-unavailable';

// Data plus the clock and the sleep the specs replace
// eslint-disable-next-line functional/no-mixed-types
export type StartupRetryOptions = Readonly<{
  // Stop trying again after this long from the first attempt
  maxWaitMs?: number;
  // Pause between two attempts
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}>;
