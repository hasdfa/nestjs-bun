import { expect, test } from 'bun:test';
import postgres from 'postgres';
import { camelRow, postgresFailure, region } from './driver-boundary.js';

function postgresUrl() {
  const url = process.env.PLATFORM_BUN_TEST_POSTGRES;
  if (!url) throw new Error('PLATFORM_BUN_TEST_POSTGRES is required. Run scripts/services.sh up.');
  return url;
}

async function failure(query: PromiseLike<unknown>) {
  try {
    await query;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const normalized = postgresFailure(error);
    expect(normalized?.cause === error).toBe(true);
    return normalized;
  }
  throw new Error('Expected PostgreSQL error');
}

test('SQLSTATE and constraint normalization preserve both drivers’ exceptions', async () => {
  for (const code of ['ERR_POSTGRES_SERVER_ERROR', 'EPIPE', 'EBUSY', 'EINTR']) {
    expect(postgresFailure(Object.assign(new Error(), { code }))).toBeUndefined();
  }
  const url = postgresUrl();
  const holder = new Bun.SQL(url);
  const options = { max: 1, connection: { statement_timeout: 500, lock_timeout: 100 } };
  const native = new Bun.SQL({ url, ...options });
  const legacy = postgres(url, options);
  try {
    await holder.begin(async tx => {
      await tx`SELECT pg_advisory_xact_lock(10972)`;
      const drivers: ((strings: TemplateStringsArray) => PromiseLike<unknown>)[] = [native, legacy];
      for (const sql of drivers) {
        expect((await failure(sql`SELECT 1 / 0`))?.state).toBe('22012');
        expect((await failure(sql`SELECT pg_sleep(3)`))?.state).toBe('57014');
        expect((await failure(sql`SELECT pg_advisory_xact_lock(10972)`))?.state).toBe('55P03');
        await sql`CREATE TEMP TABLE driver_probe (id int PRIMARY KEY)`;
        await sql`INSERT INTO driver_probe VALUES (1)`;
        expect(await failure(sql`INSERT INTO driver_probe VALUES (1)`)).toMatchObject({
          state: '23505', constraint: 'driver_probe_pkey',
        });
      }
    });
  } finally {
    await Promise.all([holder.close(), native.close(), legacy.end()]);
  }
}, 15_000);

test('driver migration preserves values and reports ambiguous top-level names', async () => {
  const url = postgresUrl();
  const connection = { statement_timeout: 1234 };
  const native = new Bun.SQL({ url, connection });
  const legacy = postgres(url, { connection, transform: { column: postgres.camel.column } });
  try {
    const query = `SELECT 9007199254740993::bigint AS large_integer, DATE '2026-07-01' AS date_value,
      '{"child_key": 1}'::jsonb AS embedded_json, current_setting('statement_timeout') AS statement_timeout`;
    const rows = await native.unsafe<Record<string, unknown>[]>(query);
    const previous = await legacy.unsafe(query);
    expect(rows.count).toBe(1);
    expect(previous.count).toBe(1);
    expect(rows.command).toBe('SELECT');
    expect(previous.command).toBe('SELECT');
    if (rows.columns) expect(rows.columns.map(column => column.name)).toEqual(Object.keys(rows[0]));
    expect(previous.columns.map(column => column.name)).toEqual(Object.keys(previous[0]));
    const row = camelRow(rows[0]);
    expect(row).toEqual(previous[0]);
    expect(row.largeInteger).toBe('9007199254740993');
    expect(row.dateValue).toBeInstanceOf(Date);
    expect(row.statementTimeout).toBe('1234ms');
    expect(row.embeddedJson).toEqual({ child_key: 1 });
    const [collision] = await native`SELECT 1 AS my_key, 2 AS "myKey"`;
    expect(() => camelRow(collision)).toThrow('Duplicate key');
  } finally {
    await Promise.all([native.close(), legacy.end()]);
  }
});

test('approved regions agree with PostgreSQL at midnight and both DST transitions', async () => {
  for (const alias of ['CET', 'CEST', '+01:00', 'Europe/Unknown']) expect(() => region(alias)).toThrow(RangeError);
  const sql = new Bun.SQL(postgresUrl());
  try {
    for (const zone of [region('Europe/Brussels'), region('Europe/Berlin')]) {
      const format = new Intl.DateTimeFormat('sv-SE', {
        timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      });
      const days = new Set<string>();
      for (const [instant, expected] of [
        ['2026-07-01T21:30Z', '2026-07-01 23:30'],
        ['2026-07-01T22:30Z', '2026-07-02 00:30'],
        ['2026-01-01T22:30Z', '2026-01-01 23:30'],
        ['2026-03-29T00:59Z', '2026-03-29 01:59'],
        ['2026-03-29T01:00Z', '2026-03-29 03:00'],
        ['2026-10-25T00:59Z', '2026-10-25 02:59'],
        ['2026-10-25T01:00Z', '2026-10-25 02:00'],
      ]) {
        const [{ civil }] = await sql`SELECT to_char(${instant}::timestamptz AT TIME ZONE ${zone}, 'YYYY-MM-DD HH24:MI') AS civil`;
        expect(civil).toBe(expected);
        expect(format.format(new Date(instant))).toBe(civil);
        if (instant.startsWith('2026-07')) days.add(civil.slice(0, 10));
      }
      expect(days.size).toBe(2);
    }
  } finally {
    await sql.close();
  }
});
