import { AbstractHttpAdapter } from '@nestjs/core';
import { InternalServerErrorException, Logger, RequestMethod, StreamableFile } from '@nestjs/common';
import type { NestApplicationOptions, VersioningOptions } from '@nestjs/common';
import type { CorsOptions, CorsOptionsDelegate } from '@nestjs/common/interfaces/external/cors-options.interface.js';
import type { RouteInfo } from '@nestjs/common/interfaces/middleware/middleware-configuration.interface.js';
import type { VersionValue } from '@nestjs/common/interfaces/version-options.interface.js';
import { requireBun } from '../internal/runtime.js';
import { BodyParser } from './body-parser.js';
import type { ParserOptions, ParserType } from './body-parser.js';
import { BunRequestWrapper } from './request.js';
import { BunResponseWrapper } from './response.js';
import { Router, isMounted, mountPath, normalizePath, paramTooLong, requestPath } from './router.js';
import type { Handler } from './router.js';
import { BunHttpServer, beginDrain, hasUpgrades, intercept, trackDispatch } from './server-shim.js';
import type { BunServeOptions } from './server-shim.js';
import { cors } from './cors.js';
import { staticAssets, type StaticOptions } from './static.js';
import { versionFilter } from './versioning.js';
import { Views } from './views.js';
import type { BunViewOptions } from './views.js';
import type { BunUpgrade } from './upgrade.js';

export type BunDispatch = (request: Request, server?: Bun.Server<unknown>) => Response | Promise<Response>;

export interface BunAdapterOptions {
  wrapDispatch?: (next: BunDispatch) => BunDispatch;
  drainTimeoutMs?: number;
  /** Builds the reply to a request refused during shutdown. Return a new Response each time. */
  drainResponse?: (request: Request) => Response;
  serve?: BunServeOptions;
  maxParamLength?: number;
  strictTrailingSlash?: boolean;
  preferExplicitHead?: boolean;
  globalNotFound?: boolean;
  jsonContentType?: string;
  /** Return false to leave the native body unread. The path excludes the query string. */
  shouldParseBody?: (method: string, path: string) => boolean;
}

export class BunAdapter extends AbstractHttpAdapter<BunHttpServer, BunRequestWrapper, BunResponseWrapper> {
  private readonly router: Router;
  private readonly parser: BodyParser;
  private parserRegistered = false;
  private readonly handle: BunDispatch;
  private return503OnClosing = false;
  private readonly views = new Views();

