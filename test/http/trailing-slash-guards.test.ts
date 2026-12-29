import { expect, test } from 'bun:test';
import { Controller, Get, Module, RequestMethod } from '@nestjs/common';
import type { MiddlewareConsumer, NestModule } from '@nestjs/common';
import type { Handler } from '../../src/http/router.js';
import { httpApps, listen } from '../helpers.js';

const { create } = httpApps();
const deny: Handler = (_req, res) => { res.status(401).end(); };

@Controller()
class Files {
  @Get('files/{*path}') nested() { return 'nested'; }
  @Get('files') root() { return 'root'; }
}

@Module({ controllers: [Files] })
class OptionalModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(deny).forRoutes('files/{:id}', { path: 'files/*path', method: RequestMethod.GET });
  }
}

@Module({ controllers: [Files] })
class PlainModule {}

test('middleware patterns that need the trailing slash match it', async () => {
  const bound = await listen(await create(OptionalModule));
  const app = await create(PlainModule);
  app.use('/files/{:id}', deny);
  app.use('/files/*path', deny);
  const mounted = await listen(app);
  for (const path of ['/files/', '/files//', '/files/a']) {
    expect([path, (await bound(path)).status, (await mounted(path)).status]).toEqual([path, 401, 401]);
  }
  expect((await bound('/files')).status).toBe(200);
});
