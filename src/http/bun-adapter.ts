import { AbstractHttpAdapter } from '@nestjs/core';
import { RequestMethod, StreamableFile } from '@nestjs/common';
import type { NestApplicationOptions, VersioningOptions } from '@nestjs/common';
import type { CorsOptions, CorsOptionsDelegate, RouteInfo, VersionValue } from '@nestjs/common/internal';
import { BodyParser } from './body-parser.js';
import type { ParserOptions, ParserType } from './body-parser.js';
import { BunRequestWrapper } from './request.js';
import { BunResponseWrapper } from './response.js';
import { Router, isMounted, methodMatches, mountPath, normalizePath, paramTooLong, requestPath } from './router.js';
import type { Handler } from './router.js';
import { BunHttpServer, hasUpgrades } from './server-shim.js';
import type { BunServeOptions } from './server-shim.js';
import { cors } from './cors.js';
import { staticAssets } from './static.js';
import { versionFilter } from './versioning.js';
import type { BunUpgrade } from './upgrade.js';

export interface BunAdapterOptions {
  serve?: BunServeOptions;
  maxParamLength?: number;
}

export class BunAdapter extends AbstractHttpAdapter<BunHttpServer, BunRequestWrapper, BunResponseWrapper> {
  private readonly router: Router;
  private readonly parser: BodyParser;
  private parserRegistered = false;
  private closing = false;
  private return503OnClosing = false;

  constructor(private readonly config: BunAdapterOptions = {}) {
    const router = new Router(config.maxParamLength);
    super(router);
    this.router = router;
    this.parser = new BodyParser();
  }

  initHttpServer(options: NestApplicationOptions) {
    if (this.httpServer) return;
    this.return503OnClosing = !!options.return503OnClosing;
    this.httpServer = new BunHttpServer(this.config.serve ?? {}, options, this.fetch, () => this.nativeRoutes());
  }

  private nativeRoutes(): Bun.Serve.RoutesWithUpgrade<BunUpgrade, string> {
    const routes: Bun.Serve.RoutesWithUpgrade<BunUpgrade, string> = {};
    if (this.return503OnClosing) return routes;
    const revision = this.router.revision;
    const upgrades = this.httpServer.upgradeRevision;
    const verbs = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'] as const;
    for (const [pattern, layers] of this.router.promote(this.httpServer.upgradePaths())) {
      const byMethod: Partial<Record<typeof verbs[number],
        (request: Request, server: Bun.Server<BunUpgrade>) => Response | Promise<Response> | undefined>> = {};
      for (const verb of verbs) {
        const candidates = layers.filter(layer => methodMatches(layer.method, verb));
        if (!candidates.length) continue;
        const literal = !pattern.includes(':');
        byMethod[verb] = (request, server) => {
          if (revision !== this.router.revision || upgrades !== this.httpServer.upgradeRevision) return this.fetch(request, server);
          const req = new BunRequestWrapper(request, server);
          if (literal && requestPath(req.originalUrl) !== pattern) return this.fetch(request, server);
          return this.router.dispatch(req, new BunResponseWrapper(req.method, request), candidates);
        };
      }
      routes[pattern] = byMethod;
      if (pattern !== '/') routes[pattern + '/'] = byMethod;
    }
    return routes;
  }

  private readonly fetch = (request: Request, server: Bun.Server<BunUpgrade>): Response | Promise<Response> | undefined => {
    if (this.httpServer[hasUpgrades] && !(this.closing && this.return503OnClosing) && this.httpServer.upgrade(request, server)) return;
    return this.dispatch(request, server);
  };

  readonly dispatch = (request: Request, server?: Bun.Server<unknown>): Response | Promise<Response> => {
    if (this.closing && this.return503OnClosing) {
      return new Response('Service Unavailable', { status: 503 });
    }
    const req = new BunRequestWrapper(request, server);
    return this.router.dispatch(req, new BunResponseWrapper(req.method, request));
  };

  listen(port: string | number, callback?: () => void): BunHttpServer;
  listen(port: string | number, hostname: string, callback?: () => void): BunHttpServer;
  listen(port: string | number, hostname?: string | (() => void), callback?: () => void) {
    return this.httpServer.listen(port, typeof hostname === 'string' ? hostname : undefined,
      typeof hostname === 'function' ? hostname : callback);
  }

