import type {
  FastifyPluginCallback,
  FastifyReply,
  HookHandlerDoneFunction,
  FastifyRequest,
} from 'fastify';
import fp from 'fastify-plugin';
import { Readable } from 'node:stream';

import { type CurrentUser } from './types';
import {
  UserRole,
  canManage,
  canControl,
  canModifyConfiguration,
} from './userRole';
import { getIntrospector } from './corehubIntrospect';
import { getLogger } from '../utils/logger';
import buildDiagnosis from '../diagnosis/buildDiagnosis';
import {
  DR_AUTH_HEADER,
  DR_RELAY_ROLE_HEADER,
  DR_RELAY_USER_HEADER,
  type DrHmacVerifier,
  resolveDrVerifier,
  isRelayedBodyAllowed,
  isRelayedEndpoint,
} from './drRelayAuth';

const BYPASS_PATHS: ReadonlySet<string> = new Set([
  '/health',
  '/docs',
  '/docs/',
  '/openapi.json',
  '/documentation',
  '/documentation/',
]);

const failOpenEnabled = (): boolean =>
  process.env.CONDUCTOR_AUTH_FAIL_OPEN?.toLowerCase() === 'true';

const isBypassPath = (
  url: Readonly<string>,
  method?: Readonly<string>,
): boolean => {
  const path = url.split('?')[0];
  if (path === '/backup-restore/status' && method?.toUpperCase() === 'GET') {
    return true;
  }
  if (BYPASS_PATHS.has(path)) {
    return true;
  }
  const found = [...BYPASS_PATHS].some(
    bypassPath => bypassPath.endsWith('/') && path.startsWith(bypassPath),
  );
  return found;
};

export interface AuthenticatedRequest extends FastifyRequest {
  currentUser?: CurrentUser;
}

const DR_PENDING = 'drRelayPending';
const DR_RAW_BODY = 'drRawBody';
const DR_SIGNED_REQUEST = 'drSignedRequest';
// The verifier onRequest resolved for this request, used until its answer.
const DR_VERIFIER = 'drVerifier';

const requestVerifier = (req: unknown): DrHmacVerifier | undefined =>
  Reflect.get(req as object, DR_VERIFIER) as DrHmacVerifier | undefined;

/**
 * The most a relayed body may hold. The signature is checked only once the
 * body is read, so an unverified request must not make Conductor buffer an
 * unbounded stream: a relayed POST /containers is a few hundred bytes.
 */
export const DR_RELAY_BODY_LIMIT_BYTES = 64 * 1024;

const bodyTooLarge = (): Error =>
  Object.assign(
    new Error('A disaster-recovery relayed body is larger than allowed'),
    { statusCode: 413 },
  );

/** The whole stream, refused with 413 as soon as it passes `limit` bytes. */
/* eslint-disable functional/no-let, functional/no-loop-statements, no-restricted-syntax, functional/immutable-data -- the read has to stop in the middle of the stream, which no array method can do */
const readCapped = async (
  // eslint-disable-next-line functional/prefer-immutable-types -- the stream is consumed
  payload: NodeJS.ReadableStream,
  limit: number,
): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of payload) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.length;
    if (total > limit) {
      throw bodyTooLarge();
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
};
/* eslint-enable functional/no-let, functional/no-loop-statements, no-restricted-syntax, functional/immutable-data */

/** The bytes of a serialized answer, null for a stream, which is not signed. */
const answerBytes = (payload: unknown): Buffer | null => {
  if (payload === null || payload === undefined) {
    return Buffer.alloc(0);
  }
  if (typeof payload === 'string') {
    return Buffer.from(payload);
  }
  return Buffer.isBuffer(payload) ? payload : null;
};

const headerValue = (
  value: string | readonly string[] | undefined,
): string | undefined => (typeof value === 'string' ? value : undefined);

