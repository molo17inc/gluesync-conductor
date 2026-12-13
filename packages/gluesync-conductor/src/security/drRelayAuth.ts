import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Requests a disaster-recovery pair relays to this Conductor: while this
 * site's Core Hub is a standby it serves no API, so the active Core Hub of the
 * pair authorizes the user itself and forwards the update cycle here
 * (gluesync-kotlin DrPeerModuleRelay). Such a request carries no user
 * credential; it is signed with the shared secret of the pair in the
 * X-GS-DR-Auth header, in the format of the Core Hub's DrHmac:
 *
 *   <epochSeconds>.<nodeId>.<nonce>.<hex HMAC-SHA256(secret,
 *     "request\n<ts>\n<nodeId>\n<nonce>\n<METHOD>\n<path>\n<sha256hex(body)>")>
 *
 * where path is the URL this Conductor receives, with its query. A header is
 * accepted once, within MAX_SKEW_SECONDS of the local clock, and during the
 * first MAX_SKEW_SECONDS after the start not when signed before it.
 */
export const DR_AUTH_HEADER = 'x-gs-dr-auth';
export const DR_RELAY_USER_HEADER = 'x-gs-dr-relay-user';
export const DR_RELAY_ROLE_HEADER = 'x-gs-dr-relay-role';
export const MAX_SKEW_SECONDS = 60;
const MAX_REMEMBERED = 10_000;
const HEADER_PARTS = 4;
const SEGMENT = '[A-Za-z0-9._-]+';
const GET_ENDPOINTS: readonly RegExp[] = [
  /^\/containers$/,
  /^\/health$/,
  /^\/version$/,
  new RegExp(`^/services/${SEGMENT}/version(/${SEGMENT})?$`),
];

/**
 * Whether method and url (with its query) are one of the endpoints a relayed
 * request may reach: the reads of an update cycle, and POST /containers, whose
 * action must be update (checked on the body, see isRelayedBodyAllowed).
 */
export const isRelayedEndpoint = (method: string, url: string): boolean => {
  const path = url.split('?')[0];
  if (path.split('/').some(s => s === '.' || s === '..')) {
    return false;
  }
  const verb = method.toUpperCase();
  if (verb === 'GET') {
    return GET_ENDPOINTS.some(re => re.test(path));
  }
  return verb === 'POST' && path === '/containers';
};

/** Whether the parsed body of a relayed request is allowed: only update. */
export const isRelayedBodyAllowed = (method: string, body: unknown): boolean =>
  method.toUpperCase() === 'GET' ||
  (body as { action?: unknown } | null | undefined)?.action === 'update';

const sha256Hex = (body: Buffer): string =>
  createHash('sha256').update(body).digest('hex');

export interface DrHmacVerifierOptions {
  sharedSecret: string;
  /** This site's GS_DR_NODE_ID, when known: a header of its own is refused. */
  nodeId?: string;
  /** Epoch seconds; tests replace it. */
  clock?: () => number;
  /** Monotonic milliseconds; tests replace it. */
  monotonicMs?: () => number;
}

export class DrHmacVerifier {
  private readonly seen = new Map<string, number>();
  private readonly clock: () => number;
  private readonly monotonicMs: () => number;
  private readonly startedAt: number;
  private readonly startedAtMs: number;

  constructor(private readonly options: DrHmacVerifierOptions) {
    this.clock = options.clock ?? ((): number => Math.floor(Date.now() / 1000));
    this.monotonicMs = options.monotonicMs ?? ((): number => performance.now());
    this.startedAt = this.clock();
    this.startedAtMs = this.monotonicMs();
  }

  /** The signature of a request, as the Core Hub's DrHmac.computeSignature. */
  static signature(
    sharedSecret: string,
    parts: Readonly<{ ts: string; signer: string; nonce: string }>,
    method: string,
    path: string,
    body: Buffer,
  ): string {
    const canonical = [
      'request',
      parts.ts,
      parts.signer,
      parts.nonce,
      method.toUpperCase(),
      path,
      sha256Hex(body),
    ].join('\n');
    return createHmac('sha256', sharedSecret).update(canonical).digest('hex');
  }

  /** Whether header signs exactly this request, in the window, and is new. */
  verify(
    header: string | undefined,
    method: string,
    path: string,
    body: Buffer = Buffer.alloc(0),
  ): boolean {
    const parts = header?.split('.');
    if (parts?.length !== HEADER_PARTS) {
      return false;
    }
    const [ts, signer, nonce, signature] = parts;
    if (!/^\d+$/.test(ts) || signer === this.options.nodeId) {
      return false;
    }
    const seconds = Number(ts);
    const now = this.clock();
    if (Math.abs(now - seconds) > MAX_SKEW_SECONDS) {
      return false;
    }
    if (seconds < this.startedAt && this.isStarting()) {
      return false;
    }
    const expected = Buffer.from(
      DrHmacVerifier.signature(
        this.options.sharedSecret,
        { ts, signer, nonce },
        method,
        path,
        body,
      ),
    );
    const given = Buffer.from(signature);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return false;
    }
    return this.firstSeen(signature, seconds, now);
  }

  private isStarting(): boolean {
    return this.monotonicMs() - this.startedAtMs < MAX_SKEW_SECONDS * 1000;
  }

  private firstSeen(signature: string, seconds: number, now: number): boolean {
    for (const [key, at] of this.seen) {
      if (at < now - MAX_SKEW_SECONDS) {
        this.seen.delete(key);
      }
    }
    if (this.seen.has(signature)) {
      return false;
    }
    if (this.seen.size >= MAX_REMEMBERED) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) {
        this.seen.delete(oldest);
      }
    }
    this.seen.set(signature, seconds);
    return true;
  }
}

let verifier: DrHmacVerifier | null | undefined;

/**
 * The verifier of this Conductor, null when GS_DR_SHARED_SECRET is unset: the
 * signature path is then off and every request goes through the user check.
 */
export const getDrVerifier = (): DrHmacVerifier | null => {
  if (verifier === undefined) {
    const sharedSecret = process.env.GS_DR_SHARED_SECRET?.trim();
    verifier = sharedSecret
      ? new DrHmacVerifier({
          sharedSecret,
          nodeId: process.env.GS_DR_NODE_ID?.trim() || undefined,
        })
      : null;
  }
  return verifier;
};

/** Tests only: forget the verifier, or set one. */
export const resetDrVerifier = (next?: DrHmacVerifier | null): void => {
  verifier = next;
};
