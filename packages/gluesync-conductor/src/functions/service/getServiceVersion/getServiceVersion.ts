import {
  GetServiceVersionHandler,
  GetServiceVersionParams,
} from './getServiceVersion.model';
import { castObject } from '../../../helpers/composeFile/extractKeyValue/extractKeyValue';
import { readComposeFile } from '../../../helpers/composeFile/readComposeFile/readComposeFile';
import fetchAgentInfo from '../../../helpers/agentInfo/agentInfo';
import { isImageNotPublished } from '../../../helpers/agentInfo/agentInfo.errors';
import parseImage from '../../../helpers/parseImage/parseImage';
import { ReleaseChannelTypes } from '../../../models/conductor.model';
import getVersionByChannel from '../../../helpers/releaseChannel/getVersionByChannel';
import { ComposeService, LabelPrefix } from '../../../models/composeFile.model';
import getOrchestrator from '../../../helpers/orchestrator/getOrchestrator/getOrchestrator';
import conductorUpdateRefusal from '../../../helpers/swarm/conductorUpdateRefusal/conductorUpdateRefusal';
import stackServiceType from '../../../helpers/swarm/stackServiceType/stackServiceType';
import { THIRD_PARTY_SERVICES } from '../../../helpers/fetchAllServicesInCompose/fetchAllServicesInCompose.model';
import { getLogger } from '../../../utils/logger';
import { dockerAnswerLimit } from '../../../helpers/dockerode/dockerAnswer/dockerAnswer';
import waitForDockerDaemon from '../../../helpers/dockerode/waitForDockerDaemon/waitForDockerDaemon';
import isTransientDockerConnError from '../../../helpers/dockerode/isTransientDockerConnError/isTransientDockerConnError';
import fetchChangelogInfo from '../../../helpers/fetchChangelogInfo/fetchChangelogInfo';
import getCurrentVersion from '../../../helpers/getCurrentVersion/getCurrentVersion';
import buildOutboundErrorReply from '../../../diagnosis/buildOutboundErrorReply';
import normalizeUpstreamErrorBody from '../../../helpers/normalizeUpstreamErrorBody/normalizeUpstreamErrorBody';
import buildLocalErrorReply from '../../../diagnosis/buildLocalErrorReply';
import { getDisasterRecoveryUpdateBlock } from '../../../helpers/disasterRecovery/disasterRecovery';
import resolveUpdateChannels from '../../../helpers/releaseChannel/resolveUpdateChannels/resolveUpdateChannels';
import isCoreHubDevModeOn from '../../../helpers/devMode/coreHubDevMode';
import channelForService from '../../../helpers/releaseChannel/channelForService/channelForService';
import compareReleaseVersions from '../../../helpers/releaseChannel/compareReleaseVersions/compareReleaseVersions';
import planComponentUpdate from '../../../helpers/releaseChannel/planComponentUpdate/planComponentUpdate';

const logger = getLogger();

const normalizeVersion = (version: string | null): string | null =>
  version ? version.split('-')[0] : null;

const isWindows = process.env.IS_WINDOWS?.toLowerCase() === 'true';
const windowsYear = process.env.WINDOWS_YEAR;

// A third-party image has its own catalog row per Windows Server year
const catalogImageName = (
  shortImageName: string,
  isThirdParty: boolean,
): string =>
  isWindows && isThirdParty && windowsYear
    ? `${shortImageName}-win-${windowsYear}`
    : shortImageName;

// False when the Docker daemon is not answering yet (Windows pipe cold boot):
// versions are then read from compose.yml
const isDockerReady = async (
  docker: Parameters<typeof waitForDockerDaemon>[0],
  log: Readonly<{ warn: (message: string) => void }>,
): Promise<boolean> => {
  try {
    await waitForDockerDaemon(docker, logger, {
      totalTimeoutMs: 5000,
      perAttemptTimeoutMs: 800,
    });
    return true;
  } catch (error) {
    if (isTransientDockerConnError(error)) {
      log.warn(
        '[get-service-version] Docker daemon not ready — falling back to compose.yml',
      );
      return false;
    }
    throw error;
  }
};

