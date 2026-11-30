// What the update needs of a pipeline, from `GET /pipelines` (PipelineResponseDto
// in gluesync-kotlin commons-model).
export type CoreHubPipeline = Readonly<{
  id: string;
  name?: string;
  configurationCompleted: boolean;
  isInMaintenanceMode: boolean;
}>;

export type SessionTouch = 'alive' | 'renewed' | 'not-renewed' | 'refused';

export type CoreHubPipelinesApi = Readonly<{
  /** `GET /pipelines` */
  listPipelines: () => Promise<ReadonlyArray<CoreHubPipeline>>;
  /** `GET /pipelines/{id}/entities-status`: any entity syncing or migrating */
  isRunning: (pipelineId: string) => Promise<boolean>;
  /** `POST /pipelines/{id}/commands/maintenance/enter`: drains and stops sync */
  enterMaintenance: (pipelineId: string) => Promise<void>;
  /** `POST /pipelines/{id}/commands/maintenance/exit`: restarts what was running */
  exitMaintenance: (pipelineId: string) => Promise<void>;
  /**
   * An authenticated read that keeps the module token's session alive; a
   * refused token is renewed unless `renew` is false. `alive`: the token
   * works; `renewed`: it was refused and a new one came; `not-renewed`:
   * refused, and no new one yet; `refused`: refused, not renewed on request.
   */
  touchSession: (
    options?: Readonly<{ renew?: boolean }>,
  ) => Promise<SessionTouch>;
}>;

// eslint-disable-next-line functional/no-mixed-types -- providers next to settings, like the introspector's config
export type CoreHubPipelinesApiOptions = Readonly<{
  baseUrl?: () => string | null;
  token?: () => string | null;
  // A new module token from a new handshake, null if none came in time
  renewToken?: () => Promise<string | null>;
  verifySsl?: boolean;
  // Reads; a maintenance command gets commandTimeoutMs
  timeoutMs?: number;
  // Core Hub answers enter/exit once the pipeline is drained or restarted: it
  // can take minutes (its own REST timeout is 10 minutes)
  commandTimeoutMs?: number;
}>;
