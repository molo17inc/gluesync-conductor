import { randomUUID } from 'node:crypto';

import {
  buildPairingPayload,
  encodePairingCode,
  generateSecret,
  validateFirstSiteRequest,
} from '../../../helpers/disasterRecoveryPairing/disasterRecoveryPairing';
import {
  probeWitness,
  witnessWarnings,
} from '../../../helpers/disasterRecoveryWitness/disasterRecoveryWitness';
import { refuseSetup } from '../refuseDisasterRecovery/refuseDisasterRecovery';
import runDisasterRecoveryChange from '../runDisasterRecoveryChange/runDisasterRecoveryChange';
import { readComposeFile } from '../../../helpers/composeFile/readComposeFile/readComposeFile';
import {
  ensureSiteProxyCertificate,
  siteProxyRestarting,
} from '../../../helpers/proxyCertificate/proxyCertificate';
import type {
  DisasterRecoveryHandler,
  FirstSiteBody,
} from '../disasterRecovery.model';

/**
 * Sets this site up as the first of a pair: it keeps its data and starts active. The
 * answer carries the pairing code for the second site, which holds the shared secret of the
 * pair: it is returned once and never logged. In witness mode the witness is probed: it usually
 * does not run yet, as it starts with the secret this setup generates, so an answer that is
 * missing is a warning in the reply (`warnings`), not a refusal. The probe runs after the host
 * checks, under the lock of the container actions.
 */
const setupFirstSite: DisasterRecoveryHandler = async (request, reply) => {
  const checked = validateFirstSiteRequest(request.body as FirstSiteBody);

  if (!checked.valid) {
    reply.code(400).send({
      success: false,
      error: 'Invalid disaster recovery setup',
      details: checked.problems.join('; '),
    });
    return;
  }

  const { thisSite, peerSite, failoverMode, witnessUrl, leaseTtlSeconds } =
    checked.value;
  const sharedSecret = generateSecret();
  const adminToken = generateSecret();
  const pairingCode = encodePairingCode(
    buildPairingPayload(sharedSecret, checked.value),
  );

  await runDisasterRecoveryChange(request, reply, {
    action: 'dr-setup-first',
    refuse: refuseSetup,
    // The witness is probed once the host is known to take the change, under the lock, before anything is written
    preflight: async () => ({
      refusal: null,
      data: {
        warnings:
          witnessUrl === null
            ? []
            : witnessWarnings(witnessUrl, await probeWitness(witnessUrl)),
      },
    }),
    change: {
      kind: 'enable',
      variables: {
        nodeId: thisSite.nodeId,
        peerUrl: peerSite.url,
        failoverMode,
        witnessUrl,
        leaseTtlSeconds,
        sharedSecret,
        setupId: randomUUID(),
        adminToken,
        bootstrapActive: true,
        pairing: { thisSiteUrl: thisSite.url, peerNodeId: peerSite.nodeId },
      },
    },
    alsoRestarting: async () =>
      siteProxyRestarting(await readComposeFile({ raw: true }), thisSite.url),
    afterRecreate: async () =>
      ensureSiteProxyCertificate(
        await readComposeFile({ raw: true }),
        thisSite.url,
      ),
    accepted: restarting => ({
      pairingCode,
      operatorToken: adminToken,
      restarting,
    }),
  });
};

export default setupFirstSite;
