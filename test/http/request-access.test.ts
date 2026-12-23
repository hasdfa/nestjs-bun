import { expect, test } from 'bun:test';
import { BunRequestWrapper } from '../../src/http/request.js';

test('request header snapshots preserve duplicate header values and remain mutable', () => {
  for (const withCookies of [false, true]) {
    const native = new Request('http://localhost/', { headers: { 'X-Example': 'alpha', cookie: 'a=1' } });
    native.headers.append('X-Example', 'beta');
    native.headers.append('cookie', 'b=2');
    if (withCookies) {
      native.headers.append('set-cookie', 'a=1');
      native.headers.append('set-cookie', 'b=2');
    }
    const req = new BunRequestWrapper(native);
    expect(req.headers).toStrictEqual(Object.fromEntries(native.headers));
    req.headers['x-example'] = 'updated';
    expect(req.headers['x-example']).toBe('updated');
    expect(native.headers.get('x-example')).toBe('alpha, beta');
  }
});

test('repeated query access retains parsed duplicates and middleware changes', () => {
  const req = new BunRequestWrapper(new Request('http://localhost/?q=first&q=a+b&other=%2F'));
  expect(req.query.q).toEqual(['first', 'a b']);
  expect(req.query.other).toBe('/');
  req.query.q = 'updated';
  expect(req.query.q).toBe('updated');
});
