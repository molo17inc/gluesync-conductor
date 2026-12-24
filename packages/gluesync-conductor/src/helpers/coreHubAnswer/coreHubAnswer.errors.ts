/**
 * Core Hub failed after it had opened its database on the new version. That may
 * have migrated it, and an older version refuses a migrated database ("A
 * migration from 60 to 59 was required but not found"): whoever catches this
 * leaves the service, and the compose or stack file, on the new image.
 */
// eslint-disable-next-line functional/no-classes -- told apart with instanceof
export class CoreHubKeptError extends Error {
  constructor(reason: string) {
    super(
      `${reason}. Core Hub had already opened its database on the new version, and the previous version cannot open a migrated one: it was not rolled back`,
    );
    this.name = 'CoreHubKeptError';
  }
}

export default CoreHubKeptError;
