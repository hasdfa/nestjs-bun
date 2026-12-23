import type { Stats } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { mountPath, requestPath } from './router.js';
import { prepareStreamError } from './raw-response.js';
import type { Handler } from './router.js';
import type { BunRequestWrapper } from './request.js';
import type { BunResponseWrapper } from './response.js';

export function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export interface StaticOptions {
  prefix?: string;
  setHeaders?: (res: BunResponseWrapper, filename: string, req: BunRequestWrapper) => void | Promise<void>;
}

export function staticAssets(directory: string, { prefix, setHeaders }: StaticOptions, strictTrailingSlash: boolean): Handler {
  const mount = mountPath(prefix);
  const root = resolve(directory);
  return async (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const path = requestPath(req.originalUrl, strictTrailingSlash);
    if (strictTrailingSlash && path.endsWith('/')) return next();
    let name: string;
    try {
      name = decodeURIComponent(path.slice(mount === '/' ? 1 : mount.length + 1));
    } catch {
      return next();
    }
    if (name.includes('\0') || /(?:^|\/)\./.test(name)) return next();
    const target = resolve(root, name);
    if (!inside(root, target)) return next();
    let realTarget: string;
    let info: Stats;
    try {
      const [realRoot, filename] = await Promise.all([realpath(root), realpath(target)]);
      realTarget = filename;
      if (!inside(realRoot, realTarget) || relative(realRoot, realTarget).split(sep).some(part => part.startsWith('.'))) return next();
      info = await stat(realTarget);
      if (!info.isFile()) return next();
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error &&
        ['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'ELOOP'].includes(String(error.code))) {
        return next();
      }
      return next(error);
    }
    const file = Bun.file(realTarget);
    const etag = `"${info.size.toString(16)}-${info.mtimeMs.toString(16)}"`;
    res.setHeader('etag', etag).setHeader('last-modified', info.mtime.toUTCString());
    if (setHeaders) {
      try {
        await setHeaders(res, realTarget, req);
      } catch (error) {
        if (!res.headersSent) prepareStreamError(res);
        return next(error);
      }
    }
    const tags = req.native.headers.get('if-none-match')?.split(',') ?? [];
    const currentTag = setHeaders ? res.getHeader('etag')?.replace(/^W\//, '') : etag;
    if (tags.some(tag => tag.trim() === '*' || tag.trim().replace(/^W\//, '') === currentTag)) {
      return res.status(304).end();
    }
    if (!setHeaders || !res.getHeader('content-type')) res.setHeader('content-type', file.type);
    if (!setHeaders || !res.getHeader('accept-ranges')) res.setHeader('accept-ranges', 'bytes');
    if (req.method === 'HEAD') return res.setHeader('content-length', file.size).end();
    return res.commit(file);
  };
}
