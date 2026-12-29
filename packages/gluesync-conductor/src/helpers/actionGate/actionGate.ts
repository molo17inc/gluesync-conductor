import { ActionGate, ActionOutcome, RunningAction } from './actionGate.model';

// One container action at a time. Two updates running together (double click,
// two tabs, UI plus Chronos) recreated the same containers concurrently and
// failed with "container name already in use", and self-updated twice.
//
// A request for the same action on the same ids while it runs is the same
// intent arriving again, typically a retry after the first request lost its
// connection (updating the reverse proxy cuts the UI's own request through
// it). It joins the running action and gets its result instead of a refusal.

const sortedIds = (ids: ReadonlyArray<string>): ReadonlyArray<string> =>
  [...ids].sort((a, b) => a.localeCompare(b));

const sameIds = (
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
): boolean => {
  if (a.length !== b.length) {
    return false;
  }
  const sortedB = sortedIds(b);
  return sortedIds(a).every((id, index) => id === sortedB[index]);
};

// eslint-disable-next-line functional/no-mixed-types -- callbacks only
type ActionGateOptions<Body> = Readonly<{
  onThrow?: (error: unknown) => ActionOutcome<Body>;
  // An operation outside this process that holds the stack (Gluesync Control's
  // update): while it runs the gate refuses entry, as with an action of its own.
  // Read only at entry, which must check and take the gate without yielding;
  // current() does not read it, so that a status look does not block
  externalHold?: () => RunningAction | undefined;
}>;

const createActionGate = <Body>(
  options?: ActionGateOptions<Body>,
): ActionGate<Body> => {
  const externalHold = (): RunningAction | undefined =>
    options?.externalHold?.();

  const state = new Map<
    'current',
    RunningAction & Readonly<{ outcome: Promise<ActionOutcome<Body>> }>
  >();

  return {
    current: () => {
      const running = state.get('current');
      return running
        ? { action: running.action, ids: running.ids, since: running.since }
        : undefined;
    },
    enter: (key, perform) => {
      const running = state.get('current');
      if (running) {
        const info: RunningAction = {
          action: running.action,
          ids: running.ids,
          since: running.since,
        };
        return running.action === key.action && sameIds(running.ids, key.ids)
          ? { kind: 'joined', running: info, outcome: running.outcome }
          : { kind: 'busy', running: info };
      }

      const held = externalHold();
      if (held) {
        return { kind: 'busy', running: held };
      }

      const outcome = perform()
        .catch((error: unknown): ActionOutcome<Body> => {
          if (options?.onThrow) {
            return options.onThrow(error);
          }
          throw error;
        })
        .finally(() => {
          state.delete('current');
        });
      state.set('current', {
        action: key.action,
        ids: key.ids,
        since: new Date().toISOString(),
        outcome,
      });
      return { kind: 'started', outcome };
    },
  };
};

export default createActionGate;
