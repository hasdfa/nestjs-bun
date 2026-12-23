import { expect, test } from 'bun:test';
import { BunAdapter } from '../../src/http/index.js';
import type { Handler } from '../../src/http/router.js';

const headers = { 'content-type': 'application/json' };

test('native GET and HEAD parser skips do not leak into injected requests to the same route', async () => {
  const adapter = new BunAdapter();
  adapter.initHttpServer({});
  adapter.registerParserMiddleware();
  adapter.get('/body', (req, res) => res.setHeader('x-body', JSON.stringify(req.body ?? null)).end());
  const server = adapter.listen(0, '127.0.0.1');
  const url = new URL('/body', server.bun!.url);
  try {
    for (const method of ['GET', 'HEAD']) {
      const native = await fetch(url, { method, headers });
      expect(native.headers.get('x-body')).toBe('null');
      const injected = await adapter.dispatch(new Request(url, { method, headers, body: '{"id":7}' }));
      expect(injected.headers.get('x-body')).toBe('{"id":7}');
    }
  } finally {
    await server.close();
  }
});

test('parsing keeps its middleware position across configuration and short circuits', async () => {
  const adapter = new BunAdapter();
  const before: Handler = (req, res, next) => {
    res.setHeader('x-before', String(req.native.bodyUsed));
    if (req.params.id === 'skip') return res.status(202).end();
    next();
  };
  adapter.use('/body/:id', before);
  adapter.registerParserMiddleware();
  adapter.useBodyParser('json', true);
  adapter.post('/body/:id', (req, res) => res.json({ body: req.body, raw: req.rawBody?.toString() }));
  const post = (id: string, body: string) => adapter.dispatch(new Request('http://localhost/body/' + id, {
    method: 'POST', headers, body,
  }));
  const accepted = await post('parse', '{"id":7}');
  expect(accepted.headers.get('x-before')).toBe('false');
  expect(await accepted.json()).toEqual({ body: { id: 7 }, raw: '{"id":7}' });
  expect((await post('skip', '{')).status).toBe(202);
});

test('declining parsing after a synchronous reply stops the route chain', async () => {
  let end: () => void;
  let handled = false;
  const adapter = new BunAdapter({
    shouldParseBody() {
      end();
      return false;
    },
  });
  const capture: Handler = (_req, res, next) => {
    end = () => res.end('early');
    next();
  };
  adapter.use(capture);
  adapter.registerParserMiddleware();
  adapter.post('/', (_req, res) => { handled = true; res.end('late'); });
  const response = await adapter.dispatch(new Request('http://localhost/', { method: 'POST', headers, body: '{}' }));
  expect(await response.text()).toBe('early');
  expect(handled).toBe(false);
});