// A request the active Core Hub of a disaster-recovery pair relays here, see
// drRelayAuth.ts. It is recognised on its header before any user check, but
// only verified once its body is read (preValidation), since the signature
// covers the raw body.
const addDrRelayHooks: FastifyPluginCallback = (fastify, _opts, done) => {
  // eslint-disable-next-line functional/prefer-immutable-types -- the payload stream is read
  fastify.addHook('preParsing', async (req, _reply, payload) => {
    if (Reflect.get(req, DR_PENDING) !== true) {
      return payload;
    }
    const raw = await readCapped(payload, DR_RELAY_BODY_LIMIT_BYTES);
    Reflect.set(req, DR_RAW_BODY, raw);
    const replay = Readable.from([raw]);
    Reflect.set(replay, 'receivedEncodedLength', raw.length);
    return replay;
  });

  fastify.addHook(
    'preValidation',
    (
      req: Readonly<AuthenticatedRequest>,
      reply: Readonly<FastifyReply>,
      done: HookHandlerDoneFunction,
    ) => {
      if (Reflect.get(req, DR_PENDING) !== true) {
        done();
        return;
      }
      const raw =
        (Reflect.get(req, DR_RAW_BODY) as Buffer | undefined) ??
        Buffer.alloc(0);
      const verified =
        requestVerifier(req)?.verify(
          headerValue(req.headers[DR_AUTH_HEADER]),
          req.method,
          req.url,
          raw,
        ) === true;
      if (!verified) {
        getLogger().warn(
          { method: req.method, url: req.url },
          'Refused a disaster-recovery relayed request: bad or replayed signature',
        );
        reply.code(401).send({
          success: false,
          error: 'Invalid disaster-recovery signature',
        });
        return;
      }
      // Verified: the answer, refusal included, is signed for this request.
      Reflect.set(
        req,
        DR_SIGNED_REQUEST,
        headerValue(req.headers[DR_AUTH_HEADER]),
      );
      if (!isRelayedBodyAllowed(req.method, req.body)) {
        reply.code(403).send({
          success: false,
          error: 'Only the update action is relayed',
        });
        return;
      }
      const relayUser =
        headerValue(req.headers[DR_RELAY_USER_HEADER]) ?? 'unknown';
      const relayRole =
        headerValue(req.headers[DR_RELAY_ROLE_HEADER]) ?? 'unknown';
      getLogger().info(
        { method: req.method, url: req.url, relayUser, relayRole },
        'Disaster-recovery relayed request from the active Core Hub',
      );
      // The active Core Hub authorized the user; the signature fixes the
      // endpoint and body, so the relay acts as an external module.
      Reflect.set(req, 'currentUser', {
        username: `dr-relay:${relayUser}`,
        role: UserRole.EXTERNAL_MODULE,
      });
      done();
    },
  );

  // eslint-disable-next-line functional/prefer-immutable-types -- the reply gets the signature header
  fastify.addHook('onSend', (req, reply, payload, done) => {
    const requestHeader = Reflect.get(req, DR_SIGNED_REQUEST) as
      | string
      | undefined;
    const bytes = answerBytes(payload);
    const verifier = requestVerifier(req);
    if (
      requestHeader !== undefined &&
      bytes !== null &&
      verifier !== undefined
    ) {
      reply.header(
        DR_AUTH_HEADER,
        verifier.signResponse(requestHeader, reply.statusCode, bytes),
      );
    }
    done(null, payload);
  });

  done();
};

