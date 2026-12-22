import { RunningAction } from '../actionGate/actionGate.model';

// eslint-disable-next-line functional/no-mixed-types -- providers next to settings
export type ReadControlOperationOptions = Readonly<{
  /** The kit folder, where Gluesync Control writes its marker */
  folder?: () => string;
  now?: () => number;
  env?: Readonly<NodeJS.ProcessEnv>;
}>;

export type ReadControlOperation = (
  options?: ReadControlOperationOptions,
) => RunningAction | undefined;

export type ReadControlOperationAsync = (
  options?: ReadControlOperationOptions,
) => Promise<RunningAction | undefined>;

export type WaitWhileControlOperationOptions = Readonly<{
  read?: () => RunningAction | undefined | Promise<RunningAction | undefined>;
  // Said once, the first time the marker is found
  onWait?: (running: RunningAction) => void;
  // Pause between two looks at the marker
  pause?: () => Promise<void>;
}>;
