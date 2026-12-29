import { RunningAction } from './actionGate.model';
import {
  describeControlOperation,
  isControlOperation,
} from '../controlOperation/controlOperation';
import { STARTUP_HEAL_ACTION } from '../startupHeals/runStartupHeals';

/** For a 409: what holds the container-action gate, in words. */
const describeBusy = (running: RunningAction): string => {
  if (running.action === STARTUP_HEAL_ACTION) {
    return `Conductor is finishing its startup checks (started at ${running.since}); try again shortly`;
  }
  return isControlOperation(running)
    ? describeControlOperation(running)
    : `"${running.action}" started at ${running.since}; try again when it has finished`;
};

export default describeBusy;
