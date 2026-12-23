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
