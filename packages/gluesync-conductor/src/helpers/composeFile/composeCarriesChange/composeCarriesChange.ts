import { isDeepStrictEqual } from 'node:util';

import type {
  ComposeCarriesChange,
  ComposeChange,
} from './composeCarriesChange.model';

type Mapping = Readonly<Record<string, unknown>>;

const isMapping = (value: unknown): value is Mapping =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const asList = (value: unknown): ReadonlyArray<unknown> =>
  Array.isArray(value) ? value : [];

const has = (list: ReadonlyArray<unknown>, entry: unknown): boolean =>
  list.some(item => isDeepStrictEqual(item, entry));

// Every entry the change added is there, none that it removed is
const listCarries = ({ before, after, found }: ComposeChange): boolean => {
  const [was, wanted, is] = [before, after, found].map(asList);

  return (
    wanted.every(entry => has(was, entry) || has(is, entry)) &&
    was.every(entry => has(wanted, entry) || !has(is, entry))
  );
};

/**
 * Whether the compose file found on disk carries a change the Conductor made
 * to it. Only what the change touched is compared (the labels, ports or keys
 * that differ between `before` and `after`): Gluesync Control writes the same
 * file with other images, and that does not undo the change.
 */
const composeCarriesChange: ComposeCarriesChange = ({
  before,
  after,
  found,
}) => {
  if (isDeepStrictEqual(before, after)) {
    return true;
  }

  if (isMapping(before) && isMapping(after)) {
    const there = isMapping(found) ? found : {};

    return [...new Set([...Object.keys(before), ...Object.keys(after)])].every(
      key =>
        composeCarriesChange({
          before: before[key],
          after: after[key],
          found: there[key],
        }),
    );
  }

  return Array.isArray(before) || Array.isArray(after)
    ? listCarries({ before, after, found })
    : isDeepStrictEqual(after, found);
};

export default composeCarriesChange;
