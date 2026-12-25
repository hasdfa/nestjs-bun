export const poolSize = 10;
export const statementTimeoutMs = 5_000;

/** The drivers differ only behind these two classes. */
export abstract class Database {
  /** `name` identifies the prepared statement for drivers that need one. */
  abstract query<Row>(name: string, text: string, values: (string | number)[]): Promise<Row[]>;
}

export abstract class Cache {
  abstract get(key: string): Promise<string | null>;
  abstract set(key: string, value: string, ttlSeconds: number): Promise<unknown>;
  abstract delete(key: string): Promise<unknown>;
}

export function env(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing`);
  return value;
}
