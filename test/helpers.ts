import { afterEach } from 'bun:test';
import type { INestApplication, NestApplicationOptions, Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { BunAdapter } from '../src/http/index.js';

export function httpApps() {
  const apps: INestApplication[] = [];
  afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });
  return {
    apps,
    async create(module: Type, adapter = new BunAdapter(), options?: NestApplicationOptions) {
      const app = await NestFactory.create(module, adapter, {
        logger: false, abortOnError: false, forceCloseConnections: true, ...options,
      });
      apps.push(app);
      return app;
    },
  };
}

export async function listen(app: INestApplication) {
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  return (path: string, init?: RequestInit) => fetch(url + path, init);
}

export function redisUrl() {
  const url = process.env.PLATFORM_BUN_TEST_REDIS;
  if (!url) throw new Error('PLATFORM_BUN_TEST_REDIS is required. Run scripts/services.sh up.');
  return url;
}
