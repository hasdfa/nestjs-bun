import { BadRequestException, HttpException, RequestMethod } from '@nestjs/common';
import { LegacyRouteConverter } from '@nestjs/core/router/legacy-route-converter.js';
import { match, parse, pathToRegexp } from 'path-to-regexp';
import type { BodyParser } from './body-parser.js';
import { hasNativeFraming, type BunRequestWrapper } from './request.js';
import { deliver, delivered, prepareStreamError } from './raw-response.js';
import type { BunResponseWrapper } from './response.js';

type Params = BunRequestWrapper['params'];
type MountPath = string | RegExp | (string | RegExp)[];
export type Next = (error?: unknown) => void;
export type Handler = (req: BunRequestWrapper, res: BunResponseWrapper, next: Next) => unknown;
type ErrorHandler = (error: unknown, req: BunRequestWrapper, res: BunResponseWrapper, next: Next) => unknown;
type Layer = {
  method?: string;
  order: number;
  route?: BunRequestWrapper['route'];
  matches?: (path: string, url: string) => Params | false | typeof paramTooLong;
} & ({ kind: 'route' | 'middleware'; fn: Handler } | { kind: 'parser'; parser: BodyParser });

const noParams = Object.freeze(Object.create(null)) as Params;
export const paramTooLong = Symbol('parameter too long');
const registeredMethods = new Set(Object.values(RequestMethod).filter(name => typeof name === 'string'));

