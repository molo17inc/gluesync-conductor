import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import {
  beginUpdate,
  endUpdate,
  finishPull,
  formatBytes,
  formatDuration,
  getUpdateProgress,
  isTrackingUpdate,
  notePull,
  reportPullBytes,
  setUpdateStep,
  startPull,
} from './updateProgress';

const T0 = Date.parse('2026-11-29T10:00:00Z');
const CORE_HUB = 'gluesync-core-hub';

describe('updateProgress', () => {
  afterEach(endUpdate);

  it('reports nothing when no update runs, and ignores pulls then', () => {
    startPull(CORE_HUB, 'molo17/gluesync-core-hub:2.3.3.0', T0);

    assert.equal(isTrackingUpdate(), false);
    assert.equal(getUpdateProgress(T0), undefined);
  });

  it('follows the steps of an update and forgets it at the end', () => {
    beginUpdate([CORE_HUB], T0);

    assert.equal(isTrackingUpdate(), true);
    assert.deepEqual(getUpdateProgress(T0), {
      targets: [CORE_HUB],
      step: 'Preparing',
      startedAt: '2026-11-29T10:00:00.000Z',
      message: 'Checking the versions to install',
      pulls: [],
    });

    setUpdateStep('Draining');
    assert.equal(getUpdateProgress(T0)?.step, 'Draining');

    endUpdate();
    assert.equal(getUpdateProgress(T0), undefined);
  });

  it('shows the bytes downloaded while a pull runs', () => {
    beginUpdate([CORE_HUB], T0);
    setUpdateStep('Updating');
    startPull(CORE_HUB, 'molo17/gluesync-core-hub:2.3.3.0', T0);
    reportPullBytes(CORE_HUB, {
      downloadedBytes: 812_000_000,
      totalBytes: 1_710_000_000,
      layersDone: 9,
      layersTotal: 14,
    });

    const progress = getUpdateProgress(T0 + 62_000);
    const summary =
      'Pulling molo17/gluesync-core-hub:2.3.3.0: 812 MB of 1.71 GB (47%), 9 of 14 layers, for 1m02s';

    assert.equal(progress?.pull?.phase, 'Pulling');
    assert.equal(progress?.pull?.detailed, true);
    assert.equal(progress?.pull?.summary, summary);
    assert.equal(progress?.message, summary);
    assert.equal(progress?.pulls.length, 1);
    assert.equal('startedAt' in (progress?.pull ?? {}), false);
  });

  it('shows the bytes so far, with no percentage, while a layer size is unknown', () => {
    beginUpdate([CORE_HUB], T0);
    startPull(CORE_HUB, 'molo17/gluesync-core-hub:2.3.3.0', T0);
    reportPullBytes(CORE_HUB, {
      downloadedBytes: 26_940_000,
      totalBytes: 0,
      layersDone: 23,
      layersTotal: 27,
    });

    assert.equal(
      getUpdateProgress(T0 + 5_000)?.pull?.summary,
      'Pulling molo17/gluesync-core-hub:2.3.3.0: 26.9 MB so far, 23 of 27 layers, for 5s',
    );
  });

  it('records the duration and size once pulled, with every layer done', () => {
    beginUpdate([CORE_HUB], T0);
    startPull(CORE_HUB, 'molo17/gluesync-core-hub:2.3.3.0', T0);
    reportPullBytes(CORE_HUB, {
      downloadedBytes: 100,
      totalBytes: 500,
      layersDone: 1,
      layersTotal: 3,
    });
    finishPull(CORE_HUB, { ok: true, sizeBytes: 1_700_000_000 }, T0 + 75_000);

    const pull = getUpdateProgress(T0 + 80_000)?.pull;

    assert.equal(pull?.phase, 'Pulled');
    assert.equal(pull?.durationMs, 75_000);
    assert.equal(pull?.downloadedBytes, 500);
    assert.equal(pull?.layersDone, 3);
    assert.equal(pull?.since, '2026-11-29T10:01:15.000Z');
    assert.equal(
      pull?.summary,
      'Pulled molo17/gluesync-core-hub:2.3.3.0 (1.70 GB) in 1m15s',
    );
  });

  it('keeps the error of a failed pull and says when progress was not available', () => {
    beginUpdate(['gluesync-chronos'], T0);
    startPull('gluesync-chronos', 'registry.example/chronos:1', T0);
    notePull('gluesync-chronos', 'Download progress unavailable: unauthorized');

    const running = getUpdateProgress(T0 + 5_000)?.pull;
    assert.equal(running?.detailed, false);
    assert.equal(
      running?.summary,
      'Pulling registry.example/chronos:1, for 5s',
    );
    assert.equal(
      running?.message,
      'Download progress unavailable: unauthorized',
    );

    finishPull(
      'gluesync-chronos',
      { ok: false, error: 'manifest unknown' },
      T0 + 6_000,
    );
    const failed = getUpdateProgress(T0 + 6_000)?.pull;
    assert.equal(failed?.phase, 'Failed');
    assert.equal(
      failed?.summary,
      'Pull of registry.example/chronos:1 failed: manifest unknown',
    );
  });

  it('puts Core Hub first and shows it as the single pull', () => {
    beginUpdate([CORE_HUB, 'gluesync-chronos'], T0);
    setUpdateStep('Updating');
    startPull('gluesync-chronos', 'molo17/gluesync-chronos:2', T0);
    startPull(CORE_HUB, 'molo17/gluesync-core-hub:2', T0);
    finishPull('gluesync-chronos', { ok: true }, T0 + 1_000);

    const progress = getUpdateProgress(T0 + 2_000);

    assert.deepEqual(
      progress?.pulls.map(p => p.component),
      [CORE_HUB, 'gluesync-chronos'],
    );
    assert.equal(progress?.pull?.component, CORE_HUB);
    // Only the pulls still running make the message
    assert.equal(
      progress?.message,
      'Pulling molo17/gluesync-core-hub:2, for 2s',
    );
  });

  it('formats sizes and durations for people', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(999), '999 B');
    assert.equal(formatBytes(1_500), '1.50 KB');
    assert.equal(formatBytes(12_340_000), '12.3 MB');
    assert.equal(formatBytes(812_000_000), '812 MB');
    assert.equal(formatDuration(4_400), '4s');
    assert.equal(formatDuration(62_000), '1m02s');
  });
});
