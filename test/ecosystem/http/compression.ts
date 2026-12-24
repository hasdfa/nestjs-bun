import { expect, test } from 'bun:test';
import { Controller, Get, Header, Module, Res, Sse, StreamableFile } from '@nestjs/common';
import compression from 'compression';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { Subject } from 'rxjs';
import { BunAdapter } from '../../../src/http/index.js';
import type { BunResponseWrapper } from '../../../src/http/index.js';
import { httpApps, listen } from '../../helpers.js';
import { open, until } from './client.js';

const { create } = httpApps();
const text = 'compressible '.repeat(500);
// Hex halves under gzip, so this still pushes megabytes through backpressure.
const large = randomBytes(4 << 20).toString('hex');
let events = new Subject<{ data: string }>();
let source: Readable | undefined;

@Controller()
class Bodies {
  @Get('json')
  json() { return { text }; }

  @Get('text')
  text() { return text; }

  @Get('small')
  small() { return { small: true }; }

  @Get('binary')
  @Header('content-type', 'image/png')
  binary() { return Buffer.from(text); }

  @Get('encoded')
  @Header('content-type', 'text/plain')
  @Header('content-encoding', 'gzip')
  encoded() { return gzipSync(text); }

  @Get('large')
  large() {
    const chunks = Array.from({ length: Math.ceil(large.length / 65536) }, (_, i) => Buffer.from(large.slice(i * 65536, (i + 1) * 65536)));
    return new StreamableFile(Readable.from(chunks), { type: 'text/plain' });
  }

  @Get('web')
  web(@Res() res: BunResponseWrapper) {
    return res.webResponse(new Response(text, { headers: { 'content-type': 'text/plain' } }));
  }

  @Get('endless')
  @Header('content-type', 'text/plain')
  endless(@Res() res: BunResponseWrapper) {
    source = new Readable({ read() { this.push(randomBytes(16384).toString('hex')); } });
    source.on('error', () => {});
    res.raw.on('close', () => source?.destroy());
    source.pipe(res.raw);
  }

  @Get('flushed')
  async flushed(@Res() res: BunResponseWrapper & { flush(): void }) {
    res.setHeader('content-type', 'text/plain');
    res.raw.write('first');
    res.flush();
    await Bun.sleep(150);
    res.raw.end('second');
  }

  @Sse('events')
  events() { return events; }
}

@Module({ controllers: [Bodies] })
class BodiesModule {}

async function start(adapter = new BunAdapter()) {
  const app = await create(BodiesModule, adapter);
  app.use(compression());
  return app;
}

async function client() {
  const call = await listen(await start());
  return (path: string, encoding = 'gzip', init: RequestInit = {}) =>
    call(path, { ...init, headers: { 'accept-encoding': encoding }, decompress: false } as BunFetchRequestInit);
}

test('JSON and text are compressed with the negotiated encoding', async () => {
  const get = await client();
  for (const path of ['/json', '/text']) {
    const gzip = await get(path);
    expect(gzip.headers.get('content-encoding')).toBe('gzip');
    expect(gzip.headers.get('vary')).toBe('Accept-Encoding');
    const body = Buffer.from(await gzip.arrayBuffer());
    expect(body.length).toBeLessThan(text.length / 4);
    expect(gunzipSync(body).toString()).toBe(path === '/json' ? JSON.stringify({ text }) : text);
  }
  const brotli = await get('/json', 'br');
  expect(brotli.headers.get('content-encoding')).toBe('br');
  expect(JSON.parse(brotliDecompressSync(Buffer.from(await brotli.arrayBuffer())).toString())).toEqual({ text });
});

test('small, incompressible, already encoded, HEAD and unnegotiated responses pass through', async () => {
  const get = await client();
  const small = await get('/small');
  expect(small.headers.get('content-encoding')).toBeNull();
  expect(await small.json()).toEqual({ small: true });
  const binary = await get('/binary');
  expect(binary.headers.get('content-encoding')).toBeNull();
  expect(await binary.text()).toBe(text);
  const encoded = await get('/encoded');
  expect(encoded.headers.get('content-encoding')).toBe('gzip');
  expect(gunzipSync(Buffer.from(await encoded.arrayBuffer())).toString()).toBe(text);
  const identity = await get('/json', 'identity');
  expect(identity.headers.get('content-encoding')).toBeNull();
  expect(await identity.json()).toEqual({ text });
  const head = await get('/json', 'gzip', { method: 'HEAD' });
  expect(head.status).toBe(200);
  expect(await head.text()).toBe('');
});

test('streams are compressed completely under backpressure', async () => {
  const get = await client();
  const response = await get('/large');
  expect(response.headers.get('content-encoding')).toBe('gzip');
  expect(gunzipSync(Buffer.from(await response.arrayBuffer())).toString() === large).toBe(true);
  const web = await get('/web');
  expect(web.headers.get('content-encoding')).toBe('gzip');
  expect(gunzipSync(Buffer.from(await web.arrayBuffer())).toString()).toBe(text);
});

test('static files are compressed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nestjs-bun-static-'));
  try {
    await Bun.write(join(directory, 'app.css'), text);
    const adapter = new BunAdapter();
    const app = await start(adapter);
    adapter.useStaticAssets(directory);
    const call = await listen(app);
    const response = await call('/app.css', { headers: { 'accept-encoding': 'gzip' }, decompress: false } as BunFetchRequestInit);
    expect(response.headers.get('content-encoding')).toBe('gzip');
    expect(response.headers.get('content-length')).not.toBe(String(text.length));
    expect(gunzipSync(Buffer.from(await response.arrayBuffer())).toString()).toBe(text);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('flush() delivers a compressed chunk before the response ends', async () => {
  const get = await client();
  const response = await get('/flushed');
  expect(response.headers.get('content-encoding')).toBe('gzip');
  const reader = response.body!.getReader();
  const started = performance.now();
  const chunks: Uint8Array[] = [];
  for (let first = true; ; first = false) {
    const { done, value } = await reader.read();
    if (done) break;
    if (first) expect(performance.now() - started).toBeLessThan(100);
    chunks.push(value);
  }
  expect(gunzipSync(Buffer.concat(chunks)).toString()).toBe('firstsecond');
});

test('SSE stays uncompressed, arrives event by event and unsubscribes on disconnect', async () => {
  events = new Subject();
  const app = await start();
  await listen(app);
  const connection = await open(await app.getUrl(), '/events', { 'accept-encoding': 'gzip' });
  await until(() => connection.received().includes('text/event-stream') && events.observed);
  events.next({ data: 'one' });
  await until(() => connection.received().includes('data: one'));
  expect(connection.received().toLowerCase()).not.toContain('content-encoding');
  events.next({ data: 'two' });
  await until(() => connection.received().includes('data: two'));
  connection.disconnect();
  await until(() => !events.observed);
});

test('a disconnect during a compressed stream stops the source', async () => {
  const app = await start();
  await listen(app);
  const connection = await open(await app.getUrl(), '/endless', { 'accept-encoding': 'gzip' });
  await until(() => connection.received().length > 100_000);
  expect(connection.received().toLowerCase()).toContain('content-encoding: gzip');
  connection.disconnect();
  await until(() => source?.destroyed);
});
