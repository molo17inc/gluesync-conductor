import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AxiosError } from 'axios';

import createSupervisorClient, {
  computeJitteredPollDelayMs,
  redactSensitiveText,
  SupervisorAuthError,
  SupervisorRateLimitError,
} from './supervisorClient';

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
};

describe('supervisorClient', () => {
  it('computes jittered polling delay strictly within [15000, 30000]', () => {
    assert.equal(
      computeJitteredPollDelayMs(15_000, 30_000, () => 0),
      15_000,
    );
    assert.equal(
      computeJitteredPollDelayMs(15_000, 30_000, () => 0.5),
      22_500,
    );
    assert.equal(
      computeJitteredPollDelayMs(15_000, 30_000, () => 1),
      30_000,
    );
  });

  it('redacts presigned URL query strings, recovery keys, and bearer tokens', () => {
    const raw =
      'GET https://s3.example.com/vault/b1.gsbk?X-Amz-Signature=secret123 failed with GSRK1-ABCDEF123456 and Bearer tok_xyz';
    const clean = redactSensitiveText(raw);
    assert.ok(!clean.includes('secret123'));
    assert.ok(!clean.includes('ABCDEF123456'));
    assert.ok(!clean.includes('tok_xyz'));
    assert.ok(clean.includes('?[REDACTED]'));
    assert.ok(clean.includes('GSRK1-[REDACTED]'));
    assert.ok(clean.includes('Bearer [REDACTED]'));
  });

  it('enrolls from one-time file, persists 0600 supervisor token, and calls /supervisor/v1/* endpoints', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gs-sup-client-'));
    const tokenFile = join(dir, 'supervisor.token');
    const enrollFile = join(dir, 'enrollment.token');
    await writeFile(enrollFile, 'enroll-once-token\n', 'utf8');

    const calls: {
      method: string;
      url: string;
      headers?: unknown;
      body?: unknown;
    }[] = [];
    const mockHttp = {
      post: async (
        url: string,
        body?: unknown,
        config?: { headers?: unknown },
      ) => {
        calls.push({ method: 'POST', url, headers: config?.headers, body });
        if (url === '/supervisor/v1/enroll') {
          return {
            status: 200,
            data: {
              supervisorId: 'sup-1',
              supervisorToken: 'sup-secret-token',
              siteId: 'site-1',
            },
          };
        }
        if (url === '/supervisor/v1/restore-runs/run-1/claim') {
          return {
            status: 200,
            data: {
              runId: 'run-1',
              backupId: 'bak-1',
              downloadUrl: 'https://s3.example.com/bak-1.gsbk?sig=abc',
              expectedKeyId: '0123456789abcdef',
              expectedSiteId: 'site-1',
            },
          };
        }
        if (url === '/supervisor/v1/restore-runs/rollback') {
          return {
            status: 200,
            data: {
              runId: 'run-rb-1',
              backupId: 'bak-pre',
              downloadUrl: 'https://s3.example.com/bak-pre.gsbk?sig=xyz',
            },
          };
        }
        return { status: 200, data: {} };
      },
      get: async (url: string, config?: { headers?: unknown }) => {
        calls.push({ method: 'GET', url, headers: config?.headers });
        return {
          status: 200,
          data: { runId: 'run-1', backupId: 'bak-1' },
        };
      },
    };

    try {
      const client = createSupervisorClient({
        baseUrl: 'https://oneglue.example.com',
        tokenFile,
        enrollmentTokenFile: enrollFile,
        httpClient: mockHttp as any,
        logger: silentLogger,
      });

      const enrolled = await client.enrollFromFileIfNeeded({
        supervisorKind: 'conductor-docker',
        conductorVersion: '2.3.4',
        hostname: 'host-1',
      });
      assert.equal(enrolled?.supervisorId, 'sup-1');
      assert.equal(
        (await readFile(tokenFile, 'utf8')).trim(),
        'sup-secret-token',
      );
      // eslint-disable-next-line no-bitwise
      assert.equal((await stat(tokenFile)).mode & 0o077, 0);

      const cmd = await client.pollNextCommand();
      assert.equal(cmd?.runId, 'run-1');

      const claimed = await client.claimRestoreRun('run-1');
      assert.equal(claimed.backupId, 'bak-1');

      const rollback = await client.requestRollbackRestore({
        preUpgradeBackupId: 'bak-pre',
        updateRunId: 'upd-1',
      });
      assert.equal(rollback.runId, 'run-rb-1');

      await client.completeRestoreRun('run-1', {
        status: 'succeeded',
        durationMs: 1200,
        report: { ok: true, mode: 'restore', exitCode: 0 },
      });

      assert.ok(
        calls.some(
          c =>
            c.method === 'POST' &&
            c.url === '/supervisor/v1/restore-runs/rollback',
        ),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('maps 401/403 to SupervisorAuthError and 429 to SupervisorRateLimitError', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gs-sup-err-'));
    const tokenFile = join(dir, 'supervisor.token');
    await writeFile(tokenFile, 'tok-1\n', 'utf8');

    try {
      const makeErr = (status: number, headers: Record<string, string> = {}) =>
        new AxiosError('err', 'ERR_BAD_REQUEST', undefined, undefined, {
          status,
          statusText: 'Err',
          headers,
          config: {} as any,
          data: {},
        });

      const authClient = createSupervisorClient({
        baseUrl: 'https://oneglue.example.com',
        tokenFile,
        httpClient: {
          get: async () => {
            throw makeErr(401);
          },
          post: async () => {
            throw makeErr(429, { 'retry-after': '45' });
          },
        } as any,
        logger: silentLogger,
      });

      await assert.rejects(
        () => authClient.pollNextCommand(),
        err => err instanceof SupervisorAuthError && err.statusCode === 401,
      );

      await assert.rejects(
        () => authClient.claimRestoreRun('run-1'),
        err =>
          err instanceof SupervisorRateLimitError &&
          err.retryAfterMs === 45_000,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
