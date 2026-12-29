import type Docker from 'dockerode';
import type { LogSource } from '../coreHubAnswer/coreHubAnswer.model';
import type { Fingerprints } from '../serviceContainers/serviceContainers.model';

// Core Hub on the version of the update: where it answers (nowhere while it is
// not running), and its log
export type NewCoreHub = Readonly<{
  addresses: ReadonlyArray<string>;
  log?: LogSource;
}>;

export type HasCoreHubRecovered = (
  serviceId: string,
  // undefined when only the previous version is there
  findNew: () => Promise<NewCoreHub | undefined>,
) => Promise<boolean>;

export type FindNewContainer = (
  docker: Readonly<Docker>,
  serviceId: string,
  previousImage: string,
  // The containers before the update, when they could be read
  before?: Fingerprints,
) => Promise<NewCoreHub | undefined>;