export function stripTrailingSlash(path: string) {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

export function mountPath(path = '/', strict = false) {
  const mount = '/' + path.replace(/^\/+/, '');
  return strict ? mount : stripTrailingSlash(mount);
}

export function requestPath(url: string, strict = false) {
  const query = url.indexOf('?');
  const path = query === -1 ? url : url.slice(0, query);
  return strict ? path : stripTrailingSlash(path);
}

// Nest platform-node's normalizePath, using the same converter and validation.
export function normalizePath(path: string) {
  try {
    const converted = LegacyRouteConverter.tryConvert(path);
    pathToRegexp(converted);
    return converted;
  } catch (error) {
    if (error instanceof TypeError) LegacyRouteConverter.printError(path);
    throw error;
  }
}

function methodMatches(method: string | undefined, request: string) {
  return method === undefined || method === request || (request === 'HEAD' && method === 'GET');
}

export function isMounted(path: string, mount: string) {
  return mount === '/' || path === mount || path.startsWith(mount + '/');
}

/** As in Express, the match must start the path and end at a slash. */
function regExpMount(expression: RegExp): Layer['matches'] {
  const matches = (path: string) => {
    expression.lastIndex = 0;
    const mount = expression.exec(path)?.[0];
    return mount !== undefined && path.startsWith(mount) && (!mount || [undefined, '/'].includes(path[mount.length]));
  };
  return (candidate, url) => (matches(candidate) || (url[candidate.length] === '/' && matches(candidate + '/'))) && noParams;
}

type Bucket = {
  layers: Layer[];
  parent?: Bucket;
  children?: Map<string, Bucket>;
};

function addLayer(map: Map<string, Layer[]>, key: string, layer: Layer) {
  const layers = map.get(key);
  if (layers) layers.push(layer);
  else map.set(key, [layer]);
}

export class Router {
  private readonly staticRoutes = new Map<string, Layer[]>();
  private readonly root: Bucket = { layers: [] };
  private readonly candidateCache = new Map<Layer[], Map<string, Layer[]>>();
  private readonly nativeGets = new Map<string, Layer[]>();
  private order = 0;
  notFound?: Handler;
  onError?: ErrorHandler;

  constructor(
    readonly maxParamLength = 100,
    readonly strictTrailingSlash = false,
    private readonly preferExplicitHead = false,
  ) {
    // AbstractHttpAdapter delegates verb methods to its router instance.
    for (const verb of registeredMethods) {
      Object.defineProperty(this, verb.toLowerCase(), {
        value: (path: string | Handler, fn?: Handler) => {
          this.add('route', verb === 'ALL' ? undefined : verb,
            typeof path === 'string' ? path : '{*path}', true, fn ?? path as Handler);
        },
      });
    }
  }

  use(path: MountPath | Handler | Handler[], ...handlers: (Handler | Handler[])[]) {
    const mounted = !([path].flat() as unknown[]).some(item => typeof item === 'function');
    const paths = mounted ? [path].flat() as (string | RegExp)[] : ['/'];
    const layers = paths.map(item => item instanceof RegExp ? { matches: regExpMount(item), prefix: '' } : this.mount(item));
    for (const fn of (mounted ? handlers : [path as Handler, ...handlers]).flat()) {
      const matches: Layer['matches'] = layers.length === 1 ? layers[0].matches : (candidate, url) => {
        for (const { matches: layer } of layers) {
          const params = layer ? layer(candidate, url) : noParams;
          if (params !== false) return params;
        }
        return false;
      };
      this.addMiddleware({ kind: 'middleware', fn, matches, order: this.order++ }, layers.length === 1 ? layers[0].prefix : '');
    }
  }

  // Index only complete literal segments. Partial segments and optional groups still need the matcher.
  private bucket(path: string, register = false) {
    let bucket = this.root;
    for (let start = 1; start < path.length && (register || bucket.children);) {
      const slash = path.indexOf('/', start);
      const segment = slash === -1 ? path.slice(start) : path.slice(start, slash);
      let child = bucket.children?.get(segment);
      if (!child) {
        if (!register) break;
        child = { layers: [], parent: bucket };
        (bucket.children ??= new Map()).set(segment, child);
      }
      bucket = child;
      if (slash === -1) break;
      start = slash + 1;
    }
    return bucket;
  }

  private addMiddleware(layer: Layer, prefix = '') {
    this.bucket(prefix, true).layers.push(layer);
    this.candidateCache.clear();
    this.nativeGets.clear();
  }

  private mount(path: string) {
    const pattern = stripTrailingSlash(normalizePath(path.startsWith('/') ? path : '/' + path));
    const tokens = parse(pattern).tokens;
    if (tokens.length !== 1 || tokens[0].type !== 'text') {
      const text = tokens[0]?.type === 'text' ? tokens[0].value : '';
      return { prefix: text.slice(0, text.lastIndexOf('/')), matches: this.matcher(pattern, false) };
    }
    const literal = tokens[0].value;
    const matches: Layer['matches'] = literal === '/' ? undefined : candidate => isMounted(candidate, literal) && noParams;
    return { prefix: literal, matches };
  }

  useParser(parser: BodyParser) {
    this.addMiddleware({ kind: 'parser', parser, order: this.order++ });
  }

  matcher(path: string, exact: boolean, limitParams = false) {
    const matcher = match<Params>(path, { end: exact, trailing: false, sensitive: true });
    // Middleware always tries the slash removed from the request, so that it covers every route that does.
    const optionalSlash = !limitParams || path.includes('/{*') || path.endsWith('/}');
    return (candidate: string, url: string) => {
      let result = matcher(candidate);
      // Nest converts /a/* to /a/{*path}, where the slash before an empty wildcard is required.
      // The same slash can end an optional group, as in /a{/:id/}.
      if (!result && optionalSlash && url[candidate.length] === '/') result = matcher(candidate + '/');
      if (!result) return false;
      if (limitParams) {
        // Nest platform-node limits named route parameters, while wildcards are unrestricted.
        for (const key in result.params) {
          const value = result.params[key];
          if (typeof value === 'string' && value.length > this.maxParamLength) return paramTooLong;
        }
      }
      return result.params;
    };
  }

  add(kind: 'route' | 'middleware', method: string | undefined, path: string, exact: boolean, fn: Handler) {
    const normalized = normalizePath(path.startsWith('/') ? path : '/' + path);
    const pattern = this.strictTrailingSlash && exact ? normalized : stripTrailingSlash(normalized);
    const tokens = parse(pattern).tokens;
    const literal = tokens.length === 1 && tokens[0].type === 'text' ? tokens[0].value : undefined;
    const prefix = tokens[0]?.type === 'text' ? tokens[0].value : '';
    const mount = literal ?? prefix.slice(0, prefix.lastIndexOf('/'));
    const layer: Layer = { kind, method, fn, order: this.order++ };
    if (kind === 'route') layer.route = { path: pattern };
    if (kind === 'middleware') {
      if (literal === undefined) layer.matches = this.matcher(pattern, exact);
      else if (literal !== '/' || exact) {
        const inside = literal + '/';
        layer.matches = candidate => (candidate === literal || (!exact && candidate.startsWith(inside))) && noParams;
      }
      this.bucket(mount, true).layers.push(layer);
    } else if (literal !== undefined) {
      addLayer(this.staticRoutes, literal, layer);
    } else {
      if (exact && prefix.endsWith('/') && tokens.length === 2 && tokens[1].type === 'param') {
        const name = tokens[1].name;
        layer.matches = candidate => {
          if (!candidate.startsWith(prefix) || candidate.length === prefix.length ||
            candidate.indexOf('/', prefix.length) !== -1) return false;
          const segment = candidate.slice(prefix.length);
          const value = segment.includes('%') ? decodeURIComponent(segment) : segment;
          if (value.length > this.maxParamLength) return paramTooLong;
          const params: Params = Object.create(null);
          params[name] = value;
          return params;
        };
      } else layer.matches = this.matcher(pattern, exact, true);
      this.bucket(mount, true).layers.push(layer);
    }
    this.candidateCache.clear();
    this.nativeGets.clear();
  }

  private candidates(method: string, path: string) {
    const fixed = this.staticRoutes.get(path);
    const dynamic = fixed ? undefined : this.bucket(path);
    const key = fixed ?? dynamic!.layers;
    let methods = this.candidateCache.get(key);
    const cached = methods?.get(method);
    if (cached) return cached;
    const verb = registeredMethods.has(method) ? method : '';
    if (!verb && methods?.has('')) return methods.get('')!;
    // Cache by registration, never by arbitrary request strings.
    const candidates = fixed ? [...fixed] : [];
    for (let bucket: Bucket | undefined = dynamic ?? this.bucket(path); bucket; bucket = bucket.parent) {
      for (const layer of bucket.layers) candidates.push(layer);
    }
    const matching = candidates.filter(layer => methodMatches(layer.method, method)).sort((a, b) => a.order - b.order);
    if (!methods) {
      methods = new Map();
      this.candidateCache.set(key, methods);
    }
    methods.set(verb, matching);
    return matching;
  }

  dispatch(req: BunRequestWrapper, res: BunResponseWrapper) {
    const path = requestPath(req.originalUrl, this.strictTrailingSlash);
    if (req.method === 'GET' && req[hasNativeFraming]) {
      let layers = this.nativeGets.get(path);
      if (!layers) {
        layers = this.candidates('GET', path);
        // Bun discards GET bodies. A leading parser has no middleware state to clear.
        if (this.staticRoutes.has(path)) {
          if (layers[0]?.kind === 'parser') layers = layers.slice(1);
          this.nativeGets.set(path, layers);
        }
      }
      return new Dispatch(this, req, res, path, layers).run();
    }
    let candidates = this.candidates(req.method, path);
    if (this.preferExplicitHead && req.method === 'HEAD') {
      // A cached dynamic bucket may contain unrelated HEAD routes. Only defer GET
      // when this path has an explicit handler. Middleware and ALL retain their order.
      const lastHead = candidates.findLastIndex(layer => {
        if (layer.kind !== 'route' || layer.method !== 'HEAD') return false;
        if (!layer.matches) return true;
        try {
          const result = layer.matches(path, req.originalUrl);
          return result !== false && result !== paramTooLong;
        } catch {
          return true; // Let dispatch report the decoding error after middleware.
        }
      });
      if (lastHead > 0) {
        const ordered: Layer[] = [];
        const fallback: Layer[] = [];
        for (let i = 0; i <= lastHead; i++) {
          const layer = candidates[i];
          if (layer.kind === 'route' && layer.method === 'GET') fallback.push(layer);
          else ordered.push(layer);
        }
        candidates = ordered.concat(fallback, candidates.slice(lastHead + 1));
      }
    }
    return new Dispatch(this, req, res, path, candidates).run();
  }
}

class Dispatch {
  private index = 0;
  private rejectedLength = false;
  private reject?: (error: unknown) => void;

  constructor(
    private readonly router: Router,
    private readonly req: BunRequestWrapper,
    private readonly res: BunResponseWrapper,
    private readonly path: string,
    private readonly candidates: Layer[],
  ) {}

  run() {
    this.resume();
    return this.res.result();
  }

  fail(error: unknown) {
    const { req, res } = this;
    if (res[delivered]) return;
    const fallback = () => {
      if (res[delivered]) return;
      try {
        if (!res.headersSent) res.status(500);
        res.end();
      } catch {
        if (res[delivered]) return;
        // Middleware's own end() or writeHead() is what failed, so answer without it.
        prepareStreamError(res);
        res.statusCode = 500;
        res[deliver]();
      }
    };
    if (!this.router.onError) return fallback();
    try {
      const result = this.router.onError(error, req, res, fallback);
      if (result instanceof Promise) void result.catch(fallback);
    } catch {
      fallback();
    }
  }

  resume(error?: unknown) {
    const { res, candidates } = this;
    // Middleware may write the head and leave the body to a later handler.
    if (res[delivered]) return;
    // Express handlers call next('route') to try the next route.
    if (error != null && error !== 'route') return this.fail(error);
    while (this.index < candidates.length) {
      const layer = candidates[this.index++];
      if (layer.kind === 'parser') {
        this.req.params = undefined;
        try {
          if (layer.parser.start(this.req, this) || res[delivered]) return;
        } catch (cause) {
          return this.fail(cause);
        }
        continue;
      }
      let params: Params | false | typeof paramTooLong;
      try {
        params = layer.matches ? layer.matches(this.path, this.req.originalUrl) : noParams;
      } catch (cause) {
        return this.fail(cause instanceof URIError ? new BadRequestException('Invalid path parameter') : cause);
      }
      if (params === false) continue;
      if (params === paramTooLong) {
        this.rejectedLength = true;
        continue;
      }
      this.req.params = params === noParams ? undefined : params;
      if (layer.route) this.req.route = layer.route;
      this.invoke(layer.fn);
      return;
    }
    // A route that called next() did not answer the request.
    this.req.route = undefined;
    if (this.rejectedLength) {
      if (this.router.onError) return this.fail(new HttpException('URI Too Long', 414));
      this.invoke(() => { res.status(414).end(); });
    } else this.invoke(this.router.notFound ?? (() => { res.status(404).end(); }));
  }

  private invoke(fn: Handler) {
    let continued = false;
    try {
      const result = fn(this.req, this.res, error => {
        if (continued) return;
        continued = true;
        this.resume(error);
      });
      if (result instanceof Promise) {
        this.reject ??= this.fail.bind(this);
        void result.catch(this.reject);
      }
    } catch (error) {
      this.fail(error);
    }
  }
}
