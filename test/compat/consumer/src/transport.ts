import { NestFactory } from '@nestjs/core';
import type { Type } from '@nestjs/common';
import type { Observable } from 'rxjs';
import { BunRedisClient, BunRedisServer } from 'nestjs-bun/microservices';

export function checkTransportTypes(module: Type) {
  const client = new BunRedisClient();
  const server = new BunRedisServer();
  const reply: Observable<number> = client.send<number, number>('double', 1);
  client.emit('ready', { id: 1 });
  client.on('error', (_connection, error) => error.message);
  server.on('error', (_connection, error) => error.message);
  // @ts-expect-error Unknown client event
  client.on('nope', () => {});
  // @ts-expect-error Unknown server event
  server.on('nope', () => {});
  const statuses: Observable<'connected' | 'disconnected'>[] = [client.status, server.status];
  return { reply, statuses, app: NestFactory.createMicroservice(module, { strategy: server }) };
}
