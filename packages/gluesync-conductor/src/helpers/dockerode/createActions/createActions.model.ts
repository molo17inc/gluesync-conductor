import { FastifyInstance } from 'fastify';
import { IDockerComposeOptions, IDockerComposeResult } from 'docker-compose';
import { ContainerActions } from '../../../models/conductor.model';

export type ContainerAction = (id: string) => Promise<string>;

// eslint-disable-next-line functional/no-mixed-types -- the hook comes with the settings of the actions
export type CreateActionsOptions = Readonly<{
  docker: Readonly<FastifyInstance['docker']>;
  filename?: string;
  // Images before the update, by service: the conductor rolls itself back to
  // its previous image when the new one does not stay up.
  previousImages?: Readonly<Record<string, string | undefined>>;
  // Update only, compose only: runs once the new image of the service is
  // pulled and before `up` recreates it, so a change of its files lands with
  // the same recreate. A failure fails the update of that service.
  beforeRecreate?: (id: string) => Promise<void>;
}>;

export type CreateActions = (
  options: CreateActionsOptions,
) => Record<ContainerActions, ContainerAction>;

export type RunCmdFn = (
  options: Readonly<IDockerComposeOptions>,
) => Promise<IDockerComposeResult>;

export type RunCmd = (
  cmdFn: RunCmdFn,
  id: string,
  filename: string,
  extraOptions?: ReadonlyArray<string>,
  maxRetries?: number,
) => Promise<string>;
