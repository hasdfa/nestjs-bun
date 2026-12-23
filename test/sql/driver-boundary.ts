// Example application code. Keep the driver's exception available to logging and recovery code.
export function postgresFailure(cause: unknown) {
  if (!(cause instanceof Error)) return;
  const fields = cause as Error & { errno?: unknown; code?: unknown; constraint?: unknown; constraint_name?: unknown };
  const state = [fields.errno, fields.code].find((key): key is string =>
    typeof key === 'string' && /^[A-Z0-9]{5}$/.test(key));
  if (!state) return;
  const constraint = fields.constraint ?? fields.constraint_name;
  return { state, constraint: typeof constraint === 'string' ? constraint : undefined, cause };
}

export function camelRow(row: Record<string, unknown>) {
  const values: Record<string, unknown> = Object.create(null);
  for (const [column, value] of Object.entries(row)) {
    const key = column.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
    if (Object.hasOwn(values, key)) throw new Error(`Duplicate key after column transform: ${key}`);
    values[key] = value;
  }
  return values;
}

// Use a reviewed allowlist at every input boundary, including historical records.
const regions = new Set(['Europe/Brussels', 'Europe/Berlin']);
export function region(input: string) {
  if (!regions.has(input)) throw new RangeError('Unsupported time zone');
  return input;
}
