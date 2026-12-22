import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { mountPath, requestPath } from './router.js';
import type { Handler } from './router.js';

export function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export function staticAssets(directory: string, prefix: string): Handler {
  const mount = mountPath(prefix);
  const root = resolve(directory);
  return async (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const path = requestPath(req.originalUrl);
    let name: string;
    try {
      name = decodeURIComponent(path.slice(mount === '/' ? 1 : mount.length + 1));
    } catch {
      return next();
    }
    if (name.includes('\0') || /(?:^|\/)\./.test(name)) return next();
    const target = resolve(root, name);
    if (!inside(root, target)) return next();
    try {
      const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(target)]);
      if (!inside(realRoot, realTarget) || relative(realRoot, realTarget).split(sep).some(part => part.startsWith('.'))) return next();
      const info = await stat(realTarget);
      if (!info.isFile()) return next();
      const etag = `"${info.size.toString(16)}-${info.mtimeMs.toString(16)}"`;
      res.setHeader('etag', etag).setHeader('last-modified', info.mtime.toUTCString());
      const tags = req.native.headers.get('if-none-match')?.split(',') ?? [];
      if (tags.some(tag => tag.trim() === '*' || tag.trim().replace(/^W\//, '') === etag)) {
        return res.status(304).end();
      }
      const file = Bun.file(realTarget);
      res.setHeader('content-type', file.type).setHeader('accept-ranges', 'bytes');
      if (req.method === 'HEAD') return res.setHeader('content-length', file.size).end();
      return res.commit(file);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error &&
        ['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'ELOOP'].includes(String(error.code))) {
        return next();
      }
      next(error);
    }
  };
}
