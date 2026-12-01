import { FastifyInstance } from 'fastify';
import { ReleaseChannelChoice } from '../../../../models/conductor.model';

export type MigrationWithUpdate = (
  requestIds: readonly string[],
  releaseChannel: ReleaseChannelChoice,
  isWindows: boolean,
  helperImageWindows: string,
  docker: Readonly<FastifyInstance['docker']>,
) => Promise<void>;
