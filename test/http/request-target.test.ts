import { expect, test } from 'bun:test';
import { connect } from 'node:net';
import { All, Controller, Get, HostParam, Module, Req } from '@nestjs/common';
import type { BunRequestWrapper } from '../../src/http/index.js';
import { originalUrl } from '../../src/http/request.js';
import { httpApps, listen } from '../helpers.js';

const { create } = httpApps();

@Controller()
class Routes {
  @Get('items') items() { return 'items'; }
  @All('any') any() { return 'any'; }
  @Get('x/items') nested(@Req() req: BunRequestWrapper) { return { path: req.path, query: req.query, hostname: req.hostname }; }
}
@Controller({ path: 'x/items', host: ':tenant.example.com' })
class Tenants {
  @Get() get(@HostParam('tenant') tenant: string) { return tenant; }
}
@Module({ controllers: [Tenants, Routes] })
class App {}

async function send(port: number, target: string, host?: string, method = 'GET') {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  let reply = '';
  const socket = connect(port, '127.0.0.1').on('error', reject).on('close', () => resolve(reply));
  socket.on('data', chunk => { reply += chunk; });
  // Only HTTP/1.0 may omit Host.
  socket.write(`${method} ${target} HTTP/${host === undefined ? '1.0' : '1.1'}\r\n${host === undefined ? '' : `Host: ${host}\r\n`}Connection: close\r\n\r\n`);
  const [head, body] = (await promise).split('\r\n\r\n');
  return { status: Number(head!.split(' ')[1]), body: body! };
}

test('an invalid or missing Host does not change the routed path', async () => {
  const app = await create(App);
  await listen(app);
  const { port } = app.getHttpServer().address();
  for (const [host, hostname] of [['a@b', 'a@b'], ['', ''], ['x/y', 'x/y'], ['x:abc', 'x'], [undefined, '']] as const) {
    const { status, body } = await send(port, '/x/items?q=http://z/items', host);
    expect([host, status, JSON.parse(body)]).toEqual([host, 200, { path: '/x/items', query: { q: 'http://z/items' }, hostname }]);
    expect((await send(port, '/x/y/items', host)).status).toBe(404);
  }
  expect((await send(port, '/x/items', 'acme.example.com')).body).toBe('acme');
});

test('a raw fragment is not part of the routed path or query', async () => {
  const app = await create(App);
  await listen(app);
  const { port } = app.getHttpServer().address();
  for (const host of ['localhost', 'a@b']) {
    expect(await send(port, '/items#/x', host)).toEqual({ status: 200, body: 'items' });
    expect(JSON.parse((await send(port, '/x/items?q=1#?q=2', host)).body).query).toEqual({ q: '1' });
  }
});

test('a CONNECT target does not lose its first segment', async () => {
  const app = await create(App);
  await listen(app);
  const { port } = app.getHttpServer().address();
  expect((await send(port, '/any', 'localhost', 'CONNECT')).status).toBe(200);
  for (const target of ['abc:1/x/any', 'abc:80', 'x/any']) {
    expect([target, (await send(port, target, 'localhost', 'CONNECT')).status]).toEqual([target, 404]);
    expect(originalUrl(target)).toBe('/' + target);
  }
});

test('the target starts after the authority, whatever colons surround it', () => {
  for (const origin of ['http://localhost', 'https://localhost:8443', 'http://[::1]:3000', '']) {
    expect(originalUrl(origin + '/a:b/c?q=http://z/items#/x')).toBe('/a:b/c?q=http://z/items');
  }
  expect(originalUrl('http://localhost:3000?q=1')).toBe('/?q=1');
  expect(originalUrl('http://localhost:3000')).toBe('/');
});
