import postgres from 'postgres';

export function postgresFailure(cause: unknown) {
  if (!(cause instanceof Bun.SQL.PostgresError || cause instanceof postgres.PostgresError)) return;
  const native = cause instanceof Bun.SQL.PostgresError;
  const state = native ? cause.errno : cause.code;
  if (!state || !/^[A-Z0-9]{5}$/.test(state)) return;
  const constraint = native ? cause.constraint : cause.constraint_name;
  return { state, constraint, cause };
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
