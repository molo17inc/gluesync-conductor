import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import loadWithStubs from '../../testing/loadWithStubs';
import type { AlignWithControlCompose } from './alignWithControlCompose.model';

const here = (p: string): string => path.resolve(__dirname, p);

const FOUND = { services: { 'reverse-proxy': { image: 'traefik:1' } } };
const NAMES = { log: '[test]', file: 'traefik.yml' };

const setUp = (read: () => Promise<unknown>) => {
  const logs = new Set<string>();
  const log = (first: unknown, second?: unknown) =>
    logs.add(String(second ?? first));
  const { default: align } = loadWithStubs<
    Readonly<{ default: AlignWithControlCompose }>
  >(here('./alignWithControlCompose'), {
    [here('../composeFile/readComposeFile/readComposeFile')]: {
      readComposeFile: read,
    },
    [here('../../utils/logger')]: {
      getLogger: () => ({ warn: log, error: log }),
    },
  });

  return { align, said: () => [...logs].join('\n') };
};

const never = async (): Promise<boolean> => {
  throw new Error('must not be put back');
};

describe('alignWithControlCompose', () => {
  it('keeps the file when it matches the compose file on disk', async () => {
    const { align, said } = setUp(async () => FOUND);

    await align(NAMES, found => found === (FOUND as unknown), never);

    assert.match(said(), /traefik\.yml stays as the change left it/);
  });

  it('puts the file back when it does not match', async () => {
    const { align, said } = setUp(async () => FOUND);

    await align(
      NAMES,
      () => false,
      async () => true,
    );

    assert.match(said(), /traefik\.yml put back/);
  });

  it('says so when the file was left alone, no longer the one of the change', async () => {
    const { align, said } = setUp(async () => FOUND);

    await align(
      NAMES,
      () => false,
      async () => false,
    );

    assert.match(said(), /traefik\.yml left alone/);
  });

  it('leaves the file as it is when the compose file cannot be read', async () => {
    const { align, said } = setUp(async () => {
      throw new Error('half written');
    });

    await align(NAMES, () => false, never);

    assert.match(said(), /could not be matched/);
    assert.doesNotMatch(said(), /put back/);
  });

  it('does not throw when the file cannot be put back', async () => {
    const { align, said } = setUp(async () => FOUND);

    await align(
      NAMES,
      () => false,
      async () => {
        throw new Error('disk said no');
      },
    );

    assert.match(said(), /could not be matched/);
  });
});
