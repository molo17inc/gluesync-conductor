import type { RawComposeFile } from '../../models/composeFile.model';

/** Whether the file, as the change left it, matches this compose file. */
export type MatchesCompose = (
  compose: Readonly<Partial<RawComposeFile>>,
) => boolean;

/** Puts the file back as it was before the change; false when it left it alone. */
export type PutBack = () => Promise<boolean>;

/**
 * `log`: the log prefix of the change, `[proxy-error-pages]`. `file`: the
 * change's own file, for the log, `traefik.yml`.
 */
export type AlignWithControlCompose = (
  names: Readonly<{ log: string; file: string }>,
  matches: MatchesCompose,
  putBack: PutBack,
) => Promise<void>;
