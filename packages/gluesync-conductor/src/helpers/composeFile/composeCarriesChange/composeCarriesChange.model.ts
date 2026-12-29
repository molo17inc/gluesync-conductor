export type ComposeChange = Readonly<{
  /** The compose file before the change */
  before: unknown;
  /** The compose file as the change wrote it */
  after: unknown;
  /** The compose file on disk now, which something else may have written */
  found: unknown;
}>;

export type ComposeCarriesChange = (change: ComposeChange) => boolean;
