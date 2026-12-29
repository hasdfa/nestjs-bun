import type { CorsOptions, CorsOptionsDelegate } from '@nestjs/common/interfaces/external/cors-options.interface.js';
import type { BunRequestWrapper } from './request.js';
import type { BunResponseWrapper } from './response.js';
import type { Handler } from './router.js';

type Origin = Exclude<CorsOptions['origin'], Function | undefined>;

function header(list: string | string[] | undefined) {
  return Array.isArray(list) ? list.join(',') : list;
}

function vary(res: BunResponseWrapper, name: string) {
  const current = res.getHeader('vary')?.toLowerCase().split(/\s*,\s*/);
  if (!current?.includes('*') && !current?.includes(name.toLowerCase())) res.appendHeader('vary', name);
}

function matches(allowed: Origin, origin: string) {
  const origins = Array.isArray(allowed) ? allowed : [allowed];
  return origins.some(value => {
    if (value instanceof RegExp) {
      value.lastIndex = 0;
      return value.test(origin);
    }
    return value === true || value === origin;
  });
}

export function cors(config: CorsOptions | CorsOptionsDelegate<BunRequestWrapper> = {}): Handler {
  if (typeof config === 'function') {
    return (req, res, next) => config(req, (error, options) => {
      if (error) return next(error);
      try {
        const result = cors(options)(req, res, next);
        if (result instanceof Promise) void result.catch(next);
      } catch (cause) {
        next(cause);
      }
    });
  }
  const methods = header(config.methods) ?? 'GET,HEAD,PUT,PATCH,POST,DELETE';
  const allowedHeaders = header(config.allowedHeaders);
  const exposedHeaders = header(config.exposedHeaders);
  const maxAge = config.maxAge?.toString();
  // An explicit undefined is often a missing setting, so it must not allow every origin.
  const originPolicy = 'origin' in config ? config.origin : '*';
  return (req, res, next) => {
    const origin = req.headers.origin;
    const write = (allowed: Origin | undefined) => {
      if (!allowed) return next();
      if (allowed !== '*') vary(res, 'Origin');
      if (allowed === '*') res.setHeader('access-control-allow-origin', '*');
      else if (typeof allowed === 'string') res.setHeader('access-control-allow-origin', allowed);
      else if (origin && matches(allowed, origin)) res.setHeader('access-control-allow-origin', origin);
      if (config.credentials === true) res.setHeader('access-control-allow-credentials', 'true');
      if (exposedHeaders) res.setHeader('access-control-expose-headers', exposedHeaders);
      if (req.method !== 'OPTIONS') return next();

      res.setHeader('access-control-allow-methods', methods);
      if (allowedHeaders === undefined) vary(res, 'Access-Control-Request-Headers');
      const requestedHeaders = allowedHeaders ?? req.headers['access-control-request-headers'];
      if (requestedHeaders) res.setHeader('access-control-allow-headers', requestedHeaders);
      if (maxAge !== undefined) res.setHeader('access-control-max-age', maxAge);
      if (config.preflightContinue) return next();
      res.status(config.optionsSuccessStatus ?? 204).end();
    };
    if (typeof originPolicy === 'function') {
      return originPolicy(origin, (error, allowed) => {
        if (error) return next(error);
        try {
          write(allowed);
        } catch (cause) {
          next(cause);
        }
      });
    }
    return write(originPolicy);
  };
}
