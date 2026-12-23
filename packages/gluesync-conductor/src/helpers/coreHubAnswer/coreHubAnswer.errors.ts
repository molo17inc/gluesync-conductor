/**
 * Core Hub failed after it had answered on its new version. Its database is
 * migrated by then, and an older version refuses it ("A migration from 60 to 59
 * was required but not found"): whoever catches this leaves the service, and
 * the compose or stack file, on the new image.
 */
// eslint-disable-next-line functional/no-classes -- told apart with instanceof
export class CoreHubKeptError extends Error {
  constructor(reason: string) {
    super(
      `${reason}. Core Hub had already answered on the new version, so its database is migrated and the previous version could not open it: it was not rolled back`,
    );
    this.name = 'CoreHubKeptError';
  }
}

export default CoreHubKeptError;
