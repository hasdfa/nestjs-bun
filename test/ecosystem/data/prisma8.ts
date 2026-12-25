import { expect } from 'bun:test';
import { Inject, Injectable, Module } from '@nestjs/common';
import type { OnApplicationShutdown } from '@nestjs/common';
import postgres from '@prisma/orm-postgres/runtime';
import { contractFromJson } from '@prisma/orm-postgres/static';
import { ItemStore, Items, itemTests } from './items.js';
import type { Contract } from './prisma8/contract.js';
import contractJson from './prisma8/contract.json' with { type: 'json' };
import { database } from './services.js';

const db = await database();
// Creates the table and signs the database, with the Prisma CLI running on Bun.
const init = Bun.spawnSync([process.execPath, '--bun', 'prisma', 'db', 'init', '--no-interactive', '--yes'], {
  cwd: import.meta.dir + '/prisma8', env: { ...process.env, DATABASE_URL: db.url },
});
expect(init.exitCode, init.stdout.toString() + init.stderr.toString()).toBe(0);

const contract = contractFromJson<Contract>(contractJson);
const connect = () => postgres({ contract, url: db.url });
const PRISMA = Symbol('prisma');

@Injectable()
class PrismaItems extends ItemStore implements OnApplicationShutdown {
  constructor(@Inject(PRISMA) private readonly prisma: ReturnType<typeof connect>) { super(); }

  async create(title: string) { return this.prisma.orm.public.Item.create({ title }); }
  async list() { return this.prisma.orm.public.Item.orderBy(item => item.id.asc()).all(); }
  async rename(id: number, title: string) {
    return (await this.prisma.orm.public.Item.where({ id }).updateFirst({ title }))!;
  }
  async remove(id: number) { return this.prisma.orm.public.Item.where({ id }).deleteFirst(); }
  createAll(titles: string[]) {
    return this.prisma.transaction(async tx => {
      for (const title of titles) await tx.orm.public.Item.create({ title });
    });
  }
  sleep() { return this.prisma.execute(this.prisma.raw.sql`SELECT pg_sleep(0.3)`.affectedCount().build()); }
  onApplicationShutdown() { return this.prisma.close(); }
}

@Module({
  controllers: [Items],
  providers: [{ provide: PRISMA, useFactory: connect }, { provide: ItemStore, useClass: PrismaItems }],
})
class PrismaItemsModule {}

itemTests('prisma 8', PrismaItemsModule, db);
