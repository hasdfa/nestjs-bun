import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { BunRedisModule, RedisPubSub } from '../../src/redis/index.js';

if (process.env.REDIS_TEST_REWRITE) process.env.REDIS_URL = process.env.REDIS_TEST_REWRITE;

@Module({ imports: [BunRedisModule.forRoot({})] })
class AppModule {}

const app = await NestFactory.createApplicationContext(AppModule, { logger: false, abortOnError: false });
try {
  const client = app.get<Bun.RedisClient>('nestjs-bun.redis:');
  const pubSub = app.get(RedisPubSub);
  async function checkDatabase() {
    const info = await client.send('CLIENT', ['INFO']);
    if (typeof info !== 'string' || !info.split(' ').includes('db=1')) throw new Error('Expected startup database 1');
  }
  await checkDatabase();
  await client.set('default-endpoint', 'hello');
  const value = await client.get('default-endpoint');
  if (value !== 'hello') throw new Error('Default endpoint did not round-trip the key');
  const received = Promise.withResolvers<string>();
  const unsubscribe = await pubSub.psubscribe('default.*', message => received.resolve(message));
  await pubSub.publish('default.a', value);
  const timer = setTimeout(() => received.reject(new Error('Missing pattern message')), 1500);
  const message = await received.promise.finally(() => clearTimeout(timer));
  await checkDatabase();
  await unsubscribe();
  console.log('pattern:' + message);
} finally {
  await app.close();
}
