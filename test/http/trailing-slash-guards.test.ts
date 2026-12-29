import { expect, test } from 'bun:test';
import { Controller, Get, Module, RequestMethod } from '@nestjs/common';
import type { MiddlewareConsumer, NestModule } from '@nestjs/common';
import { BunAdapter } from '../../src/http/index.js';
import type { Handler } from '../../src/http/router.js';
import { httpApps, listen } from '../helpers.js';
import { nestAtLeast } from '../nest.js';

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

test('regular expression mounts see the trailing slash', async () => {
  for (const strictTrailingSlash of [false, true]) {
    const app = await create(PlainModule, new BunAdapter({ strictTrailingSlash }));
    app.use(/^\/files\/.*/, deny);
    const call = await listen(app);
    for (const [path, status] of [['/files', 200], ['/files/', 401], ['/files/a', 401]] as const) {
      expect([path, (await call(path)).status]).toEqual([path, status]);
    }
  }
});

// Earlier versions of Nest skip the middleware here on Express too.
test.skipIf(!nestAtLeast('11.2.10'))('an exclusion does not cover a wildcard route that answers the slash form', async () => {
  @Controller() class Wildcard { @Get('files/{*path}') nested() { return 'nested'; } }
  @Module({ controllers: [Wildcard] })
  class App implements NestModule {
    configure(consumer: MiddlewareConsumer) { consumer.apply(deny).exclude('files').forRoutes('{*path}'); }
  }
  const call = await listen(await create(App));
  expect([(await call('/files/')).status, (await call('/files/a')).status]).toEqual([401, 401]);
});
