import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type Docker from 'dockerode';

import ownComposeProject from './ownComposeProject';

const dockerWith = (inspect: () => Promise<unknown>) =>
  ({ getContainer: () => ({ inspect }) }) as unknown as Docker;

describe('ownComposeProject', () => {
  it('reads the project label of its own container', async () => {
    const docker = dockerWith(async () => ({
      Config: { Labels: { 'com.docker.compose.project': ' gluesync ' } },
    }));
    assert.equal(await ownComposeProject(docker), 'gluesync');
  });

  it('is undefined without the label or without its own container', async () => {
    assert.equal(
      await ownComposeProject(dockerWith(async () => ({ Config: {} }))),
      undefined,
    );
    const notFound = dockerWith(async () => {
      throw Object.assign(new Error('no such container'), { statusCode: 404 });
    });
    assert.equal(await ownComposeProject(notFound), undefined);
  });
});
