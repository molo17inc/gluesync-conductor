import type Docker from 'dockerode';

import { Orchestrator } from '../getOrchestrator/getOrchestrator.model';

// Data plus the sleep the specs replace
// eslint-disable-next-line functional/no-mixed-types
export type AwaitLateOrchestratorOptions = Readonly<{
  // First pause between two questions, doubled each time up to maxDelayMs
  initialDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}>;

// `undefined` when Docker answers and the mode still cannot be decided
export type AwaitLateOrchestrator = (
  docker: Readonly<Docker>,
  options?: AwaitLateOrchestratorOptions,
) => Promise<Orchestrator | undefined>;
