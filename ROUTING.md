# HTTP routing and migration

Configure the adapter before starting Nest.

## Keep selected bodies unread

```ts
import { BunAdapter } from 'nestjs-bun';

const adapter = new BunAdapter({
  serve: { maxRequestBodySize: 2 * 1024 * 1024 },
  shouldParseBody: (method, path) =>
    !(method === 'POST' && (path === '/auth' || path.startsWith('/auth/'))),
});
adapter.useBodyParser('json', true, { limit: 64 * 1024 });
```

The synchronous callback runs for both Nest's automatic parser and types enabled by `useBodyParser()`. It receives the HTTP method and the original encoded pathname, including any global prefix and trailing slash, without the query string. A false result skips the parser, including its limit and `rawBody` capture. An earlier middleware can still consume the body. The next reader must enforce its own limit. The following example accepts streaming requests and counts actual bytes.

```ts
import { PayloadTooLargeException } from '@nestjs/common';

async function readLimited(request: Request, limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid byte limit');
  if (request.bodyUsed) throw new TypeError('Body already consumed');
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => undefined);
        throw new PayloadTooLargeException();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}
```

Pass `req.native` to a single reader. For example, call `await readLimited(req.native, 65536)` in a controller, or let a library that enforces a limit read the original request directly. Unsupported media types remain unread. Set the listener ceiling above every application limit if clients need Nest's error envelope. Bun can reject excessive bytes before any Nest code runs. Dispatcher injection bypasses listener limits.

## Route matching, errors and JSON

```ts
const adapter = new BunAdapter({
  strictTrailingSlash: true,
  preferExplicitHead: true,
  globalNotFound: true,
  maxParamLength: 256,
  jsonContentType: 'application/json; charset=utf-8',
});
```

- With `strictTrailingSlash`, an exact route registered as `/ready` misses `/ready/`. Both Nest 11 and 12 remove a final slash from controller paths before registration. To serve only the slash form, register it directly with `adapter.get('/ready/', handler)`. A prefix mount such as `adapter.use('/ready', guard)` still covers both forms and descendants. Empty optional wildcards such as `/files/{*rest}` still require the slash. WebSocket and Socket.IO path rules remain unchanged.
- Static paths match before percent-decoding, as on Express. `/%72eady` is a 404 for a route registered as `/ready`, while Fastify answers it. Decoding applies to named and wildcard parameters.
- Bun resolves dot segments before the adapter sees the request, also in the form `%2e%2e`, unless the `Host` header is missing or invalid. `/x/../admin` reaches the route `/admin` and its middleware and guards. A proxy that restricts paths must resolve them first.
- Normally HEAD can reach a GET handler before a later explicit HEAD. With `preferExplicitHead`, matching HEAD routes get the first chance. GET handlers deferred by this preference run after the last matching HEAD if it calls `next()`. Middleware and ALL handlers retain their relative order and may finish the request before HEAD. HEAD responses omit the body.
- With `globalNotFound`, Nest handles misses even outside the global prefix, including method mismatches. This lets a global exception filter shape those errors on Nest 12. Nest 11 already does this. A registered OPTIONS handler still takes precedence.
- The existing `maxParamLength` defaults to 100 UTF-16 code units per decoded named parameter. The router tries other candidates after an overlong match, including unrestricted wildcards. If none responds, the request gets 414. Set the limit above your schema's maximum if the validator must produce a 400 for values just beyond that maximum. Middleware parameters are unrestricted.
- The default JSON type is `application/json;charset=utf-8`. `jsonContentType` sets the default for JSON replies, including those from exception filters. An explicit Content-Type wins. The default configuration retains Bun's native `Response.json` path.

`req.socket.remoteAddress` and `req.ip` both report the direct TCP peer. Neither reads forwarding headers. Dispatcher injection has no TCP peer. Only derive a proxy address in application code after verifying the immediate peer and the proxy's header policy.

## Static cache policy and HTML fallback

```ts
import type { BunRequestWrapper, BunResponseWrapper } from 'nestjs-bun';

adapter.useStaticAssets('./public', {
  prefix: '/assets',
  setHeaders(res, filename) {
    const hashed = /[.][a-f0-9]{8,}[.](js|css)$/.test(filename);
    res.setHeader('cache-control', hashed ? 'public, max-age=31536000, immutable' : 'no-cache');
  },
});

adapter.get('/app/{*page}', (req: BunRequestWrapper, res: BunResponseWrapper, next?: Function) => {
  if (!req.native.headers.get('accept')?.includes('text/html')) return next?.();
  const index = Bun.file('./public/index.html');
  res.setHeader('cache-control', 'no-cache').setHeader('content-type', 'text/html; charset=utf-8');
  return res.commit(index);
});
```

The callback receives the resolved filename and the request as a third argument. It runs after file checks and before conditional responses, including 304. Keep assets and API routes outside `/app/` so their misses reach the Nest 404 handler. The GET fallback also serves HEAD. Use a fixed, deployed index file and a dedicated public directory.

## Passing a web Response directly

`adapter.reply(res, webResponse, statusCode?)` forwards a fresh web Response. The explicit status argument wins, then the Response status. Response headers replace matching wrapper headers, except that Set-Cookie fields append independently. The body streams and is cancelled on abort or when the method or status forbids a body. A consumed or locked body throws before sending. Nest 12 controller-returned responses continue through Nest's own streaming path.

When forwarding an upstream response, keep its headers consistent with the body. Bun's `fetch()` can decode gzip while retaining the compressed Content-Length and Content-Encoding. Use `fetch(url, { decompress: false })` for the original bytes. If you transform or decompress the payload yourself, rebuild the Response with updated representation headers and validators. Strip connection-specific headers at the proxy boundary.
