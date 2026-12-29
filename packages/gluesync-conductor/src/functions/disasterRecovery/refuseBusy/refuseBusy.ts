import type { FastifyReply } from 'fastify';

import type { RunningAction } from '../../../helpers/actionGate/actionGate.model';
import describeBusy from '../../../helpers/actionGate/describeBusy';
import { getLogger } from '../../../utils/logger';

// Seconds a refused caller should wait before asking again: a recreate and the stability window of Core Hub
const RETRY_AFTER_SECONDS = '60';

/** Answers 409 with Retry-After to a DR request that cannot start while another container action runs, and logs it. */
const refuseBusy = (
  reply: Readonly<FastifyReply>,
  running: Readonly<RunningAction>,
  requested: string,
): void => {
  getLogger().warn(
    { running, requested },
    '[disaster-recovery] refused: a container action is running',
  );
  reply.header('Retry-After', RETRY_AFTER_SECONDS);
  reply.code(409).send({
    success: false,
    error: 'Another container action is in progress',
    details: describeBusy(running),
  });
};

export default refuseBusy;
