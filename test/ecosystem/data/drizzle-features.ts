import { afterAll, expect, test } from 'bun:test';
import { Controller, Get, Inject, Module } from '@nestjs/common';
import { DrizzleQueryError, count, eq, like, relations, sql } from 'drizzle-orm';
import { drizzle as bunSql } from 'drizzle-orm/bun-sql';
import { migrate } from 'drizzle-orm/bun-sql/migrator';
import { drizzle as nodePostgres } from 'drizzle-orm/node-postgres';
import { customType, integer, jsonb, pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { BunSqlModule, getSqlToken } from '../../../src/sql/index.js';
import { httpApps, listen } from '../../helpers.js';
import { database, until } from './services.js';

/** A jsonb column that bun-sql in drizzle-orm 0.45 stores as JSON instead of a JSON string. */
const bunJsonb = customType<{ data: unknown }>({
  dataType: () => 'jsonb',
  toDriver: value => sql`${JSON.stringify(value)}::text::jsonb`,
});

const authors = pgTable('authors', {
  id: serial().primaryKey(), name: text().notNull().unique(), scores: integer().array(), meta: bunJsonb(), plain: jsonb(),
  at: timestamp({ withTimezone: true }), atText: timestamp('at_text', { withTimezone: true, mode: 'string' }),
});
const books = pgTable('books', { id: serial().primaryKey(), authorId: integer('author_id').notNull().references(() => authors.id), title: text().notNull() });
const schema = {
  authors, books,
  authorBooks: relations(authors, ({ many }) => ({ books: many(books) })),
  bookAuthor: relations(books, ({ one }) => ({ author: one(authors, { fields: [books.authorId], references: [authors.id] }) })),
};
const migration = `CREATE TABLE authors (id serial PRIMARY KEY, name text NOT NULL UNIQUE, scores integer[], meta jsonb, plain jsonb, at timestamptz, at_text timestamptz);
--> statement-breakpoint
CREATE TABLE books (id serial PRIMARY KEY, author_id integer NOT NULL REFERENCES authors, title text NOT NULL);`;

const pools: Pool[] = [];
// Registered before database(), whose own hook drops the database under open connections.
afterAll(async () => {
  await Promise.all(pools.map(pool => pool.end()));
  // pool.end() resolves before its sockets close, and a dropped connection would raise an unhandled error.
  await until(async () => await connections() === 0);
});
const { url, connections } = await database();
const pool = new Pool({ connectionString: url });
pools.push(pool);
const node = nodePostgres({ client: pool, schema });
const migrationsFolder = await mkdtemp(join(tmpdir(), 'nestjs-bun-drizzle-'));
afterAll(() => rm(migrationsFolder, { recursive: true, force: true }));
await Bun.write(join(migrationsFolder, '0000_init.sql'), migration);
await Bun.write(join(migrationsFolder, 'meta/_journal.json'), JSON.stringify({
  version: '7', dialect: 'postgresql', entries: [{ idx: 0, version: '7', when: 1, tag: '0000_init', breakpoints: true }],
}));

const connect = (client: Bun.SQL) => bunSql({ client, schema });
type Database = ReturnType<typeof connect>;
const DRIZZLE = Symbol('drizzle');

@Controller('authors')
class Authors {
  constructor(@Inject(DRIZZLE) private readonly db: Database) {}
  @Get() list() { return this.db.query.authors.findMany({ with: { books: { columns: { title: true } } } }); }
  @Get('node') viaNode() { return node.query.authors.findMany({ with: { books: { columns: { title: true } } } }); }
}

@Module({
  imports: [BunSqlModule.forRoot({ url, max: 4 })],
  controllers: [Authors],
  providers: [{ provide: DRIZZLE, inject: [getSqlToken()], useFactory: connect }],
})
class DrizzleModule {}

const { create } = httpApps();
const start = async () => {
  const app = await create(DrizzleModule);
  const db = app.get<Database>(DRIZZLE);
  await migrate(db, { migrationsFolder });
  await db.execute(sql`TRUNCATE authors, books RESTART IDENTITY`);
  return { app, db };
};
const names = async (db: Database, pattern: string) =>
  (await db.select({ name: authors.name }).from(authors).where(like(authors.name, pattern)).orderBy(authors.name)).map(({ name }) => name);

test('migrations run once on the module pool', async () => {
  const { db } = await start();
  await migrate(db, { migrationsFolder });
  expect([...await db.execute(sql`SELECT count(*)::int AS applied FROM drizzle.__drizzle_migrations`)]).toEqual([{ applied: 1 }]);
});

test('relational queries return the same HTTP reply as node-postgres', async () => {
  const { app, db } = await start();
  const at = new Date('2026-03-29T01:30:15.123Z');
  const [ada] = await db.insert(authors).values({ name: 'ada', scores: [1, -2], meta: { tags: ['x'], n: null }, at }).returning();
  await db.insert(books).values([{ authorId: ada!.id, title: 'one' }, { authorId: ada!.id, title: 'two' }]);
  const call = await listen(app);
  const reply = await (await call('/authors')).json();
  expect(reply).toEqual([{
    id: 1, name: 'ada', scores: [1, -2], meta: { tags: ['x'], n: null }, plain: null, at: at.toISOString(), atText: null,
    books: [{ title: 'one' }, { title: 'two' }],
  }]);
  expect(await (await call('/authors/node')).json()).toEqual(reply);
});

test('nested transactions roll back to their savepoint', async () => {
  const { db } = await start();
  await db.transaction(async tx => {
    await tx.insert(authors).values({ name: 'outer' });
    await tx.transaction(async inner => {
      await inner.insert(authors).values({ name: 'inner' });
      inner.rollback();
    }).catch(() => {});
    await tx.transaction(async inner => { await inner.insert(authors).values({ name: 'kept' }); });
  });
  expect(await names(db, '%')).toEqual(['kept', 'outer']);
});

test('more transactions than connections keep their work apart', async () => {
  const { db } = await start();
  const results = await Promise.allSettled(Array.from({ length: 40 }, (_, index) => db.transaction(async tx => {
    await tx.insert(authors).values({ name: `job${index}` });
    if (index % 4 === 0) throw new Error('rejected');
  }, { isolationLevel: 'read committed' })));
  expect(results.filter(({ status }) => status === 'rejected')).toHaveLength(10);
  expect(await db.select({ rows: count() }).from(authors)).toEqual([{ rows: 30 }]);
});

test('constraint errors carry the SQLSTATE in errno, where pg uses code', async () => {
  const { db } = await start();
  await db.insert(authors).values({ name: 'taken' });
  const cause = async (insert: PromiseLike<unknown>) => {
    const error = await insert.then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(DrizzleQueryError);
    return (error as DrizzleQueryError).cause;
  };
  expect(await cause(db.insert(authors).values({ name: 'taken' })))
    .toMatchObject({ errno: '23505', code: 'ERR_POSTGRES_SERVER_ERROR', constraint: 'authors_name_key' });
  expect(await cause(node.insert(authors).values({ name: 'taken' }))).toMatchObject({ code: '23505', constraint: 'authors_name_key' });
});

test('the default jsonb column stores a JSON string, a text cast stores JSON', async () => {
  const { db } = await start();
  for (const value of [{ a: 'x' }, [1, 'two', { b: null }], [], 'text', 5, true]) {
    const [row] = await db.insert(authors).values({ name: crypto.randomUUID(), meta: value, plain: value }).returning();
    // Drizzle parses the string again, so only SQL and other clients see the difference.
    expect([row!.meta, row!.plain]).toEqual([value, value]);
    const [stored] = await db.select({ meta: sql`${authors.meta} = ${JSON.stringify(value)}::text::jsonb`, plain: sql`jsonb_typeof(${authors.plain})` })
      .from(authors).where(eq(authors.id, row!.id));
    expect(stored).toEqual({ meta: true, plain: 'string' });
  }
  // The repair from MIGRATING-FROM-NODE.md.
  await db.execute(sql`UPDATE authors SET plain = (plain #>> '{}')::jsonb WHERE jsonb_typeof(plain) = 'string'`);
  expect(await db.select({ rows: count() }).from(authors).where(sql`${authors.plain} = ${authors.meta}`)).toEqual([{ rows: 6 }]);
});

test('a string timestamptz has the wrong offset outside UTC, a Date is right', async () => {
  const timezone = process.env.TZ;
  process.env.TZ = 'Europe/Prague';
  try {
    const { db } = await start();
    const at = new Date('2026-07-01T12:00:00Z');
    const [row] = await db.insert(authors).values({ name: 'time', at, atText: at.toISOString() }).returning();
    expect(row!.at).toEqual(at);
    expect(new Date(row!.atText!)).toEqual(new Date('2026-07-01T10:00:00Z'));
    const [viaNode] = await node.select().from(authors).where(eq(authors.id, row!.id));
    expect(new Date(viaNode!.atText!)).toEqual(at);
  } finally {
    if (timezone === undefined) delete process.env.TZ;
    else process.env.TZ = timezone;
  }
});
