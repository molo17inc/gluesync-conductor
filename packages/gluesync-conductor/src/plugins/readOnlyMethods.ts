/** Requests that change nothing, for the guards that let them through. */
const READ_ONLY_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'HEAD',
  'OPTIONS',
]);

export default READ_ONLY_METHODS;
