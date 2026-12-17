import buildLocalErrorReply from '../../../diagnosis/buildLocalErrorReply';
import type { ActionOutcome } from '../../../helpers/actionGate/actionGate.model';
import { readComposeFile } from '../../../helpers/composeFile/readComposeFile/readComposeFile';
import describeFailure from '../../../helpers/describeFailure/describeFailure';
import buildModeUnknownReply from '../../../helpers/orchestrator/buildModeUnknownReply/buildModeUnknownReply';
import { getDecidedOrchestrator } from '../../../helpers/orchestrator/getOrchestrator/getOrchestrator';
import { replaceProxyCertificate } from '../../../helpers/proxyCertificate/proxyCertificate';
import { ProxyCertificateRefusal } from '../../../helpers/proxyCertificate/proxyCertificate.errors';
import type { ReplacedCertificate } from '../../../helpers/proxyCertificate/proxyCertificate.model';
import { validateHosts } from '../../../helpers/proxyCertificateMaterial/proxyCertificateMaterial';
import deferred from '../../../utils/deferred';
import { getLogger } from '../../../utils/logger';
import { enterContainerAction } from '../../container/doContainersAction/doContainersAction';
import type { DoContainersActionResponse } from '../../container/doContainersAction/doContainersAction.model';
import type {
  DisasterRecoveryHandler,
  DisasterRecoveryReplyBody,
} from '../disasterRecovery.model';
import { whenFlushed } from '../runDisasterRecoveryChange/runDisasterRecoveryChange';

export const PROXY_CERTIFICATE_ACTION = 'dr-proxy-certificate';

const FAILED = 'Failed to replace the certificate of the reverse proxy';
const REFUSED = 'The certificate of the reverse proxy cannot be replaced';
const SWARM =
  'On Swarm the reverse proxy reads its certificate from Swarm secrets, which the Conductor does not change.';
const RETRY_AFTER_SECONDS = '30';

type Reply = Readonly<{ statusCode: number; body: DisasterRecoveryReplyBody }>;

const errorReply = (
  statusCode: number,
  error: string,
  details: string,
): Reply => ({
  statusCode,
  body: { success: false, error, details },
});

const failureReply = (error: unknown): Reply => {
  if (error instanceof ProxyCertificateRefusal) {
    return errorReply(409, REFUSED, error.message);
  }

  return (
    buildLocalErrorReply(error, FAILED) ??
    errorReply(500, FAILED, describeFailure(error))
  );
};

const done = (): ActionOutcome<DoContainersActionResponse> => ({
  statusCode: 200,
  body: { success: true, data: { containers: [] } },
});

/**
 * Generates a certificate for the hosts of the body and puts it in place of the default
 * certificate of the reverse proxy, under the lock of the container actions; answers 202 with
 * it, and restarts the proxy only once the answer is out, since the caller reaches the Conductor
 * through that proxy. A failed restart puts the previous certificate back and is logged.
 */
const postProxyCertificate: DisasterRecoveryHandler = async (
  request,
  reply,
) => {
  const logger = getLogger();
  const checked = validateHosts(
    (request.body as { hosts?: unknown } | undefined)?.hosts,
  );

  if (!checked.valid) {
    reply.code(400).send({
      success: false,
      error: 'Invalid hosts',
      details: checked.problems.join('; '),
    });
    return;
  }

  const answer = deferred<Reply>();
  const flushed = deferred<undefined>();

  const perform = async (): Promise<
    ActionOutcome<DoContainersActionResponse>
  > => {
    try {
      const orchestrator = await getDecidedOrchestrator(request.server.docker);

      if (!orchestrator) {
        answer.resolve({ statusCode: 503, body: buildModeUnknownReply() });
        return done();
      }

      if (orchestrator.mode === 'swarm') {
        answer.resolve(errorReply(409, REFUSED, SWARM));
        return done();
      }

      const replaced: ReplacedCertificate = await replaceProxyCertificate(
        await readComposeFile({ raw: true }),
        checked.hosts,
      );

      answer.resolve({
        statusCode: 202,
        body: {
          success: true,
          data: {
            certificate: replaced.certificate,
            restarting: [replaced.proxyService],
          },
        },
      });
      await flushed.promise;
      await replaced.restart().catch((error: unknown) => {
        logger.error(
          { error },
          '[proxy-certificate] the reverse proxy did not restart with the new certificate: the previous one is back',
        );
      });
    } catch (error) {
      logger.error({ error }, `[proxy-certificate] ${FAILED}`);
      answer.resolve(failureReply(error));
    }

    return done();
  };

  const entry = enterContainerAction(
    { action: PROXY_CERTIFICATE_ACTION, ids: [] },
    perform,
  );

  if (entry.kind !== 'started') {
    const { running } = entry;

    reply.header('Retry-After', RETRY_AFTER_SECONDS);
    reply.code(409).send({
      success: false,
      error: 'Another container action is in progress',
      details: `"${running.action}" started at ${running.since}; try again when it has finished`,
    });
    return;
  }

  const outcome = await answer.promise;

  try {
    reply.code(outcome.statusCode).send(outcome.body);
  } finally {
    if (outcome.statusCode === 202) {
      whenFlushed(reply)
        .catch((error: unknown) => {
          logger.error(
            { error },
            '[proxy-certificate] could not tell when the reply was flushed',
          );
        })
        .finally(() => flushed.resolve(undefined));
    }
  }
};

export default postProxyCertificate;
