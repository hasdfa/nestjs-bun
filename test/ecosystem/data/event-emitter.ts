import { expect, test } from 'bun:test';
import { Body, Controller, Injectable, Module, Post } from '@nestjs/common';
import { EventEmitter2, EventEmitterModule, OnEvent } from '@nestjs/event-emitter';
import { httpApps, listen } from '../../helpers.js';
import { until } from './services.js';

const { create } = httpApps();
let received: string[] = [];
let release = Promise.withResolvers<void>();

@Injectable()
class Listener {
  @OnEvent('order.created')
  created(order: { id: number }) { received.push(`created ${order.id}`); return order.id * 10; }

  @OnEvent('order.*', { async: true })
  async any(order: { id: number }) { await release.promise; received.push(`any ${order.id}`); }

  @OnEvent('order.broken')
  broken() { throw new Error('listener failed'); }
}

@Controller('orders')
class Orders {
  constructor(private readonly events: EventEmitter2) {}

  @Post()
  async post(@Body() order: { id: number }) { return { results: await this.events.emitAsync('order.created', order) }; }

  @Post('broken')
  broken(@Body() order: { id: number }) { return { handled: this.events.emit('order.broken', order) }; }
}

@Module({ imports: [EventEmitterModule.forRoot({ wildcard: true })], controllers: [Orders], providers: [Listener] })
class EventsModule {}

test('listeners receive events emitted by a request and are removed on close', async () => {
  received = [];
  release = Promise.withResolvers();
  const app = await create(EventsModule);
  const call = await listen(app);
  const send = (path: string, id: number) =>
    call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) });
  const response = await send('/orders', 7);
  expect(response.status).toBe(201);
  expect((await response.json() as { results: unknown[] }).results).toContain(70);
  // emitAsync() does not wait for an async listener.
  expect(received).toEqual(['created 7']);
  release.resolve();
  await until(() => received.includes('any 7'));
  // The module logs listener errors, so the emitting request succeeds.
  expect((await send('/orders/broken', 8)).status).toBe(201);
  const events = app.get(EventEmitter2);
  expect(events.listenerCount('order.created')).toBeGreaterThan(0);
  await app.close();
  expect(events.listenerCount('order.created')).toBe(0);
});
