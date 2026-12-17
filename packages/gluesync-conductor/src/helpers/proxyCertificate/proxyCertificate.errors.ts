/* eslint-disable import/prefer-default-export, functional/no-classes, functional/no-this-expressions -- Error subclass so callers can tell this failure apart */

/** The proxy serves a certificate the Conductor must not replace, or cannot: a 409. The message is safe to show. */
export class ProxyCertificateRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProxyCertificateRefusal';
  }
}

export const SWARM_REASON =
  'On Swarm the reverse proxy reads its certificate from Swarm secrets, which the Conductor does not change.';
