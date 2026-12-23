import assert from 'node:assert/strict';
import { once } from 'node:events';

const nativeResponse = globalThis.Response;
const load = () => import(process.env.PACKAGE_NAME);
const first = process.argv[2] === 'bun-first' ? await load() : undefined;
const { serve } = await import('@hono/node-server');
const other = serve({
  hostname: '127.0.0.1', port: 0, overrideGlobalObjects: false,
  fetch: () => new Response('other'),
});
try {
  if (!other.listening) await once(other, 'listening');
  const { BunAdapter } = first ?? await load();
  assert.equal(globalThis.Response, nativeResponse);
  const adapter = new BunAdapter();
  adapter.initHttpServer({});
  adapter.get('/cookies', (_, res) => {
    for (const cookie of ['a=1', 'b=2', 'c=3']) res.appendHeader('set-cookie', cookie);
    res.end('cookies');
  });
  adapter.useStaticAssets(import.meta.dir);
  const server = adapter.listen(0, '127.0.0.1');
  try {
    assert.equal(await (await fetch('http://127.0.0.1:' + other.address().port)).text(), 'other');
    const cookies = await fetch(server.bun.url + 'cookies');
    assert.equal(cookies.status, 200);
    assert.deepEqual(cookies.headers.getSetCookie(), ['a=1', 'b=2', 'c=3']);
    assert.equal(await cookies.text(), 'cookies');
    const file = await fetch(server.bun.url + 'fixture.txt');
    assert.equal(file.status, 200);
    assert.equal(await file.text(), 'static');
  } finally {
    await server.close();
  }
} finally {
  other.closeAllConnections();
  other.close();
}
