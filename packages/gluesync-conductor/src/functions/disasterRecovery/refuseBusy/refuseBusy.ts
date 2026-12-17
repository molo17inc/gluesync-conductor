import type { FastifyReply } from 'fastify';

import type { RunningAction } from '../../../helpers/actionGate/actionGate.model';

const RETRY_AFTER_SECONDS = '60';

/** Answers 409 with Retry-After to a DR request that cannot start while another container action runs. */
const refuseBusy = (
  reply: Readonly<FastifyReply>,
  running: Readonly<RunningAction>,
): void => {
  reply.header('Retry-After', RETRY_AFTER_SECONDS);
  reply.code(409).send({
    success: false,
    error: 'Another container action is in progress',
    details: `"${running.action}" started at ${running.since}; try again when it has finished`,
  });
};

export default refuseBusy;
