import type Docker from 'dockerode';

export type GetCurrentVersion = (
  docker: Readonly<Docker>,
  composeJson: Readonly<any>,
  serviceId: string,
  dockerReady: boolean,
  abortSignal?: Readonly<AbortSignal>,
) => Promise<string | null>;
