/** `false` leaves the kit scripts of a Linux Compose install as they are: no Gluesync Control is delivered. */
export const KIT_CONTROL_SYNC_ENV = 'KIT_CONTROL_SYNC';

export type KitScriptsSync = 'control' | 'collect-logs' | 'undecided';

type Situation = Readonly<{
  isWindows: boolean;
  /** undefined while Docker has not answered */
  mode: 'compose' | 'swarm' | undefined;
  basePathFinal: boolean;
  env: Readonly<NodeJS.ProcessEnv>;
}>;

/**
 * What the Conductor refreshes in the kit folder at startup. Windows, Swarm and KIT_CONTROL_SYNC=false: the
 * collect-logs script. Linux on Compose: Gluesync Control, whose host setup needs the final kit folder on the host.
 */
const chooseKitScriptsSync = ({
  isWindows,
  mode,
  basePathFinal,
  env,
}: Situation): KitScriptsSync => {
  const isOff = env[KIT_CONTROL_SYNC_ENV]?.trim().toLowerCase() === 'false';

  if (isWindows || mode === 'swarm' || isOff) {
    return 'collect-logs';
  }

  return mode && basePathFinal ? 'control' : 'undecided';
};

export default chooseKitScriptsSync;
