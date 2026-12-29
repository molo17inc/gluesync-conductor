import scalarText from '../../scalarText/scalarText';

/**
 * The `environment` and `labels` entries of a compose service, handled by name
 * but kept as they are written. A bare `KEY` passes the host's value through,
 * and `VERSION=1.10` or `PIN=007` are strings: reading them through
 * extractKeyValue (which casts values) dropped the first and wrote back
 * `VERSION=1.1` and `PIN=7`.
 */

export type ComposeEntries =
  | ReadonlyArray<unknown>
  | Readonly<Record<string, unknown>>
  | null
  | undefined;

/** The name an entry sets: `KEY` of `KEY=value`, or the bare `KEY`. */
export const entryName = (entry: string): string => {
  const at = entry.indexOf('=');
  return (at === -1 ? entry : entry.slice(0, at)).trim();
};

const fromMapValue = (name: string, value: unknown): string =>
  value === null || value === undefined ? name : `${name}=${scalarText(value)}`;

/** The entries in list form, each as written; a null value of the map form is a bare name. */
export const toEntryList = (input: ComposeEntries): ReadonlyArray<string> => {
  if (Array.isArray(input)) {
    return input.filter((entry): entry is string => typeof entry === 'string');
  }
  return input && typeof input === 'object'
    ? Object.entries(input).map(([name, value]) => fromMapValue(name, value))
    : [];
};

/**
 * One entry per name: a later entry replaces an earlier one of the same name
 * where the earlier one stood. Entries without a name are dropped.
 */
export const mergeEntryLists = (
  lists: ReadonlyArray<ReadonlyArray<string>>,
): ReadonlyArray<string> => [
  ...new Map(
    lists
      .flat()
      .filter(entry => entryName(entry) !== '')
      .map(entry => [entryName(entry), entry] as const),
  ).values(),
];

/** The entries with `name=value` set, every other entry left as written. */
export const withEntry = (
  input: ComposeEntries,
  name: string,
  value: string,
): ReadonlyArray<string> =>
  mergeEntryLists([toEntryList(input), [`${name}=${value}`]]);
