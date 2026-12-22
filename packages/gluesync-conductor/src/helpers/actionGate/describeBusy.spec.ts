import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import describeBusy from './describeBusy';
import { STARTUP_HEAL_ACTION } from '../startupHeals/runStartupHeals';

const SINCE = '2026-12-21T10:00:00.000Z';

describe('describeBusy', () => {
  it('names Gluesync Control when it holds the install', () => {
    assert.equal(
      describeBusy({
        action: 'gluesync-control-update',
        ids: [],
        since: SINCE,
      }),
      `Gluesync Control is running an update on this server (started at ${SINCE}); try again when it has finished (if Gluesync Control no longer runs, remove .gluesync-control-operation.json from the install folder)`,
    );
  });

  it('says that Conductor is finishing its startup checks', () => {
    assert.equal(
      describeBusy({ action: STARTUP_HEAL_ACTION, ids: [], since: SINCE }),
      `Conductor is finishing its startup checks (started at ${SINCE}); try again shortly`,
    );
  });

  it('names any other container action', () => {
    assert.equal(
      describeBusy({ action: 'restart', ids: ['a'], since: SINCE }),
      `"restart" started at ${SINCE}; try again when it has finished`,
    );
  });
});
