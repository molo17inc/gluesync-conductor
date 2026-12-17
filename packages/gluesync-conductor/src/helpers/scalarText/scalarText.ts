/**
 * A value read from YAML or JSON as text: a scalar as `String()` writes it,
 * null and undefined as their names, and anything else (a map or a list a
 * customer wrote where a scalar belongs) as JSON instead of `[object Object]`.
 */
const scalarText = (value: unknown): string => {
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    return String(value);
  }
  if (value === null) {
    return 'null';
  }
  if (value === undefined) {
    return 'undefined';
  }
  return JSON.stringify(value) ?? typeof value;
};

export default scalarText;