const handler: GetServiceVersionHandler = async (req, reply) => {
  try {
    const { id, releaseChannel } = castObject<GetServiceVersionParams>(
      req.params,
    );

    // Default to "ga" if releaseChannel is not provided
    const channel: ReleaseChannelTypes =
      (releaseChannel as ReleaseChannelTypes) || 'ga';

    const composeJson = await readComposeFile();
    const service = composeJson.services?.[id];

    if (!service) {
      logger.warn({ id }, '[get-service-version] service not found');
      return reply.code(404).send({
        success: false,
        error: `Service ${id} not found in docker compose file`,
      });
    }

    const dockerReady = await isDockerReady(req.server.docker, req.log);

    const swarm = (await getOrchestrator(req.server.docker)).mode === 'swarm';

    // Per-component channels: only while Core Hub's dev mode is on
    const { selection } = await resolveUpdateChannels(
      channel,
      await readComposeFile({ raw: true }),
      () =>
        isCoreHubDevModeOn({
          authorization: req.headers.authorization,
          cookie: req.headers.cookie,
        }),
    );

    // Compose reads the label the Conductor wrote at startup. Swarm never
    // writes it, so a stack service without one is typed from its image.
    const serviceTypeOf = (
      serviceId: string,
      svc: Readonly<ComposeService> | undefined,
    ): string | number | boolean | null | undefined => {
      if (swarm) {
        return stackServiceType(serviceId, svc);
      }

      const labels = svc?.labels;

      return Array.isArray(labels)
        ? labels
            .find(l => l.startsWith(`${LabelPrefix.CONDUCTOR}.type=`))
            ?.split('=')[1]
        : labels?.[`${LabelPrefix.CONDUCTOR}.type`];
    };

    // A swarm Conductor is never offered a version that is not newer than
    // itself (the catalog's GA has no Swarm support)
    const isConductorDowngrade = (
      image: string | undefined,
      running: string | null | undefined,
      target: string | null | undefined,
    ): boolean =>
      swarm &&
      parseImage(image).shortImageName === 'conductor' &&
      conductorUpdateRefusal(running, target) !== null;

    const needsUpdate = async (
      serviceId: string,
      dockerAnswers: boolean,
    ): Promise<boolean> => {
      const svc = composeJson.services?.[serviceId];
      if (!svc) {
        return false;
      }

      const {
        shortImageName,
        tag: composeTag,
        interpolatedTag,
      } = parseImage(svc.image);

      const imageNameToFetch = catalogImageName(
        shortImageName,
        serviceTypeOf(serviceId, svc) === 'third-party',
      );

      const [svcInfo, currentVersion] = await Promise.all([
        fetchAgentInfo(imageNameToFetch),
        getCurrentVersion(
          req.server.docker,
          composeJson,
          serviceId,
          dockerAnswers,
          dockerAnswerLimit(),
        ),
      ]);

      const expectedVersion = getVersionByChannel(
        svcInfo,
        channelForService(
          selection,
          serviceId,
          String(serviceTypeOf(serviceId, svc) ?? ''),
        ).channel,
      );
      if (!expectedVersion) {
        return false;
      }

      const versionToCheck =
        normalizeVersion(currentVersion) || normalizeVersion(composeTag);

      // `image:${TAG}` has no version to compare while nothing runs
      if (interpolatedTag && !versionToCheck) {
        return false;
      }

      // An older version on the channel is no update to push for
      return (
        expectedVersion !== versionToCheck &&
        compareReleaseVersions(versionToCheck, expectedVersion) !== 'older' &&
        !isConductorDowngrade(svc.image, versionToCheck, expectedVersion)
      );
    };

    const coreHubName = process.env.CORE_HUB_NAME || 'gluesync-core-hub';
    const conductorName = process.env.CONDUCTOR_NAME || 'gluesync-conductor';
    const chronosName = process.env.CHRONOS_NAME || 'gluesync-chronos';

    const { shortImageName, tag: fallbackVersion } = parseImage(service.image);

    logger.info({ id, shortImageName }, 'fetching agent info');

    const imageNameToFetch = catalogImageName(
      shortImageName,
      serviceTypeOf(id, service) === 'third-party',
    );

    // Docker can answer the ping and hang on the rest: once it used up the
    // limit here, the sweep of the other services does not wait for it again
    const ownVersion = async () => {
      const limit = dockerAnswerLimit();
      const currentVersion = await getCurrentVersion(
        req.server.docker,
        composeJson,
        id,
        dockerReady,
        limit,
      );

      return { currentVersion, dockerHung: limit.aborted };
    };

    // The service itself first: when the backoffice does not publish its
    // image, that is the answer, and nothing else is asked about it (no
    // sweep of the other services, no changelog).
    const [{ currentVersion, dockerHung }, serviceInfo] = await Promise.all([
      ownVersion(),
      fetchAgentInfo(imageNameToFetch).catch((error: unknown) => {
        if (isImageNotPublished(error)) {
          return error;
        }
        throw error;
      }),
    ]);

    if (isImageNotPublished(serviceInfo)) {
      logger.warn(
        { id, image: serviceInfo.imageName },
        '[get-service-version] not published by the backoffice',
      );

      return reply.code(404).send({
        success: false,
        error: `Service ${id}: ${serviceInfo.message}`,
      });
    }

    const mandatoryUpdateResult = await (async () => {
      if (id !== coreHubName) {
        return {
          mandatoryUpdate: false,
          servicesToUpdate: [],
        };
      }

      const discoveredModules = Object.keys(composeJson.services || {}).filter(
        svcId => {
          const svc = composeJson.services?.[svcId];

          return serviceTypeOf(svcId, svc) === 'module';
        },
      );

      // exclude conductor and chronos so their logic remains separate
      const otherModuleServices = discoveredModules.filter(
        svcId => svcId !== conductorName && svcId !== chronosName,
      );

      const thirdPartyServices = Array.from(THIRD_PARTY_SERVICES);

      // build final list to check
      const servicesToCheck = [
        conductorName,
        chronosName,
        ...thirdPartyServices,
        ...otherModuleServices,
      ];

      const results = await Promise.all(
        servicesToCheck.map(async svcId => {
          try {
            const update = await needsUpdate(svcId, dockerReady && !dockerHung);
            return { id: svcId, needsUpdate: update };
          } catch (error) {
            if (isImageNotPublished(error)) {
              logger.info(
                { service: svcId, image: error.imageName },
                '[get-service-version] not published by the backoffice, no update on offer',
              );
            } else {
              logger.warn(
                { service: svcId, error },
                '[get-service-version] needsUpdate failed',
              );
            }

            return {
              id: svcId,
              needsUpdate: false,
            };
          }
        }),
      );

      const servicesToUpdate = results
        .filter(r => r.needsUpdate)
        .map(r => r.id);

      return {
        mandatoryUpdate: servicesToUpdate.length > 0,
        servicesToUpdate,
      };
    })();

    const actualCurrentVersion =
      normalizeVersion(currentVersion) || normalizeVersion(fallbackVersion);

    // Offered versions that would be a downgrade are left out, so no client
    // derives an update (or a changelog) from them: a catalog row behind the
    // running version is reported in `downgrade` instead
    const offered = (version: string | undefined): string | undefined =>
      isConductorDowngrade(service.image, actualCurrentVersion, version) ||
      compareReleaseVersions(actualCurrentVersion, version) === 'older'
        ? undefined
        : version;

    // This service's own channel (its override in dev mode) and what it offers
    const plan = planComponentUpdate({
      id,
      type: String(serviceTypeOf(id, service) ?? ''),
      running: actualCurrentVersion,
      catalog: serviceInfo,
      choice: selection,
    });

    const expectedVersion = offered(plan.target ?? undefined);

    const changelogData = await (async () => {
      if (!expectedVersion) {
        return undefined;
      }

      try {
        const result = await fetchChangelogInfo(
          shortImageName,
          expectedVersion,
        );

        const { id, ...data } = result;

        logger.debug({ id }, '[get-service-version] changelog fetched');

        return data;
      } catch (error) {
        logger.warn(
          {
            shortImageName,
            expectedVersion,
            error,
          },
          '[get-service-version] failed to fetch changelog',
        );

        return undefined;
      }
    })();

    // Core Hub and Chronos of a disaster-recovery pair are not updated from
    // here: the UI shows why the button is disabled
    const updateBlock = await getDisasterRecoveryUpdateBlock(composeJson, id);

    return reply.send({
      success: true,
      data: {
        currentVersion: actualCurrentVersion || fallbackVersion,
        latestVersionAlpha: offered(serviceInfo?.latestVersionAlpha),
        latestVersionBeta: offered(serviceInfo?.latestVersionBeta),
        latestVersionGA: offered(serviceInfo?.latestVersionGA),
        // The channel this service's version is read from, and why: the
        // deployment's, its own override, or Core Hub's (agents)
        releaseChannel: plan.channel,
        channelSource: plan.channelSource,
        ...(plan.decision === 'downgrade-blocked' && plan.target
          ? {
              downgrade: {
                version: plan.target,
                channel: plan.channel,
                reason: plan.reason,
              },
            }
          : {}),
        mandatoryUpdate: mandatoryUpdateResult.mandatoryUpdate,
        servicesToUpdate: mandatoryUpdateResult.servicesToUpdate,
        ...updateBlock,
        changelogData,
      },
    });
  } catch (error: any) {
    logger.error({ error }, '[get-service-version] unexpected error');

    // A compose file that is empty or corrupt is this install's own problem.
    const local = buildLocalErrorReply(
      error,
      'Unable to retrieve service version',
    );

    if (local) {
      return reply.code(local.statusCode).send(local.body);
    }

    // The backoffice's own answer for an image it does not publish.
    if (isImageNotPublished(error)) {
      return reply.code(404).send({ success: false, error: error.message });
    }

    // Failures reaching MOLO17's own services are diagnosed (who is at fault, what to do).
    // A 404 is the backoffice's answer for an image it does not publish (a custom
    // service, a Windows build), so it keeps its upstream status and body.
    const outbound = await buildOutboundErrorReply(error, undefined, {
      passThroughStatuses: [404],
    });

    if (outbound) {
      return reply.code(outbound.statusCode).send(outbound.body);
    }

    if (error?.response) {
      return reply.code(error.response.status).send({
        success: false,
        ...normalizeUpstreamErrorBody(
          error.response.data,
          'Unable to retrieve service version',
        ),
      });
    }

    return reply.code(502).send({
      success: false,
      error: 'Unable to retrieve service version',
      details: error instanceof Error ? error.message : String(error),
    });
  }
};

export default handler;
