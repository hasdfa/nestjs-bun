import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { BunAdapter, BunHttpServer } from 'nestjs-bun';
import { BunWsAdapter } from 'nestjs-bun/ws';
import { BunSqlModule } from 'nestjs-bun/sql';
import { BunRedisModule } from 'nestjs-bun/redis';
import { BunRedisClient, BunRedisServer } from 'nestjs-bun/microservices';
import { BunCronModule } from 'nestjs-bun/cron';
import { FileInterceptor } from 'nestjs-bun/multipart';
import { inject } from 'nestjs-bun/testing';

assert.equal(typeof FileInterceptor('file'), 'function');
assert.equal(typeof inject, 'function');
const require = createRequire(import.meta.url);
for (const path of ['', '/ws', '/sql', '/redis', '/microservices', '/cron', '/testing', '/multipart']) {
  assert.ok(require('nestjs-bun' + path));
}
const guard = feature => new RegExp(feature + ' requires the Bun runtime');
assert.throws(() => new BunAdapter(), guard('BunAdapter'));
assert.throws(() => new BunHttpServer({}, {}, fetch).listen(0), guard('BunHttpServer'));
assert.throws(() => new BunWsAdapter(), guard('BunWsAdapter'));
assert.throws(() => new BunRedisClient(), guard('BunRedisClient'));
assert.throws(() => new BunRedisServer(), guard('BunRedisServer'));

for (const [module, name] of [
  [BunSqlModule.forRoot({ adapter: 'sqlite', filename: ':memory:' }), 'BunSqlModule'],
  [BunRedisModule.forRoot({}), 'BunRedisModule'],
  [BunCronModule, 'BunCronModule'],
]) {
  class AppModule {}
  Module({ imports: [module] })(AppModule);
  await assert.rejects(NestFactory.createApplicationContext(AppModule, { logger: false, abortOnError: false }), guard(name));
}
console.log('Node imports and Bun runtime guards passed');
