/**
 * Where `target` stands against `running`:
 * - `newer` / `older` / `same`: the order is known;
 * - `unordered`: the tags cannot be put in order (a custom tag, two builds of
 *   one version whose suffixes say nothing about which came first).
 */
export type ReleaseVersionOrder = 'newer' | 'older' | 'same' | 'unordered';

export type CompareReleaseVersions = (
  running: string | null | undefined,
  target: string | null | undefined,
) => ReleaseVersionOrder;
