import { expect, spyOn, test } from 'bun:test';
import { Logger } from '@nestjs/common';
import { BunAdapter, type BunResponseWrapper } from '../../src/http/index.js';
import type { Handler } from '../../src/http/router.js';

const headers = { 'content-type': 'Application/Problem+JSON; charset=utf-8' };

test('native parsing forwards falsy JSON values without treating them as skipped', async () => {
  const adapter = new BunAdapter();
  adapter.initHttpServer({});
  adapter.registerParserMiddleware();
  adapter.post('/', (req, res) => res.json({ value: req.body }));
  const server = adapter.listen(0, '127.0.0.1');
  try {
    for (const value of [false, null, 0, '']) {
      const result = await fetch(server.bun!.url, { method: 'POST', headers, body: JSON.stringify(value) });
      expect(await result.json()).toStrictEqual({ value });
    }
  } finally {
    await server.close();
  }
});

test('a stream error before decoding is a read error even if it is a SyntaxError', async () => {
  const adapter = new BunAdapter();
  adapter.registerParserMiddleware();
  adapter.setErrorHandler((error: Error, _req: unknown, res: BunResponseWrapper) => res.status(400).end(error.message));
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new SyntaxError('stream')); } });
  const result = await adapter.dispatch(new Request('http://localhost/', { method: 'POST', headers, body }));
  expect(result.status).toBe(400);
  expect(await result.text()).toBe('Could not read request body');
});

test('a throwing body setter still goes through the router error path', async () => {
  const adapter = new BunAdapter();
  const readOnly: Handler = (req, _res, next) => {
    Object.defineProperty(req, 'body', { writable: false });
    next();
  };
  adapter.use(readOnly);
  adapter.registerParserMiddleware();
  adapter.post('/', (_req, res) => res.end('unexpected'));
  const result = await adapter.dispatch(new Request('http://localhost/', { method: 'POST', headers, body: '{}' }));
  expect(result.status).toBe(500);
});

test('byte parsing assigns the parsed body before rawBody and preserves setter errors', async () => {
  for (const property of ['body', 'rawBody']) {
    const adapter = new BunAdapter();
    const block: Handler = (req, _res, next) => {
      Object.defineProperty(req, property, { set() { throw new Error('read only'); } });
      next();
    };
    adapter.use(block);
    adapter.registerParserMiddleware('', true);
    adapter.setErrorHandler((error: Error & { status?: number }, req: { body?: unknown }, res: BunResponseWrapper) =>
      res.status(error.status ?? 500).json({ message: error.message, body: req.body }));
    const response = await adapter.dispatch(new Request('http://localhost/', { method: 'POST', headers, body: '42' }));
    expect(response.status).toBe(property === 'body' ? 400 : 500);
    expect(await response.json()).toEqual(property === 'body'
      ? { message: 'Invalid request body' }
      : { message: 'read only', body: 42 });
  }
});

test('an unsupported parser type is reported', () => {
  const warn = spyOn(Logger, 'warn').mockImplementation(() => {});
  try {
    new BunAdapter().useBodyParser('raw' as 'text', false);
    expect(warn).toHaveBeenCalledWith('Body parser type "raw" is not supported. Read the body from req.native instead.', 'BunAdapter');
  } finally {
    warn.mockRestore();
  }
});
