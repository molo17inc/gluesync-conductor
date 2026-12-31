import type { ProxyCertificate } from '../proxyCertificateMaterial/proxyCertificateMaterial.model';

/** What GET /disaster-recovery/proxy-certificate answers. */
export type ProxyCertificateState = Readonly<{
  certificate: ProxyCertificate | null;
  /** DR setup (first site or join) generates a certificate by itself: DR_PROXY_CERTIFICATE is not `keep`. */
  automatic: boolean;
  canGenerate: boolean;
  /** Why `canGenerate` is false, or why `certificate` is null. */
  reason: string | null;
  warnings: ReadonlyArray<string>;
}>;

/** A bind mount of a service, both paths with forward slashes. */
export type Mount = Readonly<{ source: string; target: string }>;

/** Where the proxy reads its default certificate, as paths the Conductor can open. */
export type ProxyCertificateFiles = Readonly<{
  proxyService: string;
  certificatePath: string;
  keyPath: string;
}>;

export type LocatedFiles =
  | Readonly<{ kind: 'found'; files: ProxyCertificateFiles }>
  | Readonly<{ kind: 'unavailable'; reason: string }>;

/** What the Conductor records of the certificate it generated, next to the compose backups. */
export type GeneratedRecord = Readonly<{
  sha256: string;
  /**
   * The generated certificate it replaced, if any: the record is written before the files, so a Conductor stopped between
   * the two still knows the one left on disk as its own.
   */
  previousSha256?: string | null;
  hosts: ReadonlyArray<string>;
  generatedAt: string;
  /** Set until the proxy has restarted with it: a Conductor that finds it at its start finishes the replacement. */
  pending?: true;
}>;

/** A certificate written, and the restart of the proxy that serves it, run once the caller is answered. */
// eslint-disable-next-line functional/no-mixed-types
export type ReplacedCertificate = Readonly<{
  certificate: ProxyCertificate;
  proxyService: string;
  /** Restarts the proxy; on failure puts the previous files back, restarts it again and throws. */
  restart: () => Promise<void>;
}>;
