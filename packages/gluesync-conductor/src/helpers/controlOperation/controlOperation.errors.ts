/* eslint-disable import/prefer-default-export, functional/no-classes, functional/no-this-expressions -- Error subclass so callers can tell this failure apart */
import describeOperation from './controlOperation.text';

/** A write of the install's files refused while Gluesync Control updates, restores or rolls back the stack. */
export class ControlOperationRunningError extends Error {
  /** The file that was not written */
  readonly file: string;

  /** What Gluesync Control runs: update, restore, rollback, ... */
  readonly operation: string;

  /** When it started (ISO 8601) */
  readonly since: string;

  constructor(file: string, operation: string, since: string) {
    super(`${file} cannot be used now: ${describeOperation(operation, since)}`);
    this.name = 'ControlOperationRunningError';
    this.file = file;
    this.operation = operation;
    this.since = since;
  }
}
