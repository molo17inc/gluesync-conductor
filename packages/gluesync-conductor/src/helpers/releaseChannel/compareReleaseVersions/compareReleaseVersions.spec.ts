import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import compareReleaseVersions from './compareReleaseVersions';

describe('compareReleaseVersions', () => {
  it('finds the beta rows behind GA of 29 Nov 2026 older than what runs', () => {
    // Conductor beta 0.14.2.6 vs GA 0.14.6, Chronos beta 0.1.75 vs GA 0.3.6
    assert.equal(compareReleaseVersions('0.14.6', '0.14.2.6'), 'older');
    assert.equal(compareReleaseVersions('0.3.6', '0.1.75'), 'older');
  });

  it('orders by the numbers first, a missing part counting as 0', () => {
    assert.equal(compareReleaseVersions('2.3.2.4', '2.3.3.0'), 'newer');
    assert.equal(compareReleaseVersions('0.9.0', '0.10.0'), 'newer');
    assert.equal(compareReleaseVersions('2.3.3', '2.3.3.0'), 'same');
    assert.equal(compareReleaseVersions('0.14.6', '0.14.2.6'), 'older');
  });

  it('cannot order X.Y.Z against X.Y.Z.N: the fourth number is used both ways', () => {
    // beta-v0.14.2.6 was cut before release-v0.14.2: the GA must not be blocked
    assert.equal(compareReleaseVersions('0.14.2.6', '0.14.2'), 'unordered');
    assert.equal(compareReleaseVersions('0.14.0.4', '0.14.0'), 'unordered');
    // alpha-v0.14.6.1 was cut after release-v0.14.6
    assert.equal(compareReleaseVersions('0.14.6', '0.14.6.1'), 'unordered');
    // Two builds with a fourth number are still ordered by it
    assert.equal(compareReleaseVersions('0.14.6.1', '0.14.6.2'), 'newer');
    assert.equal(compareReleaseVersions('0.14.6.2', '0.14.6.1'), 'older');
  });

  it('moves a GA install to a beta build of the next version', () => {
    assert.equal(
      compareReleaseVersions('2.3.2.4', '2.3.3.0.66c2d05a26'),
      'newer',
    );
  });

  it('counts a commit-tagged build as made before its release', () => {
    assert.equal(
      compareReleaseVersions('2.3.3.0', '2.3.3.0.66c2d05a26'),
      'older',
    );
    assert.equal(
      compareReleaseVersions('2.3.3.0.66c2d05a26', '2.3.3.0'),
      'newer',
    );
    // A commit made of digits only is still a commit, not a fifth number
    assert.equal(compareReleaseVersions('0.14.0', '0.14.0.81425378'), 'older');
  });

  it('cannot order two builds of one version', () => {
    assert.equal(
      compareReleaseVersions('0.14.0.814e5b87', '0.14.0.0a1b2c3d'),
      'unordered',
    );
    // A hash that reads like a word with a counter is still a hash
    assert.equal(
      compareReleaseVersions('2.3.3.0.ab12345678', '2.3.3.0.ab98765432'),
      'unordered',
    );
    assert.equal(
      compareReleaseVersions('2.3.3.0.ab98765432', '2.3.3.0.ab12345678'),
      'unordered',
    );
  });

  it('orders the Grafana dashboard tags', () => {
    assert.equal(
      compareReleaseVersions('13.0.14.dashboard3', '13.0.14.dashboard4'),
      'newer',
    );
    assert.equal(
      compareReleaseVersions('13.0.14.dashboard4', '13.0.14.dashboard3'),
      'older',
    );
    // The beta row of 29 Nov: a develop build of the GA dashboards
    assert.equal(
      compareReleaseVersions(
        '13.0.14.dashboard3',
        '13.0.14.dashboard3.develop',
      ),
      'older',
    );
    assert.equal(
      compareReleaseVersions('13.0.14.dashboard3', '13.0.15.dashboard1'),
      'newer',
    );
  });

  it('ignores the image variant suffix and a leading v', () => {
    assert.equal(compareReleaseVersions('0.14.0-alpine', '0.14.0'), 'same');
    assert.equal(compareReleaseVersions('0.14.0-alpine', '0.13.2'), 'older');
    assert.equal(compareReleaseVersions('v3.3.5', 'v3.4.0'), 'newer');
  });

  it('cannot order a tag without a version', () => {
    ['latest', 'swarm-dev', '', null, undefined].forEach(running => {
      assert.equal(compareReleaseVersions(running, '0.13.2'), 'unordered');
    });
    assert.equal(compareReleaseVersions('0.13.2', null), 'unordered');
    // An unknown word after the numbers is no build marker
    assert.equal(
      compareReleaseVersions('13.0.14', '13.0.14.dashboard3'),
      'unordered',
    );
  });
});
