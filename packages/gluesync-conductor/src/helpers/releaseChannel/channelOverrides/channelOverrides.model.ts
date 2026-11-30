import { RawComposeFile } from '../../../models/composeFile.model';
import { ReleaseChannelOverrides } from '../../../models/conductor.model';

export type ReadChannelOverrides = (
  composeJson: Readonly<Partial<RawComposeFile>>,
) => ReleaseChannelOverrides;

export type WithChannelOverrides = (
  composeJson: Readonly<Partial<RawComposeFile>>,
  overrides: ReleaseChannelOverrides,
) => Partial<RawComposeFile>;

export type ValidateChannelOverrides = (
  input: unknown,
  composeJson: Readonly<Partial<RawComposeFile>>,
  serviceTypeOf: (id: string) => string | undefined,
) =>
  | Readonly<{ ok: true; overrides: ReleaseChannelOverrides }>
  | Readonly<{ ok: false; errors: ReadonlyArray<string> }>;
