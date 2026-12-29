import { FastifyRequest } from 'fastify';

import fetchAgentInfo from '../../helpers/agentInfo/agentInfo';
import { readComposeFile } from '../../helpers/composeFile/readComposeFile/readComposeFile';
import writeComposeFile from '../../helpers/composeFile/writeComposeFile/writeComposeFile';
import isCoreHubDevModeOn from '../../helpers/devMode/coreHubDevMode';
import { dockerAnswerLimit } from '../../helpers/dockerode/dockerAnswer/dockerAnswer';
import getCurrentVersion from '../../helpers/getCurrentVersion/getCurrentVersion';
import buildModeUnknownReply from '../../helpers/orchestrator/buildModeUnknownReply/buildModeUnknownReply';
import getOrchestrator, {
  getDecidedOrchestrator,
} from '../../helpers/orchestrator/getOrchestrator/getOrchestrator';
import parseImage from '../../helpers/parseImage/parseImage';
import normalizeReleaseChannel from '../../helpers/normalizeReleaseChannel/normalizeReleaseChannerl';
import {
  validateChannelOverrides,
  withChannelOverrides,
} from '../../helpers/releaseChannel/channelOverrides/channelOverrides';
import stackServiceType from '../../helpers/swarm/stackServiceType/stackServiceType';
import { LabelPrefix, RawComposeFile } from '../../models/composeFile.model';
import { ReleaseChannelTypes } from '../../models/conductor.model';
import buildUpdateChannelsView from './buildUpdateChannelsView';
import {
  GetUpdateChannelsHandler,
  PutUpdateChannelsHandler,
  UpdateChannelsView,
} from './updateChannels.model';

const isWindows = process.env.IS_WINDOWS?.toLowerCase() === 'true';
const windowsYear = process.env.WINDOWS_YEAR;

const callerOf = (req: Readonly<FastifyRequest>) => ({
  authorization: req.headers.authorization,
  cookie: req.headers.cookie,
});

const serviceTypeReader =
  (composeJson: Readonly<Partial<RawComposeFile>>, swarm: boolean) =>
  (id: string): string | undefined => {
    const service = composeJson.services?.[id];
    if (!service) {
      return undefined;
    }
    if (swarm) {
      return stackServiceType(id, service);
    }
    const { labels } = service;
    const label = Array.isArray(labels)
      ? labels
          .find(l => l.startsWith(`${LabelPrefix.CONDUCTOR}.type=`))
          ?.split('=')[1]
      : (labels as Readonly<Record<string, unknown>> | undefined)?.[
          `${LabelPrefix.CONDUCTOR}.type`
        ];
    return label === undefined || label === null ? undefined : String(label);
  };

const view = async (
  req: Readonly<FastifyRequest>,
  releaseChannel: ReleaseChannelTypes,
  devMode: boolean,
): Promise<UpdateChannelsView> => {
  // One limit for everything the view asks Docker
  const limit = dockerAnswerLimit();
  const composeJson = await readComposeFile({ raw: true });
  const swarm = (await getOrchestrator(req.server.docker)).mode === 'swarm';
  const serviceTypeOf = serviceTypeReader(composeJson, swarm);

  return buildUpdateChannelsView({
    composeJson,
    devMode,
    releaseChannel,
    serviceTypeOf,
    running: id =>
      getCurrentVersion(req.server.docker, composeJson, id, true, limit),
    catalog: id => {
      const { shortImageName } = parseImage(composeJson.services?.[id]?.image);
      const name =
        isWindows && windowsYear && serviceTypeOf(id) === 'third-party'
          ? `${shortImageName}-win-${windowsYear}`
          : shortImageName;
      return fetchAgentInfo(name);
    },
  });
};

const channelOf = (value: string | undefined): ReleaseChannelTypes =>
  normalizeReleaseChannel(value) ?? 'ga';

/** GET /update-channels: what an update would take, component by component. */
export const getUpdateChannels: GetUpdateChannelsHandler = async (
  req,
  reply,
) => {
  const devMode = await isCoreHubDevModeOn(callerOf(req));
  const data = await view(req, channelOf(req.query.releaseChannel), devMode);

  return reply.send({ success: true, data });
};

/** PUT /update-channels: saves the per-component channels (dev mode only). */
export const putUpdateChannels: PutUpdateChannelsHandler = async (
  req,
  reply,
) => {
  if (!(await isCoreHubDevModeOn(callerOf(req)))) {
    return reply.code(403).send({
      success: false,
      error: 'Dev mode is off',
      details:
        "Per-component release channels are a dev mode feature: turn on Core Hub's dev mode (Settings, Dev mode) first",
    });
  }

  // What is saved depends on the mode: not on a guess
  const orchestrator = await getDecidedOrchestrator(req.server.docker);

  if (!orchestrator) {
    return reply.code(503).send(buildModeUnknownReply());
  }

  const composeJson = await readComposeFile({ raw: true });
  const result = validateChannelOverrides(
    req.body.overrides,
    composeJson,
    serviceTypeReader(composeJson, orchestrator.mode === 'swarm'),
  );

  if (!result.ok) {
    return reply.code(400).send({
      success: false,
      error: 'Invalid overrides',
      details: result.errors.join('; '),
    });
  }

  await writeComposeFile(withChannelOverrides(composeJson, result.overrides));
  req.log.info(
    { overrides: result.overrides },
    '[update-channels] per-component release channels saved',
  );

  const data = await view(req, channelOf(req.body.releaseChannel), true);

  return reply.send({ success: true, data });
};
