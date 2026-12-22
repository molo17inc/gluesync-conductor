import type Docker from 'dockerode';

type AbortOptions = Readonly<{ abortSignal: AbortSignal }>;

export type AbortableDocker = Readonly<{
  info: (options: AbortOptions) => ReturnType<Docker['info']>;
  version: (options: AbortOptions) => Promise<Docker.DockerVersion>;
}>;
