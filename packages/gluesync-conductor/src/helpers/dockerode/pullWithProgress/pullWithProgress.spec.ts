import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import type Docker from 'dockerode';

import pullWithProgress, {
  Layer,
  PullEvent,
  applyPullEvent,
  pullBytes,
} from './pullWithProgress';
import {
  beginUpdate,
  endUpdate,
  getUpdateProgress,
  startPull,
} from '../../updateProgress/updateProgress';

const IMAGE = 'molo17/gluesync-core-hub:2.3.3.0';
const SERVICE = 'gluesync-core-hub';

const replay = (events: ReadonlyArray<PullEvent>): ReadonlyMap<string, Layer> =>
  events.reduce<ReadonlyMap<string, Layer>>(applyPullEvent, new Map());

// A Docker whose pull streams the given chunks, or fails
const fakeDocker = (
  chunks: ReadonlyArray<string>,
  options: Readonly<{ end?: boolean; pullError?: Error }> = {},
): Readonly<Docker> =>
  ({
    pull: async () => {
      if (options.pullError) {
        throw options.pullError;
      }
      const stream = new PassThrough();
      setImmediate(() => {
        chunks.forEach(chunk => stream.write(chunk));
        if (options.end !== false) {
          stream.end();
        }
      });
      return stream;
    },
  }) as unknown as Docker;

const line = (event: PullEvent): string => `${JSON.stringify(event)}\n`;

describe('applyPullEvent', () => {
  it('counts the bytes of each layer being downloaded', () => {
    const layers = replay([
      { status: 'Pulling from molo17/gluesync-core-hub', id: '2.3.3.0' },
      { status: 'Pulling fs layer', id: 'a' },
      { status: 'Pulling fs layer', id: 'b' },
      { status: 'Already exists', id: 'c' },
      {
        status: 'Downloading',
        id: 'a',
        progressDetail: { current: 300, total: 1000 },
      },
      {
        status: 'Downloading',
        id: 'b',
        progressDetail: { current: 50, total: 200 },
      },
      { status: 'Download complete', id: 'b' },
      {
        status: 'Extracting',
        id: 'b',
        progressDetail: { current: 5, total: 900 },
      },
      { status: 'Pull complete', id: 'b' },
    ]);

    assert.deepEqual(pullBytes(layers), {
      downloadedBytes: 500,
      totalBytes: 1200,
      layersDone: 2,
      layersTotal: 3,
    });
  });

  it("counts a layer done once downloaded, as Podman never says 'Pull complete'", () => {
    const layers = replay([
      { status: 'Pulling fs layer', id: 'a' },
      { status: 'Pulling fs layer', id: 'b' },
      {
        status: 'Downloading',
        id: 'a',
        progressDetail: { current: 600, total: 800 },
      },
      { status: 'Download complete', id: 'a' },
      {
        status: 'Downloading',
        id: 'b',
        progressDetail: { current: 10, total: 100 },
      },
    ]);

    assert.deepEqual(pullBytes(layers), {
      downloadedBytes: 810,
      totalBytes: 900,
      layersDone: 1,
      layersTotal: 2,
    });
  });

  it('gives no total while a layer still to download has no size', () => {
    const started = replay([
      { status: 'Pulling fs layer', id: 'config' },
      { status: 'Pulling fs layer', id: 'big' },
      {
        status: 'Downloading',
        id: 'config',
        progressDetail: { current: 2990, total: 2990 },
      },
    ]);

    assert.equal(pullBytes(started).totalBytes, 0);
    assert.equal(pullBytes(started).downloadedBytes, 2990);

    const allKnown = applyPullEvent(started, {
      status: 'Downloading',
      id: 'big',
      progressDetail: { current: 10, total: 50_000_000 },
    });
    assert.equal(pullBytes(allKnown).totalBytes, 50_002_990);
  });

  it('ignores the statuses about the whole image', () => {
    const layers = replay([
      { status: 'Digest: sha256:abc' },
      { status: 'Status: Downloaded newer image for x', id: 'x' },
    ]);

    assert.equal(layers.size, 0);
  });
});

describe('pullWithProgress', () => {
  afterEach(endUpdate);

  it('reports the download on the running update, events split across chunks', async () => {
    beginUpdate([SERVICE]);
    startPull(SERVICE, IMAGE);
    const body = [
      line({ status: 'Pulling fs layer', id: 'a' }),
      line({
        status: 'Downloading',
        id: 'a',
        progressDetail: { current: 400, total: 1000 },
      }),
      line({ status: 'Pull complete', id: 'a' }),
    ].join('');

    const ok = await pullWithProgress(
      fakeDocker([body.slice(0, 30), body.slice(30, 95), body.slice(95)]),
      SERVICE,
      IMAGE,
    );

    const pull = getUpdateProgress()?.pull;
    assert.equal(ok, true);
    assert.equal(pull?.detailed, true);
    assert.equal(pull?.downloadedBytes, 1000);
    assert.equal(pull?.layersDone, 1);
  });

  it('never throws: a refused pull is noted for compose to retry', async () => {
    beginUpdate([SERVICE]);
    startPull(SERVICE, IMAGE);

    const ok = await pullWithProgress(
      fakeDocker([], { pullError: new Error('unauthorized') }),
      SERVICE,
      IMAGE,
    );

    assert.equal(ok, false);
    assert.equal(
      getUpdateProgress()?.pull?.message,
      'Download progress unavailable: unauthorized',
    );
    assert.equal(getUpdateProgress()?.pull?.phase, 'Pulling');
  });

  it('treats an error event in the stream as a failed pull', async () => {
    beginUpdate([SERVICE]);
    startPull(SERVICE, IMAGE);

    const ok = await pullWithProgress(
      fakeDocker([line({ error: 'manifest unknown' })]),
      SERVICE,
      IMAGE,
    );

    assert.equal(ok, false);
    assert.match(getUpdateProgress()?.pull?.message ?? '', /manifest unknown/);
  });

  it('gives up a stream that stops sending', async () => {
    beginUpdate([SERVICE]);
    startPull(SERVICE, IMAGE);

    const ok = await pullWithProgress(
      fakeDocker([line({ status: 'Pulling fs layer', id: 'a' })], {
        end: false,
      }),
      SERVICE,
      IMAGE,
      { stallMs: 30 },
    );

    assert.equal(ok, false);
    assert.match(
      getUpdateProgress()?.pull?.message ?? '',
      /no progress from Docker/,
    );
  });
});
