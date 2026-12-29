import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import loadWithStubs from '../../../../testing/loadWithStubs';
import type { MigrationWithUpdate } from './migrationWithUpdate.model';

const here = (p: string): string => path.resolve(__dirname, p);

type Skip = Readonly<{ id: string; reason: string }>;

const load = (skipped: ReadonlyArray<Skip>) => {
  const warnings: Array<Readonly<{ fields: unknown; message: string }>> = [];
  const log = () => undefined;
  const logger = {
    info: log,
    debug: log,
    error: log,
    warn: (fields: unknown, message: string) => {
      warnings.push({ fields, message });
    },
  };
  const migrate = loadWithStubs<{ default: MigrationWithUpdate }>(
    here('./migrationWithUpdate'),
    {
      [here('../../../../helpers/composeFile/readComposeFile/readComposeFile')]:
        { readComposeFile: async () => ({ services: {} }) },
      [here('../../../../helpers/getRootPath/getRootPath')]: {
        default: () => '/compose',
      },
      [here('../../../../helpers/restartAllServices/linuxRestart')]: {
        default: async () => undefined,
      },
      [here('../../../../helpers/restartAllServices/windowsRestart')]: {
        default: async () => undefined,
      },
      [here('../../../../helpers/runMigrationScript/runMigrationScript')]: {
        default: async () => ({ success: true }),
      },
      [here('../../../../utils/logger')]: { getLogger: () => logger },
      [here('../prepareComposeUpdate/prepareComposeUpdate')]: {
        default: async () => ({ effectiveIds: [], skipped }),
      },
      [here('../../../../helpers/migrationNeeded/migrationNeeded')]: {
        markMigrationCompleted: async () => undefined,
      },
      [here('../../../../helpers/dockerode/createActions/createActions')]: {
        default: () => ({ stop: async () => undefined }),
      },
    },
  ).default;
  return { migrate, warnings };
};

describe('migrationWithUpdate', () => {
  it('logs the services the update left out', async () => {
    const reason =
      'gluesync-chronos: 0.1.75 on the beta channel is older than the running 0.3.6';
    const { migrate, warnings } = load([{ id: 'gluesync-chronos', reason }]);

    await migrate([], 'beta', false, 'helper', {} as never);

    assert.equal(warnings.length, 1);
    assert.match(warnings[0].message, /not updated: gluesync-chronos/);
    assert.ok(warnings[0].message.includes(reason));
    assert.deepEqual(warnings[0].fields, {
      skipped: [{ id: 'gluesync-chronos', reason }],
    });
  });

  it('logs no warning when nothing was left out', async () => {
    const { migrate, warnings } = load([]);

    await migrate([], 'ga', false, 'helper', {} as never);

    assert.deepEqual(warnings, []);
  });
});
