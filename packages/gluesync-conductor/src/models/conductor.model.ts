export const conductorLabels = ['service_id', 'type'] as const;

export type ConductorLabels = (typeof conductorLabels)[number];

export const conductorServiceTypes = [
  'agent',
  'module',
  'core-hub',
  'third-party',
] as const;

export type ConductorServiceTypes = (typeof conductorServiceTypes)[number];

export const releaseChannelTypes = ['alpha', 'beta', 'ga'] as const;

export type ReleaseChannelTypes = (typeof releaseChannelTypes)[number];

export const containerActions = [
  'kill',
  'pull',
  'remove',
  'removeNetwork',
  'restart',
  'start',
  'stop',
  'update',
  'undeploy',
] as const;

export type ContainerActions = (typeof containerActions)[number];

/**
 * Per-component release channels (dev mode only). `channel` is the deployment's
 * channel; `overrides` maps a compose service id to the channel that component
 * is taken from instead. Core Hub's override also moves the agents: they always
 * run Core Hub's version. `allowDowngrade` lists the service ids the caller
 * explicitly accepted to move to an older version than the running one.
 */
export type ReleaseChannelOverrides = Readonly<
  Record<string, ReleaseChannelTypes>
>;

export type ReleaseChannelSelection = Readonly<{
  channel: ReleaseChannelTypes;
  overrides: ReleaseChannelOverrides;
  allowDowngrade: ReadonlyArray<string>;
}>;

/** A plain channel (every component on it, no downgrade allowed) or a selection. */
export type ReleaseChannelChoice =
  | ReleaseChannelTypes
  | ReleaseChannelSelection;
