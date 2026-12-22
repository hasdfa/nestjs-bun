import { expect, test } from 'bun:test';
import { BunRequestWrapper } from '../../src/http/request.js';

const request = (signal: AbortSignal) => new BunRequestWrapper(new Request('http://localhost/', { signal }));

test('same close callback registered twice after abort runs twice', async () => {
  const req = request(AbortSignal.abort());
  const callback = () => { calls++; };
  let calls = 0;
  req.on('close', callback);
  req.on('close', callback);
  await Promise.resolve();
  expect(calls).toBe(2);
});

test('off on another socket event leaves the pending close callback registered', async () => {
  const { socket } = request(AbortSignal.abort());
  let calls = 0;
  const callback = () => { calls++; };
  socket.on('close', callback);
  socket.off('unrelated', callback);
  await Promise.resolve();
  expect(calls).toBe(1);
});

test('off close removes the most recent registration and preserves the order of the rest', async () => {
  const req = request(AbortSignal.abort());
  const calls: string[] = [];
  const callback = () => calls.push('first');
  req.on('close', callback);
  req.on('close', () => calls.push('second'));
  req.on('close', callback);
  req.off('close', callback);
  await Promise.resolve();
  expect(calls).toEqual(['first', 'second']);
});

test('removeListener accepts the original callback of a late once listener', async () => {
  const req = request(AbortSignal.abort());
  let calls = 0;
  const callback = () => { calls++; };
  req.once('close', callback);
  req.removeListener('close', callback);
  await Promise.resolve();
  expect(calls).toBe(0);
});

test('a close listener registered before abort fires once', async () => {
  const controller = new AbortController();
  const req = request(controller.signal);
  let calls = 0;
  req.once('close', () => { calls++; });
  controller.abort();
  await Promise.resolve();
  expect(calls).toBe(1);
});
