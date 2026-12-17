import buildLocalErrorReply from '../../../diagnosis/buildLocalErrorReply';
import describeFailure from '../../../helpers/describeFailure/describeFailure';
import buildModeUnknownReply from '../../../helpers/orchestrator/buildModeUnknownReply/buildModeUnknownReply';
import { getDecidedOrchestrator } from '../../../helpers/orchestrator/getOrchestrator/getOrchestrator';
import { inspectProxyCertificate } from '../../../helpers/proxyCertificate/proxyCertificate';
import { readComposeFile } from '../../../helpers/composeFile/readComposeFile/readComposeFile';
import { getLogger } from '../../../utils/logger';
import type { DisasterRecoveryHandler } from '../disasterRecovery.model';

const READ_FAILED = 'Failed to read the certificate of the reverse proxy';

/** The certificate the reverse proxy of this site serves, and whether the Conductor may replace it. Never a key. */
const getProxyCertificate: DisasterRecoveryHandler = async (request, reply) => {
  try {
    const orchestrator = await getDecidedOrchestrator(request.server.docker);

    if (!orchestrator) {
      reply.code(503).send(buildModeUnknownReply());
      return;
    }

    const state = await inspectProxyCertificate(
      orchestrator.mode === 'swarm' ? {} : await readComposeFile({ raw: true }),
      orchestrator.mode,
    );

    reply.code(200).send({ success: true, data: state });
  } catch (error) {
    getLogger().error({ error }, `[proxy-certificate] ${READ_FAILED}`);

    const local = buildLocalErrorReply(error, READ_FAILED);

    if (local) {
      reply.code(local.statusCode).send(local.body);
      return;
    }

    reply.code(500).send({
      success: false,
      error: READ_FAILED,
      details: describeFailure(error),
    });
  }
};

export default getProxyCertificate;
