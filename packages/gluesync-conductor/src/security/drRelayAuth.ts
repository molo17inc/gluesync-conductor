/* eslint-disable functional/immutable-data, functional/prefer-immutable-types -- the replay memory of the verifier is mutable state by nature */
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

import { readDisasterRecoveryEnv } from '../helpers/disasterRecoverySetup/disasterRecoverySetup';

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

// eslint-disable-next-line functional/no-mixed-types
export type DrHmacVerifierOptions = Readonly<{
  sharedSecret: string;
  /** This site's GS_DR_NODE_ID, when known: a header of its own is refused. */
  nodeId?: string;
  /** Epoch seconds; tests replace it. */
  clock?: () => number;
  /** Monotonic milliseconds; tests replace it. */
  monotonicMs?: () => number;
  /**
   * When the replay memory started (epoch seconds and monotonic ms), by
   * default the moment the verifier is built: a header signed earlier is
   * refused for one window, since its first use may have gone unseen.
   */
  startedAt?: Readonly<{ seconds: number; ms: number }>;
}>;

export type DrHmacVerifier = Readonly<{
  /**
   * The X-GS-DR-Auth header of the answer to the request signed with
   * requestHeader, as the Core Hub's DrHmac.signResponse: the active node passes
   * the answer back only when it verifies.
   */
  signResponse: (requestHeader: string, status: number, body: Buffer) => string;
  /** Whether header signs exactly this request, in the window, and is new. */
  verify: (
    header: string | undefined,
    method: string,
    path: string,
    body?: Buffer,
  ) => boolean;
}>;

/** The signature of a request, as the Core Hub's DrHmac.computeSignature. */
export const drRelaySignature = (
  sharedSecret: string,
  parts: Readonly<{ ts: string; signer: string; nonce: string }>,
  method: string,
  path: string,
  body: Buffer,
): string => {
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
};

/**
 * The signature of an answer, as the Core Hub's DrHmac.signResponse:
 * HMAC-SHA256(secret, "response\n<ts>\n<nodeId>\n<nonce>\n<status>\n<request
 * header>\n<sha256hex(body)>"), sent as <ts>.<nodeId>.<nonce>.<signature>.
 */
export const drRelayResponseSignature = (
  sharedSecret: string,
  parts: Readonly<{ ts: string; signer: string; nonce: string }>,
  status: number,
  requestHeader: string,
  body: Buffer,
): string => {
  const canonical = [
    'response',
    parts.ts,
    parts.signer,
    parts.nonce,
    String(status),
    requestHeader,
    sha256Hex(body),
  ].join('\n');
  return createHmac('sha256', sharedSecret).update(canonical).digest('hex');
};

/** The node id an answer is signed with when GS_DR_NODE_ID is unset. */
export const DEFAULT_RESPONSE_SIGNER = 'peer-module';

const signatureMatches = (expected: string, given: string): boolean => {
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
};

export const createDrHmacVerifier = (
  options: DrHmacVerifierOptions,
): DrHmacVerifier => {
  const clock = options.clock ?? ((): number => Math.floor(Date.now() / 1000));
  const monotonicMs = options.monotonicMs ?? ((): number => performance.now());
  const startedAt = options.startedAt?.seconds ?? clock();
  const startedAtMs = options.startedAt?.ms ?? monotonicMs();
  // Verified signatures and their timestamps, oldest first.
  const seen = new Map<string, number>();

  const isStarting = (): boolean =>
    monotonicMs() - startedAtMs < MAX_SKEW_SECONDS * 1000;

  const firstSeen = (signature: string, seconds: number, now: number) => {
    [...seen.entries()]
      .filter(([, at]) => at < now - MAX_SKEW_SECONDS)
      .forEach(([key]) => seen.delete(key));
    if (seen.has(signature)) {
      return false;
    }
    const oldest = seen.keys().next().value;
    if (seen.size >= MAX_REMEMBERED && oldest !== undefined) {
      seen.delete(oldest);
    }
    seen.set(signature, seconds);
    return true;
  };

  const verify: DrHmacVerifier['verify'] = (
    header,
    method,
    path,
    body = Buffer.alloc(0),
  ) => {
    const parts = header?.split('.');
    if (parts?.length !== HEADER_PARTS) {
      return false;
    }
    const [ts, signer, nonce, signature] = parts;
    if (!/^\d+$/.test(ts) || signer === options.nodeId) {
      return false;
    }
    const seconds = Number(ts);
    const now = clock();
    const outOfWindow = Math.abs(now - seconds) > MAX_SKEW_SECONDS;
    const beforeStart = seconds < startedAt && isStarting();
    if (outOfWindow || beforeStart) {
      return false;
    }
    const expected = drRelaySignature(
      options.sharedSecret,
      { ts, signer, nonce },
      method,
      path,
      body,
    );
    return (
      signatureMatches(expected, signature) &&
      firstSeen(signature, seconds, now)
    );
  };

  const signResponse: DrHmacVerifier['signResponse'] = (
    requestHeader,
    status,
    body,
  ) => {
    const ts = String(clock());
    const signer = options.nodeId ?? DEFAULT_RESPONSE_SIGNER;
    const nonce = randomBytes(16).toString('hex');
    const signature = drRelayResponseSignature(
      options.sharedSecret,
      { ts, signer, nonce },
      status,
      requestHeader,
      body,
    );
    return `${ts}.${signer}.${nonce}.${signature}`;
  };

  return { verify, signResponse };
};