  beforeClose() {
    this.closing = true;
  }

  close() {
    return this.httpServer?.close();
  }

  getType() { return 'bun'; }
  getRequestHostname(req: BunRequestWrapper) { return req.hostname; }
  getRequestMethod(req: BunRequestWrapper) { return req.method; }
  getRequestUrl(req: BunRequestWrapper) { return req.originalUrl; }
  isHeadersSent(res: BunResponseWrapper) { return res.headersSent; }
  getHeader(res: BunResponseWrapper, name: string) { return res.getHeader(name); }
  setHeader(res: BunResponseWrapper, name: string, value: string) { return res.setHeader(name, value); }
  appendHeader(res: BunResponseWrapper, name: string, value: string) { return res.appendHeader(name, value); }
  status(res: BunResponseWrapper, code: number) { return res.status(code); }
  end(res: BunResponseWrapper, body?: string) { return res.end(body); }
  redirect(res: BunResponseWrapper, code: number, url: string) { return res.redirect(code, url); }
  render() { throw new Error('View rendering is not supported by BunAdapter'); }
  setViewEngine() { throw new Error('View engines are not supported by BunAdapter'); }

  useStaticAssets(directory: string, options?: { prefix?: string }) {
    const prefix = options?.prefix ?? '/';
    this.router.use(prefix, staticAssets(directory, prefix));
    return this;
  }

  enableCors(options?: CorsOptions | CorsOptionsDelegate<BunRequestWrapper>) {
    this.router.use(cors(options));
    return this;
  }

  reply(res: BunResponseWrapper, body: unknown, statusCode?: number) {
    if (statusCode !== undefined) res.status(statusCode);
    if (body instanceof StreamableFile) return res.file(body);
    return res.send(body);
  }

  normalizePath(path: string) { return normalizePath(path); }
  isRouteOrderSensitive() { return true; }

  getRouteMatchingOptions() {
    return {
      caseSensitive: true,
      ignoreTrailingSlash: true,
      removesTrailingSlash: true,
      maxParamLength: this.router.maxParamLength,
    };
  }

  setErrorHandler(handler: Function) {
    this.router.onError = (error, req, res, next) => handler(error, req, res, next);
  }

  // Nest platform-node mounts its not-found handler on the prefix and excluded paths.
  setNotFoundHandler(handler: Function, prefix?: string, excludedRoutes?: RouteInfo[]) {
    const mount = mountPath(prefix);
    const exclusions = (excludedRoutes ?? []).map(route => this.router.matcher(normalizePath(mountPath(route.path)), true));
    this.router.notFound = (req, res, next) => {
      const path = requestPath(req.originalUrl);
      if (isMounted(path, mount) || exclusions.some(matches => {
        const result = matches(path);
        return result !== false && result !== paramTooLong;
      })) return handler(req, res, next);
      return res.status(404).end();
    };
  }

  // Nest platform-node distinguishes route-bound middleware and the core's "$" marker.
  createMiddlewareFactory(requestMethod: RequestMethod) {
    const method = RequestMethod[requestMethod];
    return (path: string, handler: Function) => {
      const markedExact = path.endsWith('$');
      this.router.add('middleware', method === 'ALL' ? undefined : method,
        markedExact ? path.slice(0, -1) : path, method !== undefined || markedExact, handler as Handler);
    };
  }

  registerParserMiddleware(_prefix?: string, rawBody = false) {
    this.parser.enable(rawBody);
    this.registerParser();
  }

  useBodyParser(type: ParserType, rawBody: boolean, options?: ParserOptions) {
    this.parser.configure(type, rawBody, options);
    this.registerParser();
    return this;
  }

  private registerParser() {
    if (this.parserRegistered) return;
    this.parserRegistered = true;
    this.router.use(this.parser.handle);
  }

  applyVersionFilter(handler: Function, version: VersionValue, options: VersioningOptions) {
    return versionFilter(handler, version, options) as ReturnType<AbstractHttpAdapter<BunHttpServer, BunRequestWrapper, BunResponseWrapper>['applyVersionFilter']>;
  }
}
