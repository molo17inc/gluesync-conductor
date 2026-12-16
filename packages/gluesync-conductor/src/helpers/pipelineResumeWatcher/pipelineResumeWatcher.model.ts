export type ResumeAttempt =
  | Readonly<{
      resumed: ReadonlyArray<string>;
      notResumed: ReadonlyArray<string>;
    }>
  // Another container action holds the lock
  | undefined;

// eslint-disable-next-line functional/no-mixed-types -- injected steps next to their timing
export type PipelineResumeWatcherDeps = Readonly<{
  hasPausedPipelines: () => Promise<boolean>;
  // The module link to Core Hub is up (its handshake gave a token)
  isCoreHubConnected: () => boolean;
  // Calls the listener on every handshake with Core Hub; returns the
  // unsubscribe function
  onCoreHubConnected: (listener: () => void) => () => void;
  // Resumes the pipelines on disk under the container-action lock
  resumeExclusively: () => Promise<ResumeAttempt>;
  sleep?: (ms: number) => Promise<void>;
  // First wait before trying again while Core Hub is connected; doubled up
  // to maxRetryDelayMs
  retryDelayMs?: number;
  maxRetryDelayMs?: number;
  // Attempts of one round while Core Hub is connected but does not take the
  // pipelines out; the next handshake, update or start begins a new round
  maxAttemptsPerRound?: number;
  // false: no attempt on Core Hub's handshakes, only at start and when an
  // update ends (UPDATE_MAINTENANCE_RESUME_ON_RECONNECT=false)
  resumeOnReconnect?: boolean;
}>;

export type PipelineResumeWatcher = Readonly<{
  /** Subscribes to Core Hub's handshakes and makes a first attempt. */
  start: () => void;
  /**
   * Asks for an attempt: resumes the pipelines an update left in maintenance
   * mode now if Core Hub is connected, otherwise at its next handshake.
   * Resolves when this round of attempts ends. Never throws.
   */
  trigger: (reason: string) => Promise<void>;
  stop: () => void;
}>;