const authPlugin: FastifyPluginCallback = (fastify, opts, done) => {
  fastify.addHook(
    'onRequest',
    async (
      req: Readonly<AuthenticatedRequest>,
      reply: Readonly<FastifyReply>,
    ) => {
      const drHeader = headerValue(req.headers[DR_AUTH_HEADER]);
      const verifier =
        drHeader === undefined ? null : await resolveDrVerifier();
      const relayed = verifier !== null;
      // A relayed /health is verified and signed like the other relayed
      // reads: the active Core Hub passes back only a signed answer. Without
      // the header, /health stays open to probes.
      if (
        isBypassPath(req.url, req.method) &&
        !(relayed && isRelayedEndpoint(req.method, req.url))
      ) {
        return undefined;
      }

      if (relayed) {
        if (!isRelayedEndpoint(req.method, req.url)) {
          return reply.code(403).send({
            success: false,
            error: 'Not an endpoint a disaster-recovery pair relays',
          });
        }
        Reflect.set(req, DR_PENDING, true);
        Reflect.set(req, DR_VERIFIER, verifier);
        return undefined;
      }

      if (failOpenEnabled()) {
        const logger = getLogger();
        logger.warn(
          'CONDUCTOR_AUTH_FAIL_OPEN is enabled — bypassing authentication. ' +
            'This MUST NOT be set in production.',
        );
        Reflect.set(req, 'currentUser', {
          username: '__fail_open__',
          role: UserRole.SUPER_ADMIN,
        });
        return undefined;
      }

      const cookieHeader = req.headers.cookie;
      const authorizationHeader = req.headers.authorization;

      const introspector = getIntrospector();
      const authResult = await (async (): Promise<
        { error: string } | { user: CurrentUser | null }
      > => {
        try {
          return {
            user: await introspector.introspect({
              cookieHeader,
              authorizationHeader,
            }),
          };
        } catch (error: unknown) {
          const logger = getLogger();
          const message =
            error instanceof Error ? error.message : String(error);
          logger.warn(
            { error: message },
            'Conductor auth introspection failed',
          );
          return { error: message };
        }
      })();

      if ('error' in authResult) {
        return reply.code(503).send({
          success: false,
          error: 'CoreHub unavailable',
          details: authResult.error,
          diagnosis: buildDiagnosis({ code: 'COREHUB_UNAVAILABLE' }),
        });
      }

      if (authResult.user === null) {
        return reply.code(401).send({
          success: false,
          error: 'Not authenticated',
        });
      }

      Reflect.set(req, 'currentUser', authResult.user);
      return undefined;
    },
  );

  addDrRelayHooks(fastify, opts, done);
};

export default fp(authPlugin, {
  name: 'conductor-auth',
  encapsulate: false,
});

export const requireManage =
  () =>
  (req: Readonly<AuthenticatedRequest>, reply: Readonly<FastifyReply>) => {
    const user = req.currentUser;
    if (!user) {
      return Promise.resolve(
        reply.code(401).send({
          success: false,
          error: 'Not authenticated',
        }),
      );
    }
    if (!canManage(user.role)) {
      return Promise.resolve(
        reply.code(403).send({
          success: false,
          error: `Role ${user.role} cannot manage`,
        }),
      );
    }
    return Promise.resolve(undefined);
  };

export const requireControl =
  () =>
  (req: Readonly<AuthenticatedRequest>, reply: Readonly<FastifyReply>) => {
    const user = req.currentUser;
    if (!user) {
      return Promise.resolve(
        reply.code(401).send({
          success: false,
          error: 'Not authenticated',
        }),
      );
    }
    if (!canControl(user.role)) {
      return Promise.resolve(
        reply.code(403).send({
          success: false,
          error: `Role ${user.role} cannot control`,
        }),
      );
    }
    return Promise.resolve(undefined);
  };

export const requireConfig =
  () =>
  (req: Readonly<AuthenticatedRequest>, reply: Readonly<FastifyReply>) => {
    const user = req.currentUser;
    if (!user) {
      return Promise.resolve(
        reply.code(401).send({
          success: false,
          error: 'Not authenticated',
        }),
      );
    }
    if (!canModifyConfiguration(user.role)) {
      return Promise.resolve(
        reply.code(403).send({
          success: false,
          error: `Role ${user.role} cannot modify configuration`,
        }),
      );
    }
    return Promise.resolve(undefined);
  };

// Day-to-day operations a MONITOR may run, like starting and stopping
// replication. Everything else (update, pull, kill, remove, undeploy, network
// cleanup) changes what is deployed and needs a role that can manage: the UI
// only offers those actions to SUPER_ADMIN and MANAGER, and Chronos calls in as
// EXTERNAL_MODULE.
const OPERATIONAL_CONTAINER_ACTIONS: ReadonlySet<string> = new Set([
  'restart',
  'start',
  'stop',
]);

export const requireContainerAction =
  () =>
  async (
    req: Readonly<AuthenticatedRequest>,
    reply: Readonly<FastifyReply>,
  ) => {
    // A non-string action matches no operational action, so it needs manage.
    const requested = (req.body as { action?: unknown } | undefined)?.action;
    const action = typeof requested === 'string' ? requested : '';
    const guard = OPERATIONAL_CONTAINER_ACTIONS.has(action)
      ? requireControl()
      : requireManage();
    return guard(req, reply);
  };
