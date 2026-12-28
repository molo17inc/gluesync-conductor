import { FastifyInstance } from 'fastify';
import listContainers from '../functions/container/listContainers/listContainers';
import doContainersAction from '../functions/container/doContainersAction/doContainersAction';
import {
  containerActions,
  conductorServiceTypes,
  releaseChannelTypes,
  ContainerActions,
} from '../models/conductor.model';
import normalizeReleaseChannel from '../helpers/normalizeReleaseChannel/normalizeReleaseChannerl';
import { requireContainerAction } from '../security';
import {
  DIAGNOSIS_REPLY_PROPERTY,
  CONTROL_OPERATION_REPLY_SCHEMA,
  DISK_FULL_REPLY_SCHEMA,
} from '../diagnosis/diagnosisReplySchema';

// One image of a running update (GET /containers -> data.update)
const PULL_SCHEMA = {
  type: 'object',
  properties: {
    component: { type: 'string' },
    image: { type: 'string' },
    phase: {
      type: 'string',
      enum: ['Pulling', 'Pulled', 'Failed'],
    },
    since: { type: 'string', format: 'date-time' },
    detailed: {
      type: 'boolean',
      description:
        'Whether Docker reported the bytes per layer. False when only `docker compose` could pull the image (for example a registry whose credentials only the compose CLI reads): phase and times only.',
    },
    downloadedBytes: { type: 'number' },
    totalBytes: {
      type: 'number',
      description:
        'Compressed size of the new layers; 0 until Docker has given the size of every layer still to download, so no percentage is shown before then.',
    },
    layersDone: { type: 'number' },
    layersTotal: { type: 'number' },
    message: { type: 'string' },
    sizeBytes: {
      type: 'number',
      description: 'Size of the pulled image on the host',
    },
    durationMs: { type: 'number' },
    summary: {
      type: 'string',
      description: 'One line to show as is',
    },
  },
} as const;

