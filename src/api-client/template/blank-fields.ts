// A holdout without a duration runs until it is stopped.
const NULLABLE_FIELDS = new Set(['holdout_duration_months']);

/** Leaves out the fields a template names without a value: blank text or an empty YAML value. */
export function dropBlankFields<T extends object>(template: T): T {
  const isBlank = ([key, value]: [string, unknown]) =>
    value === null ? !NULLABLE_FIELDS.has(key) : typeof value === 'string' && value.trim() === '';
  return Object.fromEntries(Object.entries(template).filter((field) => !isBlank(field))) as T;
}