/** The variables of this site's DR env file, undefined when it is not there. */
export type DrEnvFileReader = () => Promise<
  Readonly<Record<string, string>> | undefined
>;

type DrRelayConfig = Readonly<{ sharedSecret: string; nodeId?: string }>;

const configFrom = (
  variables: Readonly<Record<string, string | undefined>> | undefined,
): DrRelayConfig | null => {
  const sharedSecret = variables?.GS_DR_SHARED_SECRET?.trim();
  return sharedSecret
    ? {
        sharedSecret,
        nodeId: variables?.GS_DR_NODE_ID?.trim() || undefined,
      }
    : null;
};

// One verifier per secret and node id, so its replay memory lasts across
// requests and a setup, a join or a disable of the pair takes effect at once.
const verifiers = new Map<string, DrHmacVerifier>();
// The replay memory is this process's: a verifier built later, at the first
// relayed request or for a new secret, still counts its start from here, so it
// does not refuse the first requests of an update cycle.
const processStart = new Map<'current', { seconds: number; ms: number }>([
  [
    'current',
    { seconds: Math.floor(Date.now() / 1000), ms: performance.now() },
  ],
]);
const readers = new Map<'current', DrEnvFileReader>();
const overrides = new Map<'current', DrHmacVerifier | null>();

const fingerprint = (config: DrRelayConfig): string =>
  `${config.nodeId ?? ''}\n${sha256Hex(Buffer.from(config.sharedSecret))}`;

const verifierFor = (config: DrRelayConfig): DrHmacVerifier => {
  const key = fingerprint(config);
  const known = verifiers.get(key);
  if (known) {
    return known;
  }
  verifiers.clear();
  const created = createDrHmacVerifier({
    ...config,
    startedAt: processStart.get('current'),
  });
  verifiers.set(key, created);
  return created;
};

const defaultReader: DrEnvFileReader = () => readDisasterRecoveryEnv();

/**
 * The verifier of this Conductor, null when the pair secret is unknown: the
 * signature path is then off and every request goes through the user check.
 * GS_DR_SHARED_SECRET (and GS_DR_NODE_ID) in Conductor's environment win;
 * otherwise they are read from this site's gluesync-dr.env, the 0600 file the
 * DR setup of this Conductor writes for Core Hub, so a stock pair needs no
 * change to Conductor's service. A file that cannot be read means no secret.
 * Read only for a request that carries X-GS-DR-Auth; the secret is never
 * logged.
 */
export const resolveDrVerifier = async (): Promise<DrHmacVerifier | null> => {
  if (overrides.has('current')) {
    return overrides.get('current') ?? null;
  }
  const fromEnv = configFrom(process.env);
  if (fromEnv) {
    return verifierFor(fromEnv);
  }
  const read = readers.get('current') ?? defaultReader;
  const fromFile = configFrom(await read().catch(() => undefined));
  return fromFile ? verifierFor(fromFile) : null;
};

/**
 * Tests only: forget every verifier and override (undefined), turn the path
 * off (null), or set one verifier.
 */
export const resetDrVerifier = (next?: DrHmacVerifier | null): void => {
  verifiers.clear();
  if (next === undefined) {
    overrides.delete('current');
  } else {
    overrides.set('current', next);
  }
};

/** Tests only: pretend this process started at `start`. */
export const setDrProcessStart = (
  start: Readonly<{ seconds: number; ms: number }>,
): void => {
  verifiers.clear();
  processStart.set('current', { ...start });
};

/** Tests only: read the DR env file with `reader`, or the real one (undefined). */
export const setDrEnvFileReader = (reader?: DrEnvFileReader): void => {
  if (reader) {
    readers.set('current', reader);
  } else {
    readers.delete('current');
  }
};
