import { BadRequestException, HttpException, RequestMethod } from '@nestjs/common';
import { LegacyRouteConverter } from '@nestjs/core/internal';
import { match, parse, pathToRegexp } from 'path-to-regexp';
import type { BunRequestWrapper } from './request.js';
import type { BunResponseWrapper } from './response.js';

type Params = BunRequestWrapper['params'];
export type Next = (error?: unknown) => void;
export type Handler = (req: BunRequestWrapper, res: BunResponseWrapper, next: Next) => unknown;
type ErrorHandler = (error: unknown, req: BunRequestWrapper, res: BunResponseWrapper, next: Next) => unknown;
type Layer = {
  method?: string;
  pattern: string;
  exact: boolean;
  order: number;
  fn: Handler;
  matches?: (path: string) => Params | false | typeof paramTooLong;
};
const simplePath = /^(?:\/(?:[A-Za-z0-9._~-]+|:[A-Za-z_][A-Za-z_0-9]*))+$/;

function segments(pattern: string) {
  return pattern === '/' ? [] : pattern.slice(1).split('/');
}

function overlaps(path: string, other: string, mount: boolean) {
  const left = segments(path);
  if (other !== '/' && !simplePath.test(other)) {
    let first: ReturnType<typeof parse>['tokens'][number] | undefined;
    try { first = parse(other).tokens[0]; } catch { return true; }
    if (first?.type !== 'text') return true;
    const literalPrefix = first.value.slice(0, first.value.lastIndexOf('/') + 1);
    const prefix = segments(stripTrailingSlash(literalPrefix || '/'));
    return prefix.every((part, index) => !left[index] || left[index].startsWith(':') || left[index] === part);
  }
  const right = segments(other);
  return (mount ? left.length >= right.length : left.length === right.length) &&
    right.every((part, index) => part.startsWith(':') || left[index].startsWith(':') || left[index] === part);
}

const noParams = Object.freeze(Object.create(null)) as Params;
export const paramTooLong = Symbol('parameter too long');
const registeredMethods = new Set(Object.values(RequestMethod).filter(name => typeof name === 'string'));

