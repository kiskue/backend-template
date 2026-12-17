/** A problem to show to the person running the command, without a stack trace. */
export class SchemaError extends Error {
  override name = 'SchemaError';
}
