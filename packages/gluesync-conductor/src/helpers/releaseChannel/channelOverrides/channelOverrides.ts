import {
  releaseChannelTypes,
  ReleaseChannelTypes,
} from '../../../models/conductor.model';
import scalarText from '../../scalarText/scalarText';
import {
  ReadChannelOverrides,
  ValidateChannelOverrides,
  WithChannelOverrides,
} from './channelOverrides.model';

/**
 * Where the per-component channels live: a top-level extension field of the
 * deployment's compose (or stack) file. Compose ignores `x-` fields, so no
 * container changes when it is written, and the setting travels with the file
 * (backups, last-good copy, a restored install).
 */
export const CHANNEL_OVERRIDES_KEY = 'x-gluesync-release-channels';

const isChannel = (value: unknown): value is ReleaseChannelTypes =>
  typeof value === 'string' &&
  releaseChannelTypes.includes(value as ReleaseChannelTypes);

/** The overrides in the file; anything that is not `service: channel` is ignored. */
export const readChannelOverrides: ReadChannelOverrides = composeJson => {
  const raw = (composeJson as Record<string, unknown>)[CHANNEL_OVERRIDES_KEY];

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>)
      .map(([id, channel]) => [id, String(channel).toLowerCase()] as const)
      .filter((entry): entry is [string, ReleaseChannelTypes] =>
        isChannel(entry[1]),
      ),
  );
};

/** The file with these overrides; none removes the field. */
export const withChannelOverrides: WithChannelOverrides = (
  composeJson,
  overrides,
) => {
  const rest = Object.fromEntries(
    Object.entries(composeJson).filter(
      ([key]) => key !== CHANNEL_OVERRIDES_KEY,
    ),
  );

  return Object.keys(overrides).length === 0
    ? rest
    : { ...rest, [CHANNEL_OVERRIDES_KEY]: { ...overrides } };
};

/**
 * A request body `{ "gluesync-chronos": "beta" }`: every key a service of the
 * deployment that is not an agent (agents follow Core Hub), every value a
 * channel. `null` or `"default"` drops a service's override.
 */
export const validateChannelOverrides: ValidateChannelOverrides = (
  input,
  composeJson,
  serviceTypeOf,
) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['overrides must be an object'] };
  }

  const entries = Object.entries(input as Record<string, unknown>);
  const errors = entries.flatMap(([id, value]): string[] => {
    if (!composeJson.services?.[id]) {
      return [`${id}: no such service in this deployment`];
    }
    if (serviceTypeOf(id) === 'agent') {
      return [
        `${id}: an agent always runs Core Hub's version, set Core Hub's channel instead`,
      ];
    }
    if (value === null || value === 'default') {
      return [];
    }
    const channel = typeof value === 'string' ? value.toLowerCase() : value;
    if (isChannel(channel)) {
      return [];
    }
    return [
      `${id}: ${scalarText(value)} is not one of ${releaseChannelTypes.join(', ')}`,
    ];
  });

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    overrides: Object.fromEntries(
      entries
        .filter(([, value]) => value !== null && value !== 'default')
        .map(([id, value]) => [
          id,
          String(value).toLowerCase() as ReleaseChannelTypes,
        ]),
    ),
  };
};
