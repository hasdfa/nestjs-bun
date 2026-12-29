import { expect, test } from 'bun:test';
import { BunResponseWrapper } from '../../src/http/response.js';

test('headerless JSON retains status and resolves all early readers with the same response', async () => {
  for (const status of [200, 201, 202, 422, 599]) {
    const res = new BunResponseWrapper('POST').status(status);
    const pending = res.result();
    expect(res.result()).toBe(pending);
    res.send({ status });
    const response = await pending;
    expect(res.result()).toBe(response);
    expect(response.status).toBe(status);
    expect(response.headers.get('content-type')).toBe('application/json;charset=utf-8');
    expect(res.getHeader('content-type')).toBe(response.headers.get('content-type')!);
    expect(await response.json()).toEqual({ status });
  }
});

test('headerless JSON retains native status validation and permits recovery', async () => {
  const res = new BunResponseWrapper('POST').status(600);
  expect(() => res.send({ invalid: true })).toThrow();
  expect(res.headersSent).toBe(false);
  const response = await res.status(500).json({ recovered: true }).result();
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ recovered: true });
});

test('headerless text and HEAD preserve method and status rules', async () => {
  const response = await new BunResponseWrapper('GET').send('text').result();
  expect(await response.text()).toBe('text');
  const head = await new BunResponseWrapper('HEAD').send('text').result();
  expect(head.body).toBeNull();
  const custom = await new BunResponseWrapper('GET').status(203).setHeader('x-test', 'one').send('text').result();
  expect(custom.status).toBe(203);
  expect(custom.headers.get('x-test')).toBe('one');
});

test('one response header survives serialization, inspection and late writes', async () => {
  const res = new BunResponseWrapper('GET').setHeader('X-Value', 'original');
  const response = await res.json({ toJSON: () => ({ value: res.getHeader('x-value') }) }).result();
  res.setHeader('X-Value', 'later');
  expect(response.headers.get('x-value')).toBe('original');
  expect(await response.json()).toEqual({ value: 'original' });
  expect(res.getHeader('x-value')).toBe('later');
  const text = new BunResponseWrapper('GET').setHeader('Content-Type', 'text/csv');
  expect((await text.send('hello').result()).headers.get('content-type')).toBe('text/csv');
  expect(() => text.setHeader('invalid name', 'x')).toThrow();
  expect(() => new BunResponseWrapper('GET').setHeader('x-value', 'bad\nvalue')).toThrow();
});

test('appending after setting a cookie preserves both values', async () => {
  const res = new BunResponseWrapper('GET').setHeader('Set-Cookie', 'a=1');
  res.appendHeader('set-cookie', 'b=2');
  const response = await res.json({ ok: true }).result();
  expect(response.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
});

test('JSON serialization can replace a pending header and append multiple cookies', async () => {
  const res = new BunResponseWrapper('GET').setHeader('x-first', 'initial');
  const response = await res.json({ toJSON() {
    res.removeHeader('x-first').setHeader('content-type', 'application/problem+json');
    res.appendHeader('set-cookie', 'a=1').appendHeader('set-cookie', 'b=2');
    return { ok: true };
  } }).result();
  expect(response.headers.has('x-first')).toBe(false);
  expect(response.headers.get('content-type')).toBe('application/problem+json');
  expect(response.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
});

test('empty and Buffer replies snapshot a single header and preserve body bytes', async () => {
  const empty = new BunResponseWrapper('GET').setHeader('Set-Cookie', 'a=1').end();
  const response = await empty.result();
  empty.appendHeader('set-cookie', 'b=2');
  expect(response.body).toBeNull();
  expect(response.headers.getSetCookie()).toEqual(['a=1']);

  const bytes = Buffer.from([0, 255, 128]);
  const binary = new BunResponseWrapper('GET').send(bytes);
  const sent = await binary.result();
  binary.setHeader('content-type', 'text/plain');
  expect(sent.headers.get('content-type')).toBe('application/octet-stream');
  expect(await sent.bytes()).toEqual(new Uint8Array(bytes));
});
