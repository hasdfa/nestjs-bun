import { expect, test } from 'bun:test';
import { Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post } from '@nestjs/common';
import type { Type } from '@nestjs/common';
import { httpApps, listen } from '../../helpers.js';
import { until } from './services.js';
import type { database } from './services.js';

export type Item = { id: number; title: string };

export abstract class ItemStore {
  abstract create(title: string): Promise<Item>;
  abstract list(): Promise<Item[]>;
  abstract rename(id: number, title: string): Promise<Item>;
  abstract remove(id: number): Promise<unknown>;
  /** Inserts the titles one by one in a single transaction. */
  abstract createAll(titles: string[]): Promise<unknown>;
  /** Runs `SELECT pg_sleep(0.3)`. */
  abstract sleep(): Promise<unknown>;
}

export const createTable = 'CREATE TABLE items (id serial PRIMARY KEY, title text NOT NULL UNIQUE)';

@Controller('items')
export class Items {
  constructor(private readonly store: ItemStore) {}

  @Get() list() { return this.store.list(); }
  @Post() create(@Body() body: { title: string }) { return this.store.create(body.title); }
  @Post('batch') async batch(@Body() titles: string[]) { await this.store.createAll(titles); return { created: titles.length }; }
  @Patch(':id') rename(@Param('id', ParseIntPipe) id: number, @Body() body: { title: string }) { return this.store.rename(id, body.title); }
  @Delete(':id') async remove(@Param('id', ParseIntPipe) id: number) { await this.store.remove(id); return { removed: id }; }
  @Get('slow') async slow() { await this.store.sleep(); return { slept: true }; }
}

/** The same CRUD, rollback and shutdown checks for every ORM. */
export function itemTests(name: string, module: Type, db: Awaited<ReturnType<typeof database>>) {
  const { apps, create } = httpApps();
  const send = (method: string, body: unknown) =>
    ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  test(`${name}: rows are created, read, updated and deleted over HTTP`, async () => {
    const call = await listen(await create(module));
    const response = await call('/items', send('POST', { title: 'first' }));
    expect(response.status).toBe(201);
    const item = await response.json() as Item;
    expect(item).toEqual({ id: expect.any(Number), title: 'first' });
    expect(await (await call('/items')).json()).toEqual([item]);
    expect(await (await call(`/items/${item.id}`, send('PATCH', { title: 'renamed' }))).json()).toEqual({ id: item.id, title: 'renamed' });
    expect(await (await call('/items')).json()).toEqual([{ id: item.id, title: 'renamed' }]);
    expect((await call(`/items/${item.id}`, { method: 'DELETE' })).status).toBe(200);
    expect(await (await call('/items')).json()).toEqual([]);
  });

  test(`${name}: a transaction commits all rows or none and the pool stays usable`, async () => {
    const call = await listen(await create(module));
    const titles = async () => (await (await call('/items')).json() as Item[]).map(({ title }) => title).sort();
    expect((await call('/items/batch', send('POST', ['a', 'b']))).status).toBe(201);
    // The third insert violates the unique constraint after two have succeeded.
    const responses = await Promise.all(Array.from({ length: 15 }, (_, index) =>
      call('/items/batch', send('POST', [`c${index}`, `d${index}`, 'a']))));
    expect(responses.map(({ status }) => status)).toEqual(Array(15).fill(500));
    expect(await titles()).toEqual(['a', 'b']);
    expect((await call('/items/batch', send('POST', ['e']))).status).toBe(201);
    expect(await titles()).toEqual(['a', 'b', 'e']);
  });

  test(`${name}: close answers a running query first and then releases every connection`, async () => {
    const app = await create(module, undefined, { forceCloseConnections: false });
    // Nest 11 runs the shutdown hooks again on a second close().
    apps.pop();
    const call = await listen(app);
    const slow = call('/items/slow');
    await until(async () => await db.connections('%pg_sleep%') > 0);
    await app.close();
    const response = await slow;
    expect([response.status, await response.json()]).toEqual([200, { slept: true }]);
    await until(async () => await db.connections() === 0);
  });
}