export function stripTrailingSlash(path: string) {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

export function mountPath(path = '/') {
  return stripTrailingSlash('/' + path.replace(/^\/+/, ''));
}

export function requestPath(url: string) {
  const query = url.indexOf('?');
  return stripTrailingSlash(query === -1 ? url : url.slice(0, query));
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

export function methodMatches(method: string | undefined, request: string) {
  return method === undefined || method === request || (request === 'HEAD' && method === 'GET');
}

export function isMounted(path: string, mount: string) {
  return mount === '/' || path === mount || path.startsWith(mount + '/');
}

function firstSegment(path: string) {
  const end = path.indexOf('/', 1);
  return end === -1 ? path : path.slice(0, end);
}

function addLayer(map: Map<string, Layer[]>, key: string, layer: Layer) {
  const layers = map.get(key);
  if (layers) layers.push(layer);
  else map.set(key, [layer]);
}

export class Router {
  private readonly staticRoutes = new Map<string, Layer[]>();
  private readonly dynamicRoutes = new Map<string, Layer[]>();
  private readonly middleware: Layer[] = [];
  private readonly candidateCache = new Map<Layer[] | undefined, Map<string, Layer[]>>();
  private order = 0;
  notFound?: Handler;
  onError?: ErrorHandler;

  constructor(readonly maxParamLength = 100) {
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

  get revision() { return this.order; }

  promote(upgrades: readonly string[]) {
    const routes = new Map<string, Layer[]>();
    for (const group of [...this.staticRoutes.values(), ...this.dynamicRoutes.values()]) {
      for (const layer of group) addLayer(routes, layer.pattern, layer);
    }

    return [...routes].filter(([pattern]) =>
      (pattern === '/' || simplePath.test(pattern)) &&
      !this.middleware.some(layer => overlaps(pattern, layer.pattern, !layer.exact)) &&
      !upgrades.some(path => overlaps(pattern, path, false)) &&
      ![...routes.keys()].some(other => other !== pattern && overlaps(pattern, other, false)),
    );
  }

  use(path: string | Handler, ...handlers: Handler[]) {
    if (typeof path === 'function') handlers.unshift(path);
    for (const fn of handlers) this.add('middleware', undefined, typeof path === 'string' ? path : '/', false, fn);
  }

  matcher(path: string, exact: boolean, limitParams = false) {
    const matcher = match<Params>(path, { end: exact, trailing: false, sensitive: true });
    return (candidate: string) => {
      const result = matcher(candidate);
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
    const pattern = stripTrailingSlash(normalizePath(path.startsWith('/') ? path : '/' + path));
    const tokens = parse(pattern).tokens;
    const literal = tokens.length === 1 && tokens[0].type === 'text' ? tokens[0].value : undefined;
    const layer: Layer = { method, pattern, exact, fn, order: this.order++ };
    if (kind === 'middleware') {
      if (literal === undefined) layer.matches = this.matcher(pattern, exact);
      else if (literal !== '/' || exact) {
        layer.matches = candidate => (exact ? candidate === literal : isMounted(candidate, literal)) && noParams;
      }
      this.middleware.push(layer);
    } else if (literal !== undefined) {
      addLayer(this.staticRoutes, literal, layer);
    } else {
      const prefix = tokens[0]?.type === 'text' ? tokens[0].value : '';
      const end = prefix.indexOf('/', 1);
      layer.matches = this.matcher(pattern, exact, true);
      addLayer(this.dynamicRoutes, end === -1 ? '' : prefix.slice(0, end), layer);
    }
    this.candidateCache.clear();
  }

  private candidates(method: string, path: string) {
    const fixed = this.staticRoutes.get(path);
    const dynamic = fixed ? undefined : this.dynamicRoutes.get(firstSegment(path));
    const key = fixed ?? dynamic;
    const verb = registeredMethods.has(method) ? method : '';
    let methods = this.candidateCache.get(key);
    const cached = methods?.get(verb);
    if (cached) return cached;
    const bucket = fixed ? this.dynamicRoutes.get(firstSegment(path)) : dynamic;
    const unbucketed = this.dynamicRoutes.get('');
    // Unknown paths and methods share a key. Match each candidate's path at dispatch time.
    const candidates = [...this.middleware, ...(fixed ?? []), ...(bucket ?? []), ...(unbucketed ?? [])]
      .filter(layer => methodMatches(layer.method, method))
      .sort((a, b) => a.order - b.order);
    if (!methods) {
      methods = new Map();
      this.candidateCache.set(key, methods);
    }
    methods.set(verb, candidates);
    return candidates;
  }

  dispatch(req: BunRequestWrapper, res: BunResponseWrapper, promoted?: Layer[]) {
    const path = requestPath(req.originalUrl);
    const candidates = promoted ?? this.candidates(req.method, path);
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
    this.advance();
    return this.res.result();
  }

  private fail(error: unknown) {
    const { req, res } = this;
    if (res.headersSent) return;
    const fallback = () => { if (!res.headersSent) res.status(500).end(); };
    if (!this.router.onError) return fallback();
    try {
      const result = this.router.onError(error, req, res, fallback);
      if (result instanceof Promise) void result.catch(fallback);
    } catch {
      fallback();
    }
  }

  private advance(error?: unknown) {
    const { res, candidates } = this;
    if (res.headersSent) return;
    if (error != null) return this.fail(error);
    while (this.index < candidates.length) {
      const layer = candidates[this.index++];
      let params: Params | false | typeof paramTooLong;
      try {
        params = layer.matches ? layer.matches(this.path) : noParams;
      } catch (cause) {
        return this.fail(cause instanceof URIError ? new BadRequestException('Invalid path parameter') : cause);
      }
      if (params === false) continue;
      if (params === paramTooLong) {
        this.rejectedLength = true;
        continue;
      }
      this.req.params = params === noParams ? undefined : params;
      this.invoke(layer.fn);
      return;
    }
    if (this.rejectedLength) {
      if (this.router.onError) return this.fail(new HttpException('URI Too Long', 414));
      res.status(414).end();
    } else if (this.router.notFound) this.invoke(this.router.notFound);
    else res.status(404).end();
  }

  private invoke(fn: Handler) {
    let continued = false;
    try {
      const result = fn(this.req, this.res, error => {
        if (continued) return;
        continued = true;
        this.advance(error);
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
