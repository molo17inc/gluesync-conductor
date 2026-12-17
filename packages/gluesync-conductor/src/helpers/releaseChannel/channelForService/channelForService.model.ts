import {
  ReleaseChannelChoice,
  ReleaseChannelTypes,
} from '../../../models/conductor.model';

export type ChannelSource = 'deployment' | 'override' | 'core-hub';

export type ServiceChannel = Readonly<{
  channel: ReleaseChannelTypes;
  // `deployment`: the deployment's channel; `override`: the component's own
  // override; `core-hub`: an agent following Core Hub's override
  source: ChannelSource;
}>;

export type ChannelForService = (
  choice: ReleaseChannelChoice,
  serviceId: string,
  /** A `ConductorServiceTypes` value as the label or the image gives it, or any other text */
  serviceType?: string,
) => ServiceChannel;

export type DowngradeAllowed = (
  choice: ReleaseChannelChoice,
  serviceId: string,
  /** A `ConductorServiceTypes` value as the label or the image gives it, or any other text */
  serviceType?: string,
) => boolean;