  constructor(private readonly config: BunAdapterOptions = {}) {
    requireBun('BunAdapter');
    const timeout = config.drainTimeoutMs;
    if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 0 || timeout > 2_147_483_647)) {
      throw new RangeError('drainTimeoutMs must be an integer from 0 to 2147483647');
    }
    const router = new Router(config.maxParamLength, config.strictTrailingSlash, config.preferExplicitHead);
    super(router);
    this.router = router;
    this.handle = config.wrapDispatch ? config.wrapDispatch(this.route) : this.route;
    this.parser = new BodyParser(config.shouldParseBody);
  }

  initHttpServer(options: NestApplicationOptions) {
    if (this.httpServer) return;
    this.return503OnClosing = !!options.return503OnClosing;
    this.httpServer = new BunHttpServer(this.config.serve ?? {}, options, this.fetch, this.config.drainTimeoutMs);
  }

  private readonly fetch = (request: Request, server: Bun.Server<BunUpgrade>): Response | Promise<Response> | undefined => {
    if (this.httpServer[hasUpgrades] && !this.httpServer.draining) {
      const intercepted = this.httpServer[intercept](request, server);
      if (intercepted !== false) return intercepted === true ? undefined : intercepted;
    }
    return this.dispatch(request, server);
  };

  readonly dispatch = (request: Request, server?: Bun.Server<unknown>): Response | Promise<Response> => {
    if (this.httpServer?.draining) {
      return this.refuse(request);
    }
    if (this.config.drainTimeoutMs !== undefined && this.httpServer) {
      return this.httpServer[trackDispatch](this.handle, request, server);
    }
    return this.handle(request, server);
  };

  private refuse(request: Request) {
    if (this.config.drainResponse) {
      try {
        const response = this.config.drainResponse(request);
        // Bun answers a used Response with its own error page.
        if (!(response instanceof Response) || response.bodyUsed) throw new TypeError('drainResponse must return a new Response');
        response.headers.set('connection', 'close');
        return response;
      } catch (error) {
        new Logger(BunAdapter.name).error(error);
      }
    }
    return new Response('Service Unavailable', { status: 503, headers: { connection: 'close' } });
  }

  private readonly route: BunDispatch = (request, server) => {
    const req = new BunRequestWrapper(request, server);
    return this.router.dispatch(req, new BunResponseWrapper(req.method, request, this.config.jsonContentType));
  };

  listen(port: string | number, callback?: () => void): BunHttpServer;
  listen(port: string | number, hostname: string, callback?: () => void): BunHttpServer;
  listen(port: string | number, hostname?: string | (() => void), callback?: () => void) {
    return this.httpServer.listen(port, typeof hostname === 'string' ? hostname : undefined,
      typeof hostname === 'function' ? hostname : callback);
  }

  beforeClose() {
    if (this.return503OnClosing || this.config.drainTimeoutMs !== undefined) this.beginDrain();
  }

  beginDrain() {
    this.httpServer[beginDrain]();
  }

  waitForDispatches() {
    return this.httpServer.waitForDispatches();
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
  async render(res: BunResponseWrapper, view: string, options: unknown) {
    if (!this.views.configured) {
      throw new InternalServerErrorException('No view engine is configured; call app.setViewEngine() to use @Render().');
    }
    const html = await this.views.render(view, options !== null && typeof options === 'object' ? options : {});
    if (res.getHeader('content-type') === undefined) res.setHeader('content-type', 'text/html; charset=utf-8');
    return res.end(html);
  }

  setViewEngine(engine: string | BunViewOptions) {
    this.views.setEngine(engine);
    return this;
  }

  setBaseViewsDir(path: string | string[]) {
    this.views.setRoots(path);
    return this;
  }

  setLocal(key: string, value: unknown) {
    this.views.setLocal(key, value);
    return this;
  }

  useStaticAssets(directory: string, options: StaticOptions = {}) {
    this.router.use(options.prefix ?? '/', staticAssets(directory, options, this.router.strictTrailingSlash));
    return this;
  }

  enableCors(options?: CorsOptions | CorsOptionsDelegate<BunRequestWrapper>) {
    this.router.use(cors(options));
    return this;
  }

  reply(res: BunResponseWrapper, body: unknown, statusCode?: number) {
    if (body instanceof Response) return res.webResponse(body, statusCode);
    if (statusCode !== undefined) res.status(statusCode);
    if (body instanceof StreamableFile) return res.file(body);
    // A handler's @Header('content-type') does not describe the error that replaced its reply.
    if (body !== null && typeof body === 'object' && 'statusCode' in body && Number(body.statusCode) >= 400
      && !/^application\/json/i.test(res.getHeader('content-type') ?? 'application/json')) res.removeHeader('content-type');
    return res.send(body);
  }

  normalizePath(path: string) { return normalizePath(path); }
  isRouteOrderSensitive() { return true; }

  getRouteMatchingOptions() {
    return {
      caseSensitive: true,
      ignoreTrailingSlash: !this.router.strictTrailingSlash,
      // "/files/" can reach "files/{*path}", so excluding "files" must not cover it.
      removesTrailingSlash: false,
      maxParamLength: this.router.maxParamLength,
    };
  }

  setErrorHandler(handler: Function) {
    this.router.onError = (error, req, res, next) => handler(error, req, res, next);
  }

  // Nest platform-node mounts its not-found handler on the prefix and excluded paths.
  setNotFoundHandler(handler: Function, prefix?: string, excludedRoutes?: RouteInfo[]) {
    // Nest 11 passes no exclusions and mounts its not-found handler globally.
    if (this.config.globalNotFound || excludedRoutes === undefined) {
      this.router.notFound = (req, res, next) => handler(req, res, next);
      return;
    }
    const mount = mountPath(prefix);
    const exclusions = excludedRoutes.map(route => this.router.matcher(normalizePath(mountPath(route.path, this.router.strictTrailingSlash)), true));
    this.router.notFound = (req, res, next) => {
      const path = requestPath(req.originalUrl, this.router.strictTrailingSlash);
      if (isMounted(path, mount) || exclusions.some(matches => {
        const result = matches(path, req.originalUrl);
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
      const exact = method !== undefined || markedExact;
      let pattern = markedExact ? path.slice(0, -1) : path;
      // Nest passes the root route of a controller as "/items/" but serves it as "/items".
      if (exact && this.router.strictTrailingSlash && /[^/]\/$/.test(pattern)) pattern = pattern.slice(0, -1) + '{/}';
      this.router.add('middleware', method === 'ALL' ? undefined : method, pattern, exact, handler as Handler);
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
    this.router.useParser(this.parser);
  }

  applyVersionFilter(handler: Function, version: VersionValue, options: VersioningOptions) {
    return versionFilter(handler, version, options) as ReturnType<AbstractHttpAdapter<BunHttpServer, BunRequestWrapper, BunResponseWrapper>['applyVersionFilter']>;
  }
}
