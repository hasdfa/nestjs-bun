import { Inject, Injectable, Module } from '@nestjs/common';
import type { OnApplicationShutdown } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { ItemStore, Items, createTable, itemTests } from './items.js';
import { PrismaClient } from './prisma7/client/client.js';
import { database } from './services.js';

const db = await database();
{
  await using client = new Bun.SQL(db.url, { max: 1 });
  await client.unsafe(createTable);
}

@Injectable()
class PrismaItems extends ItemStore implements OnApplicationShutdown {
  constructor(@Inject(PrismaClient) private readonly prisma: PrismaClient) { super(); }

  create(title: string) { return this.prisma.item.create({ data: { title } }); }
  list() { return this.prisma.item.findMany({ orderBy: { id: 'asc' } }); }
  rename(id: number, title: string) { return this.prisma.item.update({ where: { id }, data: { title } }); }
  remove(id: number) { return this.prisma.item.delete({ where: { id } }); }
  createAll(titles: string[]) {
    return this.prisma.$transaction(async tx => {
      for (const title of titles) await tx.item.create({ data: { title } });
    }, { maxWait: 10_000 });
  }
  sleep() { return this.prisma.$queryRaw`SELECT pg_sleep(0.3)::text`; }
  onApplicationShutdown() { return this.prisma.$disconnect(); }
}

@Module({
  controllers: [Items],
  providers: [
    { provide: PrismaClient, useFactory: () => new PrismaClient({ adapter: new PrismaPg({ connectionString: db.url }) }) },
    { provide: ItemStore, useClass: PrismaItems },
  ],
})
class PrismaItemsModule {}

itemTests('prisma 7', PrismaItemsModule, db);
