import { expect, test } from 'bun:test';
import { Catch, Controller, Get, HttpException, Module, Param, Req, UseGuards, VersioningType } from '@nestjs/common';
import type { ArgumentsHost, CanActivate, ExceptionFilter, ExecutionContext } from '@nestjs/common';
import { BunAdapter } from '../../src/http/index.js';
import type { BunRequestWrapper } from '../../src/http/index.js';
import type { Handler } from '../../src/http/router.js';
import { httpApps, listen } from '../helpers.js';

const { create } = httpApps();

class Deny implements CanActivate {
  canActivate(context: ExecutionContext) {
    return context.switchToHttp().getRequest<BunRequestWrapper>().route?.path !== '/api/users/:id/denied';
  }
}

@Controller('users')
@UseGuards(Deny)
class Users {
  @Get() list(@Req() req: BunRequestWrapper) { return req.route; }
  @Get(':id') find(@Req() req: BunRequestWrapper, @Param('id') id: string) { return { ...req.route, id }; }
  @Get(':id/denied') denied() {}
  @Get(':id/files/*path') files(@Req() req: BunRequestWrapper) { return req.route; }
}

@Controller({ path: 'items', version: '1' })
class Items {
  @Get(':item') find(@Req() req: BunRequestWrapper) { return req.route; }
}

@Catch(HttpException)
class RouteFilter implements ExceptionFilter {
  catch(error: HttpException, host: ArgumentsHost) {
    const http = host.switchToHttp();
    http.getResponse().status(error.getStatus()).json({ route: http.getRequest<BunRequestWrapper>().route?.path ?? null });
  }
}

@Module({ controllers: [Users, Items] })
class RoutesModule {}

test('req.route holds the matched pattern for handlers, guards and filters', async () => {
  const before: unknown[] = [];
  const app = await create(RoutesModule);
  app.use(((req, _res, next) => { before.push(req.route); next(); }) satisfies Handler);
  app.setGlobalPrefix('api');
  app.useGlobalFilters(new RouteFilter());
  const call = await listen(app);
  const json = async (path: string) => { const response = await call(path); return [response.status, await response.json()]; };
  expect(await json('/api/users?x=1')).toEqual([200, { path: '/api/users' }]);
  expect(await json('/api/users/7/')).toEqual([200, { path: '/api/users/:id', id: '7' }]);
  expect(await json('/api/users/7/files/a/b')).toEqual([200, { path: '/api/users/:id/files/*path' }]);
  expect(await json('/api/users/7/denied')).toEqual([403, { route: '/api/users/:id/denied' }]);
  expect(await json('/api/nowhere')).toEqual([404, { route: null }]);
  expect(before).toEqual(Array(5).fill(undefined));
});

test('req.route is empty when every matching route passed the request on', async () => {
  const app = await create(RoutesModule);
  app.enableVersioning({ type: VersioningType.HEADER, header: 'x-version' });
  app.useGlobalFilters(new RouteFilter());
  const call = await listen(app);
  const json = async (version: string) => (await call('/items/1', { headers: { 'x-version': version } })).json();
  expect(await json('1')).toEqual({ path: '/items/:item' });
  expect(await json('2')).toEqual({ route: null });
});

test('req.route is empty after a parameter over the length limit', async () => {
  const app = await create(RoutesModule, new BunAdapter({ maxParamLength: 3 }));
  app.useGlobalFilters(new RouteFilter());
  const response = await (await listen(app))('/users/12345');
  expect([response.status, await response.json()]).toEqual([414, { route: null }]);
});