const containerRoutes = async (fastify: Readonly<FastifyInstance>) => {
  // Register ComposeFile schema
  fastify.addSchema({
    $id: 'ComposeFile',
    additionalProperties: true,
    type: 'object',
    properties: {
      name: { type: 'string' },
      services: {
        type: 'object',
        additionalProperties: {
          type: 'object',
          properties: {
            image: { type: 'string' },
            restart: { type: 'string' },
            environment: { type: 'array', items: { type: 'string' } },
            ports: { type: 'array', items: { type: 'string' } },
            volumes: { type: 'array', items: { type: 'string' } },
            labels: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
  });

  fastify.get('/containers', {
    schema: {
      tags: ['containers'],
      summary: 'List all Docker containers',
      description:
        'Retrieves a comprehensive list of all Docker containers with their current status, configuration, and system information including CPU and memory details.',
      querystring: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: [...conductorServiceTypes, 'unknown', 'all'],
            description: 'Filter containers by type',
          },
        },
      },
      response: {
        200: {
          type: 'object',
          required: ['success', 'data'],
          properties: {
            success: {
              type: 'boolean',
              description: 'Indicates if the request succeeded',
            },
            data: {
              type: 'object',
              properties: {
                update: {
                  type: 'object',
                  description:
                    'Only while an update runs, for the UI to follow it while its POST /containers/action waits: the step, a status message and how far each new image has got. Same shape as the Kubernetes operator, plus the bytes downloaded.',
                  properties: {
                    targets: { type: 'array', items: { type: 'string' } },
                    step: {
                      type: 'string',
                      enum: ['Preparing', 'Draining', 'Updating', 'Finishing'],
                    },
                    startedAt: { type: 'string', format: 'date-time' },
                    message: { type: 'string' },
                    pulls: {
                      type: 'array',
                      description:
                        'Every image pulled by this update, Core Hub first',
                      items: PULL_SCHEMA,
                    },
                    pull: PULL_SCHEMA,
                  },
                },
                systemInfo: {
                  type: 'object',
                  description: 'Host system information',
                  properties: {
                    ncpu: {
                      type: 'number',
                      description: 'Number of CPUs available',
                    },
                    memTotal: {
                      type: 'number',
                      description: 'Total memory in bytes',
                    },
                  },
                },
                containers: {
                  type: 'array',
                  description: 'List of containers',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string', description: 'Container ID' },
                      type: {
                        type: 'string',
                        enum: ['agent', 'module', 'unknown'],
                        description: 'Container classification',
                      },
                      persisted: {
                        type: 'boolean',
                        description: 'Whether container is persisted',
                      },
                      agentId: {
                        type: 'string',
                        description: 'Agent ID',
                      },

                      service: {
                        type: 'object',
                        description:
                          'Service definition (docker-compose style)',
                        properties: {
                          image: { type: 'string' },
                          restart: { type: 'string' },
                          deploy: {
                            type: 'object',
                            // Swarm stack files carry replicas, placement,
                            // labels, update_config...
                            additionalProperties: true,
                            properties: {
                              resources: {
                                type: 'object',
                                properties: {
                                  reservations: {
                                    type: 'object',
                                    properties: {
                                      cpus: { type: 'number' },
                                      memory: { type: 'string' },
                                    },
                                  },
                                  limits: {
                                    type: 'object',
                                    properties: {
                                      cpus: { type: 'number' },
                                      memory: { type: 'string' },
                                    },
                                  },
                                },
                              },
                            },
                          },
                          labels: {
                            type: 'object',
                            additionalProperties: true,
                          },
                          environment: {
                            type: 'object',
                            additionalProperties: true,
                          },
                          ports: {
                            type: 'array',
                            items: {
                              type: 'object',
                              properties: {
                                host: { type: 'string' },
                                container: { type: 'string' },
                                protocol: {
                                  type: 'string',
                                  enum: ['tcp', 'udp'],
                                },
                              },
                            },
                          },
                          volumes: {
                            type: 'array',
                            items: {
                              type: 'object',
                              properties: {
                                host: { type: 'string' },
                                container: { type: 'string' },
                                opts: { type: 'string', enum: ['rw', 'ro'] },
                              },
                            },
                          },
                        },
                      },

                      info: {
                        type: 'object',
                        description: 'Runtime container information',
                        properties: {
                          id: { type: 'string' },
                          name: { type: 'string' },
                          image: { type: 'string' },
                          imageID: { type: 'string' },
                          tag: {
                            description:
                              'Deprecated: use parsedImage.tag instead',
                            deprecated: true,
                          },
                          parsedImage: {
                            type: 'object',
                            description: 'Parsed Docker image details',
                            properties: {
                              registry: { type: 'string' },
                              repository: { type: 'string' },
                              tag: { type: 'string' },
                              fullName: { type: 'string' },
                              original: { type: 'string' },
                              imageName: { type: 'string' },
                            },
                          },
                          command: { type: 'string' },
                          created: { type: 'number' },
                          state: { type: 'string' },
                          status: { type: 'string' },
                          ports: {
                            type: 'array',
                            items: {
                              type: 'object',
                              properties: {
                                ip: { type: 'string' },
                                privatePort: { type: 'number' },
                                publicPort: { type: 'number' },
                                type: { type: 'string' },
                              },
                            },
                          },
                          labels: {
                            type: 'object',
                            additionalProperties: true,
                          },
                          hostConfig: {
                            type: 'object',
                            properties: {
                              networkMode: { type: 'string' },
                            },
                            additionalProperties: true,
                          },
                          networkSettings: {
                            type: 'object',
                            properties: {
                              networks: {
                                type: 'object',
                                additionalProperties: {
                                  type: 'object',
                                  properties: {
                                    networkID: { type: 'string' },
                                    endpointID: { type: 'string' },
                                    gateway: { type: 'string' },
                                    iPAddress: { type: 'string' },
                                    iPPrefixLen: { type: 'number' },
                                    macAddress: { type: 'string' },
                                  },
                                },
                              },
                            },
                          },
                          mounts: {
                            type: 'array',
                            items: {
                              type: 'object',
                              properties: {
                                type: { type: 'string' },
                                source: { type: 'string' },
                                destination: { type: 'string' },
                                mode: { type: 'string' },
                                rw: { type: 'boolean' },
                                propagation: { type: 'string' },
                                name: { type: 'string' },
                                driver: { type: 'string' },
                              },
                            },
                          },
                          swarm: {
                            type: 'object',
                            description:
                              'Swarm mode only: the service behind this container',
                            additionalProperties: true,
                            properties: {
                              serviceId: { type: 'string' },
                              node: { type: 'string' },
                              replicas: {
                                type: 'number',
                                description: 'Tasks running now',
                              },
                              desiredReplicas: { type: 'number' },
                              updateState: { type: 'string' },
                            },
                          },
                        },
                        additionalProperties: true,
                      },
                    },
                    required: ['id', 'persisted'],
                  },
                },
              },
            },
          },
          500: {
            type: 'object',
            properties: {
              success: { type: 'boolean' },
              error: { type: 'string' },
              details: { type: 'string' },
              diagnosis: DIAGNOSIS_REPLY_PROPERTY,
            },
          },
        },
        503: CONTROL_OPERATION_REPLY_SCHEMA,
      },
    },
    handler: listContainers,
  });

  fastify.post('/containers', {
    schema: {
      tags: ['containers'],
      summary: 'Execute action on containers',
      description: `Performs the specified action (${containerActions.map(possibleAction => `${possibleAction}`)}) on one or more containers`,
      body: {
        type: 'object',
        required: ['action', 'ids'],
        properties: {
          action: {
            type: 'string',
            enum: containerActions,
            description: 'The action to perform on the containers',
          },
          ids: {
            type: 'array',
            items: { type: 'string' },
            minItems: 0,
            description: 'Array of container NAMEs to perform the action on',
          },
          releaseChannel: {
            type: 'string',
            enum: releaseChannelTypes,
            description: `Specify release channel between : (${releaseChannelTypes.map(channel => `${channel}`)})`,
          },
          drainTimeoutSeconds: {
            type: 'integer',
            minimum: 30,
            description:
              'Update only: how long, in seconds, the pipelines may take to enter maintenance mode before Core Hub changes. Shortens UPDATE_MAINTENANCE_DRAIN_TIMEOUT_SECONDS for this update, never lengthens it.',
          },
          pairRunId: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            description:
              'Update only: the ID of a disaster-recovery pair update cycle. With it, Core Hub and Chronos are updated on a host whose Core Hub reports STANDBY on its control port, without draining pipelines (a standby runs none and serves no REST API); the active site is still refused with 409.',
          },
          allowDowngrade: {
            type: 'array',
            items: { type: 'string' },
            description:
              "Update only: services that may move to an older version than the one they run. A channel offering an older version (a beta catalog row behind GA) is otherwise refused for that service, with the reason in its item, and the rest of the update goes on. Core Hub's id also covers the agents.",
          },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            success: {
              type: 'boolean',
              const: true,
            },
            data: {
              type: 'object',
              properties: {
                pruneError: { type: 'string' },
                pruneResult: {
                  type: 'string',
                },
                containers: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: {
                        type: 'string',
                        description: 'Container NAME',
                      },
                      status: {
                        type: 'string',
                        enum: ['OK', 'ERROR'],
                        description: 'Action execution status',
                      },
                      message: {
                        type: 'string',
                        description: 'Result message or error description',
                      },
                      pausedPipelines: {
                        type: 'array',
                        items: { type: 'string' },
                        description:
                          "Core Hub's item of an update: the pipelines put in maintenance mode before its image changed (only those that were running)",
                      },
                      resumedPipelines: {
                        type: 'array',
                        items: { type: 'string' },
                        description:
                          "Core Hub's item of an update: the pipelines taken out of maintenance mode once Core Hub was stable again, or rolled back",
                      },
                    },
                  },
                },
              },
            },
          },
        },
        409: {
          description:
            'A different container action is already running (one at a time). A retry of the same action on the same ids joins the running one instead. The Retry-After header says when to ask again. Also the answer to an update of Core Hub or Chronos (or "update all") on a host whose Core Hub runs in a disaster-recovery pair, unless the request carries pairRunId and that Core Hub reports STANDBY: nothing is pulled or written, `details` points to the upgrade procedure, with the reason in front when a pairRunId was refused. Also an update including Core Hub whose running pipelines did not enter maintenance mode within UPDATE_MAINTENANCE_DRAIN_TIMEOUT_SECONDS: no image changed, the pipelines paused for it resumed, `details` names them.',
          type: 'object',
          properties: {
            success: { type: 'boolean', const: false },
            error: { type: 'string', description: 'Error message' },
            details: {
              type: 'string',
              description:
                'Which action is running and since when, or the disaster-recovery upgrade procedure to follow',
            },
          },
          additionalProperties: false,
        },
        502: {
          description:
            'An update including Core Hub, refused because Core Hub could not list its pipelines or put a running one in maintenance mode: no image changed, the pipelines paused for it resumed.',
          type: 'object',
          properties: {
            success: { type: 'boolean', const: false },
            error: { type: 'string', description: 'Error message' },
            details: {
              type: 'string',
              description: "Core Hub's answer, and what was resumed",
            },
          },
          additionalProperties: true,
        },
        503: {
          description:
            'An update including Core Hub, refused because Core Hub did not answer within UPDATE_MAINTENANCE_DRAIN_TIMEOUT_SECONDS: no pipeline paused, no image changed (UPDATE_PIPELINE_MAINTENANCE=false updates a Core Hub that is down). Or: the conductor is updating itself (only restart is accepted until it is back), or the MOLO17 update service is down, or Gluesync Control is updating, restoring or rolling back the stack and a write of the compose file was refused for it (`diagnosis.code` CONTROL_OPERATION_RUNNING: nothing more is written, try again when it has finished). `diagnosis.owner` tells which.',
          type: 'object',
          properties: {
            success: { type: 'boolean', const: false },
            error: { type: 'string', description: 'Error message' },
            details: {
              type: 'string',
              description: 'Additional error details',
            },
            diagnosis: { type: 'object', additionalProperties: true },
          },
          additionalProperties: true,
        },
        507: DISK_FULL_REPLY_SCHEMA,
        500: {
          type: 'object',
          properties: {
            success: {
              type: 'boolean',
              const: false,
            },
            error: {
              type: 'string',
              description: 'Error message',
            },
            details: {
              type: 'string',
              description: 'Additional error details',
            },
            diagnosis: DIAGNOSIS_REPLY_PROPERTY,
          },
          additionalProperties: false,
        },
      },
    },
    preHandler: [requireContainerAction()],
    preValidation: (request, reply, done) => {
      const body = request.body as {
        action: ContainerActions;
        ids: ReadonlyArray<string>;
        releaseChannel?: string;
        allowDowngrade?: ReadonlyArray<string>;
      };

      const normalizedReleaseChannel = normalizeReleaseChannel(
        body.releaseChannel,
      );

      if (body.releaseChannel && !normalizedReleaseChannel) {
        reply.code(500).send({
          success: false,
          error: 'Invalid releaseChannel',
          details: `Allowed values: ${releaseChannelTypes.join(', ')}`,
        });

        // Answering from the hook ends the request: no done
        return;
      }

      // eslint-disable-next-line functional/immutable-data
      request.body = {
        ...body,
        releaseChannel: normalizedReleaseChannel,
      };

      done();
    },
    handler: doContainersAction,
  });
};

export default containerRoutes;
