import planComponentUpdate from '../../helpers/releaseChannel/planComponentUpdate/planComponentUpdate';
import { readChannelOverrides } from '../../helpers/releaseChannel/channelOverrides/channelOverrides';
import {
  BuildUpdateChannelsViewDeps,
  UpdateChannelsComponent,
  UpdateChannelsView,
} from './updateChannels.model';

// What an "update all" would do with these channels; the Conductor is listed
// too (it updates itself first)
const MANAGED_TYPES = new Set(['core-hub', 'agent', 'module', 'third-party']);

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Per component: the channel its version comes from, the running version, what
 * that channel offers and what an update would do (update, nothing, a refused
 * downgrade). Overrides are listed whether or not dev mode is on, and applied
 * only when it is.
 */
const buildUpdateChannelsView = async ({
  composeJson,
  devMode,
  releaseChannel,
  serviceTypeOf,
  running,
  catalog,
}: BuildUpdateChannelsViewDeps): Promise<UpdateChannelsView> => {
  const overrides = readChannelOverrides(composeJson);
  const choice = {
    channel: releaseChannel,
    overrides: devMode ? overrides : {},
    allowDowngrade: [],
  };

  const ids = Object.keys(composeJson.services ?? {}).filter(id =>
    MANAGED_TYPES.has(serviceTypeOf(id) ?? ''),
  );

  const components = await Promise.all(
    ids.map(async (id): Promise<UpdateChannelsComponent> => {
      const type = serviceTypeOf(id) ?? '';
      const [runningVersion, info] = await Promise.all([
        running(id).catch(() => null),
        catalog(id).then(
          value => ({ value }),
          (error: unknown) => ({ error: reasonOf(error) }),
        ),
      ]);
      const plan = planComponentUpdate({
        id,
        type,
        running: runningVersion,
        catalog: 'value' in info ? info.value : null,
        choice,
      });

      return 'error' in info
        ? { ...plan, type, catalogError: info.error }
        : { ...plan, type };
    }),
  );

  return {
    devMode,
    releaseChannel,
    overrides,
    overridesApplied: devMode && Object.keys(overrides).length > 0,
    components,
  };
};

export default buildUpdateChannelsView;
