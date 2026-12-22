import { expect, test } from 'bun:test';
import { filter, firstValueFrom, lastValueFrom, pairwise, timeout, toArray } from 'rxjs';
import { BunRedisClient, BunRedisServer } from '../../src/microservices/index.js';
import { redisUrl } from '../helpers.js';

test('repeated subscriber disconnects restore both transports and deliver fresh RPCs once', async () => {
  const url = redisUrl();
  const server = new BunRedisServer({ url });
  const client = new BunRedisClient({ url, requestTimeoutMs: 3000 });
  const admin = new Bun.RedisClient(url);
  const channel = 'recovery-' + crypto.randomUUID();
  const calls: string[] = [];
  const expected: string[] = [];
  let started = Promise.withResolvers<void>();
  let finish = Promise.withResolvers<void>();
  server.addHandler(channel, async (id: string) => {
    calls.push(id);
    if (id.startsWith('pending')) {
      started.resolve();
      await finish.promise;
    }
    return id;
  });
  try {
    await new Promise<void>((resolve, reject) => void server.listen(error => error ? reject(error) : resolve()));
    await client.connect();
    for (let cycle = 0; cycle < 10; cycle++) {
      started = Promise.withResolvers<void>();
      finish = Promise.withResolvers<void>();
      const pending = 'pending-' + cycle;
      expected.push(pending);
      const interrupted = lastValueFrom(client.send(channel, pending)).catch((error: unknown) => error);
      await started.promise;

      // Target only this pair of subscriber sockets, even if other tests share the fixture.
      const transports = [server, client];
      const ids = await Promise.all(transports.map(async transport => {
        const [, subscriber] = transport.unwrap<[Bun.RedisClient, Bun.RedisClient]>();
        return String(await subscriber.send('CLIENT', ['ID']));
      }));
      await Promise.all(transports.map(async (transport, index) => {
        const recovered = firstValueFrom(transport.status.pipe(
          pairwise(),
          filter(([before, after]) => before === 'disconnected' && after === 'connected'),
          timeout(3000),
        ));
        const [killed] = await Promise.all([admin.send('CLIENT', ['KILL', 'ID', ids[index]]), recovered]);
        expect(killed).toBe(1);
      }));
      expect(await interrupted).toMatchObject({ message: 'Redis client disconnected during request' });
      finish.resolve();

      const batch = Array.from({ length: 10 }, (_, n) => cycle + '-' + n);
      expected.push(...batch);
      await Promise.all(batch.map(async id => {
        expect(await lastValueFrom(client.send(channel, id).pipe(toArray()))).toEqual([id]);
      }));
      expect(calls.toSorted()).toEqual(expected.toSorted());
    }
  } finally {
    finish.resolve();
    admin.close();
    await Promise.all([client.close(), server.close()]);
  }
}, 30000);
