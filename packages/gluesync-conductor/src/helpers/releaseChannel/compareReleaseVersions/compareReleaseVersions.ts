import { CompareReleaseVersions } from './compareReleaseVersions.model';

// A commit hash names a build, it is no version number, even when it happens to
// be made of digits only (`0.14.0.81425378`)
const COMMIT = /^[0-9a-f]{7,40}$/;
const NUMBER = /^\d+$/;
// Tokens that mark a build of a version made before its release
const PRERELEASE = /^(develop|dev|snapshot|alpha\d*|beta\d*|rc\d*|mr\d+)$/;
// `dashboard3`: a word with a counter, ordered by the counter (a commit hash
// such as `ab12345678` has the same shape, and is checked for first)
const COUNTED = /^([a-z]+)(\d+)$/;

type Parsed = Readonly<{
  numbers: ReadonlyArray<number>;
  rest: ReadonlyArray<string>;
}>;

const parse = (version: string): Parsed => {
  // `0.14.0-alpine` runs 0.14.0: the suffix names a variant of the image. A
  // leading `v` (`v3.3.5`) is part of no number.
  const tokens = version
    .split('-')[0]
    .replace(/^v(?=\d)/, '')
    .toLowerCase()
    .split('.');
  const firstOther = tokens.findIndex(
    t => !NUMBER.test(t) || (t.length >= 7 && COMMIT.test(t)),
  );
  const cut = firstOther === -1 ? tokens.length : firstOther;

  return {
    numbers: tokens.slice(0, cut).map(Number),
    rest: tokens.slice(cut),
  };
};

const compareNumbers = (
  a: ReadonlyArray<number>,
  b: ReadonlyArray<number>,
): number => {
  const length = Math.max(a.length, b.length);
  const index = Array.from({ length }, (_, i) => i).find(
    i => (a[i] ?? 0) !== (b[i] ?? 0),
  );

  return index === undefined ? 0 : Math.sign((a[index] ?? 0) - (b[index] ?? 0));
};

/**
 * `X.Y.Z` against `X.Y.Z.N` (N not 0): the fourth number is used both ways.
 * The Conductor's `beta-v0.14.2.1..6` came before `release-v0.14.2`, while
 * `alpha-v0.14.6.1` came after `release-v0.14.6`, so neither is known to be
 * the newer one. `X.Y.Z.N` against `X.Y.Z.M` is still ordered by N.
 */
const onlyFourthNumberApart = (
  a: ReadonlyArray<number>,
  b: ReadonlyArray<number>,
): boolean => {
  const shorter = a.length <= b.length ? a : b;
  const longer = shorter === a ? b : a;

  return (
    shorter.length === 3 &&
    longer.length === 4 &&
    longer[3] !== 0 &&
    shorter.every((n, i) => longer[i] === n)
  );
};

const isBuildMarker = (token: string): boolean =>
  COMMIT.test(token) || PRERELEASE.test(token);

/**
 * Same numbers, different suffixes. A version with extra build markers after
 * the other's suffix is a build made before it (`2.3.3.0.66c2d05a26` before
 * `2.3.3.0`, `13.0.14.dashboard3.develop` before `13.0.14.dashboard3`). Two
 * suffixes of the same shape that differ by a counter are ordered by it
 * (`dashboard3` before `dashboard4`). Anything else cannot be ordered.
 */
const compareRest = (
  running: ReadonlyArray<string>,
  target: ReadonlyArray<string>,
): number | null => {
  if (
    running.length === target.length &&
    running.every((t, i) => t === target[i])
  ) {
    return 0;
  }

  const shorter = running.length <= target.length ? running : target;
  const longer = shorter === running ? target : running;
  const isPrefix = shorter.every((t, i) => longer[i] === t);

  if (isPrefix) {
    const extra = longer.slice(shorter.length);
    if (!extra.every(isBuildMarker)) {
      return null;
    }
    // The longer one is the pre-release build
    return longer === target ? -1 : 1;
  }

  if (running.length !== target.length) {
    return null;
  }

  const differing = running
    .map((t, i) => [t, target[i]] as const)
    .filter(([a, b]) => a !== b);

  if (differing.length !== 1) {
    return null;
  }

  const [a, b] = differing[0];
  // Two commit builds of one version: a hash says nothing about which came
  // first, even when it reads like a word with a counter (`ab12345678`)
  if (COMMIT.test(a) || COMMIT.test(b)) {
    return null;
  }
  const [, labelA, countA] = COUNTED.exec(a) ?? [];
  const [, labelB, countB] = COUNTED.exec(b) ?? [];

  if (labelA === undefined || labelA !== labelB) {
    return null;
  }
  return Math.sign(Number(countB) - Number(countA));
};

const compareReleaseVersions: CompareReleaseVersions = (running, target) => {
  const a = (running ?? '').trim();
  const b = (target ?? '').trim();

  if (!a || !b) {
    return 'unordered';
  }

  if (a.split('-')[0] === b.split('-')[0]) {
    return 'same';
  }

  const pa = parse(a);
  const pb = parse(b);

  if (pa.numbers.length === 0 || pb.numbers.length === 0) {
    return 'unordered';
  }

  if (onlyFourthNumberApart(pa.numbers, pb.numbers)) {
    return 'unordered';
  }

  const byNumbers = compareNumbers(pa.numbers, pb.numbers);
  if (byNumbers !== 0) {
    return byNumbers > 0 ? 'older' : 'newer';
  }

  const byRest = compareRest(pa.rest, pb.rest);
  if (byRest === null) {
    return 'unordered';
  }

  if (byRest === 0) {
    return 'same';
  }

  return byRest > 0 ? 'newer' : 'older';
};

export default compareReleaseVersions;
