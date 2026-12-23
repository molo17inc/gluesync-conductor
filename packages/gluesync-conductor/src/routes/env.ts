import { FastifyPluginCallback } from 'fastify';

import getLegacyUpdate from '../functions/env/legacyUpdate/getLegacyUpdate';
import setLegacyUpdate from '../functions/env/legacyUpdate/setLegacyUpdate';
import { requireConfig } from '../security';
import {
  DIAGNOSIS_REPLY_PROPERTY,
  CONTROL_OPERATION_REPLY_SCHEMA,
  DISK_FULL_REPLY_SCHEMA,
} from '../diagnosis/diagnosisReplySchema';

const envRoutes: FastifyPluginCallback = (fastify, _opts, done) => {
  fastify.get('/env/legacy-update', {
    schema: {
      tags: ['env'],
      summary: 'Get legacy update flag',
      description:
        'Returns whether GS_LEGACY_TLS=1 is currently set in the .env file.',
      response: {
        200: {
          type: 'object',
          required: ['success', 'data'],
          additionalProperties: false,
          properties: {
            success: { type: 'boolean', const: true },
            data: {
              type: 'object',
              required: ['enabled'],
              additionalProperties: false,
              properties: {
                enabled: { type: 'boolean' },
              },
            },
          },
        },
        500: {
          type: 'object',
          required: ['success', 'error'],
          additionalProperties: false,
          properties: {
            success: { type: 'boolean', const: false },
            error: { type: 'string' },
            details: { type: 'string', nullable: true },
          },
        },
      },
    },
    preHandler: [requireConfig()],
    handler: getLegacyUpdate,
  });

  fastify.put('/env/legacy-update', {
    schema: {
      tags: ['env'],
      summary: 'Set legacy update flag',
      description: 'Adds or removes GS_LEGACY_TLS=1 from the .env file.',
      body: {
        type: 'object',
        required: ['enabled'],
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
        },
      },
      response: {
        200: {
          type: 'object',
          required: ['success'],
          additionalProperties: false,
          properties: {
            success: { type: 'boolean', const: true },
          },
        },
        400: {
          type: 'object',
          required: ['success', 'error'],
          additionalProperties: false,
          properties: {
            success: { type: 'boolean', const: false },
            error: { type: 'string' },
            details: { type: 'string', nullable: true },
          },
        },
        503: CONTROL_OPERATION_REPLY_SCHEMA,
        507: DISK_FULL_REPLY_SCHEMA,
        500: {
          type: 'object',
          required: ['success', 'error'],
          additionalProperties: false,
          properties: {
            success: { type: 'boolean', const: false },
            error: { type: 'string' },
            details: { type: 'string', nullable: true },
            diagnosis: DIAGNOSIS_REPLY_PROPERTY,
          },
        },
      },
    },
    preHandler: [requireConfig()],
    handler: setLegacyUpdate,
  });

  done();
};

export default envRoutes;
