import { Inject, Injectable, Module } from '@nestjs/common';
import type { OnApplicationShutdown } from '@nestjs/common';
import { asc, eq, sql } from 'drizzle-orm';
import { drizzle as bunSql } from 'drizzle-orm/bun-sql';
import { drizzle as nodePostgres } from 'drizzle-orm/node-postgres';
import { pgTable, serial, text } from 'drizzle-orm/pg-core';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';
import { BunSqlModule, InjectSql } from '../../../src/sql/index.js';
import { ItemStore, Items, createTable, itemTests } from './items.js';
import { database } from './services.js';

const items = pgTable('items', { id: serial().primaryKey(), title: text().notNull().unique() });

abstract class DrizzleItems extends ItemStore {
  protected abstract readonly db: PgDatabase<PgQueryResultHKT>;

  async create(title: string) { return (await this.db.insert(items).values({ title }).returning())[0]; }
  async list() { return this.db.select().from(items).orderBy(asc(items.id)); }
  async rename(id: number, title: string) {
    return (await this.db.update(items).set({ title }).where(eq(items.id, id)).returning())[0];
  }
  async remove(id: number) { await this.db.delete(items).where(eq(items.id, id)); }
  createAll(titles: string[]) {
    return this.db.transaction(async tx => {
      for (const title of titles) await tx.insert(items).values({ title });
    });
  }
  async sleep() { await this.db.execute(sql`SELECT pg_sleep(0.3)`); }
}

const bun = await database();

@Injectable()
class BunSqlItems extends DrizzleItems {
  protected readonly db;
  constructor(@InjectSql() client: Bun.SQL) { super(); this.db = bunSql({ client }); }
}

// BunSqlModule owns the pool and closes it.
@Module({
  imports: [BunSqlModule.forRoot({ url: bun.url })],
  controllers: [Items],
  providers: [{ provide: ItemStore, useClass: BunSqlItems }],
})
class BunSqlItemsModule {}

const node = await database();

@Injectable()
class NodePostgresItems extends DrizzleItems implements OnApplicationShutdown {
  protected readonly db;
  constructor(@Inject(Pool) private readonly pool: Pool) { super(); this.db = nodePostgres({ client: pool }); }
  onApplicationShutdown() { return this.pool.end(); }
}

@Module({
  controllers: [Items],
  providers: [
    { provide: Pool, useFactory: () => new Pool({ connectionString: node.url }) },
    { provide: ItemStore, useClass: NodePostgresItems },
  ],
})
class NodePostgresItemsModule {}

for (const { url } of [bun, node]) {
  await using client = new Bun.SQL(url, { max: 1 });
  await client.unsafe(createTable);
}

itemTests('drizzle bun-sql on BunSqlModule', BunSqlItemsModule, bun);
itemTests('drizzle node-postgres', NodePostgresItemsModule, node);
