import { FastifyPluginCallback } from 'fastify';

import {
  getUpdateChannels,
  putUpdateChannels,
} from '../functions/updateChannels/updateChannels';
import { releaseChannelTypes } from '../models/conductor.model';
import { requireConfig, requireControl } from '../security';
import { CONTROL_OPERATION_REPLY_SCHEMA } from '../diagnosis/diagnosisReplySchema';

const ERROR_REPLY = {
  type: 'object',
  properties: {
    success: { type: 'boolean', const: false },
    error: { type: 'string' },
    details: { type: 'string' },
  },
  additionalProperties: true,
};

const COMPONENT = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Compose service id' },
    type: { type: 'string' },
    channel: {
      type: 'string',
      description: "The channel this component's version is read from",
    },
    channelSource: {
      type: 'string',
      enum: ['deployment', 'override', 'core-hub'],
      description:
        "deployment: the deployment's channel; override: the component's own; core-hub: an agent following Core Hub's override",
    },
    running: { type: 'string', nullable: true },
    target: {
      type: 'string',
      nullable: true,
      description: 'What the channel offers',
    },
    order: {
      type: 'string',
      nullable: true,
      enum: ['newer', 'older', 'same', 'unordered', null],
      description:
        'The target against the running version (unordered: the tags cannot be put in order)',
    },
    decision: {
      type: 'string',
      enum: [
        'update',
        'current',
        'downgrade-blocked',
        'downgrade',
        'not-offered',
      ],
      description:
        'What an update would do. downgrade-blocked: the channel offers an older version, installed only with allowDowngrade',
    },
    reason: { type: 'string' },
    catalogError: { type: 'string' },
  },
};

const VIEW_REPLY = {
  type: 'object',
  properties: {
    success: { type: 'boolean', const: true },
    data: {
      type: 'object',
      properties: {
        devMode: {
          type: 'boolean',
          description:
            "Core Hub's dev mode: overrides are applied and editable only while it is on",
        },
        releaseChannel: { type: 'string' },
        overrides: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Saved per-component channels, by service id',
        },
        overridesApplied: { type: 'boolean' },
        components: { type: 'array', items: COMPONENT },
      },
    },
  },
};

const updateChannelsRoutes: FastifyPluginCallback = (fastify, _opts, done) => {
  fastify.get('/update-channels', {
    schema: {
      tags: ['update-channels'],
      summary: 'Per-component release channels: what an update would take',
      description:
        "For every managed service: the channel its version comes from (the deployment's, or its own override while Core Hub's dev mode is on), the running version, what that channel offers and what an update would do. A channel offering an older version than the running one is a refused downgrade unless the update lists the service in allowDowngrade.",
      querystring: {
        type: 'object',
        properties: {
          releaseChannel: {
            type: 'string',
            enum: [...releaseChannelTypes],
            description:
              "The deployment's channel (Core Hub setting), default ga",
          },
        },
      },
      response: {
        200: VIEW_REPLY,
        500: ERROR_REPLY,
        502: ERROR_REPLY,
        503: CONTROL_OPERATION_REPLY_SCHEMA,
      },
    },
    preHandler: [requireControl()],
    handler: getUpdateChannels,
  });

  fastify.put('/update-channels', {
    schema: {
      tags: ['update-channels'],
      summary: 'Save per-component release channels (dev mode only)',
      description:
        'Replaces the per-component channels with `overrides` ({ "gluesync-chronos": "beta" }); a service left out, or set to null or "default", follows the deployment\'s channel. Core Hub\'s channel also moves the agents. Saved in the compose file (x-gluesync-release-channels), no container is touched. 403 while Core Hub\'s dev mode is off, 503 DOCKER_NOT_READY while Docker does not answer.',
      body: {
        type: 'object',
        required: ['overrides'],
        properties: {
          releaseChannel: { type: 'string', enum: [...releaseChannelTypes] },
          overrides: {
            type: 'object',
            additionalProperties: {
              anyOf: [
                { type: 'string', enum: [...releaseChannelTypes, 'default'] },
                { type: 'null' },
              ],
            },
          },
        },
      },
      response: {
        200: VIEW_REPLY,
        400: ERROR_REPLY,
        403: ERROR_REPLY,
        500: ERROR_REPLY,
        503: {
          ...CONTROL_OPERATION_REPLY_SCHEMA,
          description: `${CONTROL_OPERATION_REPLY_SCHEMA.description} Or Docker is not answering, so compose cannot be told from swarm yet: \`diagnosis.code\` is DOCKER_NOT_READY.`,
        },
      },
    },
    preHandler: [requireConfig()],
    handler: putUpdateChannels,
  });

  done();
};

export default updateChannelsRoutes;
