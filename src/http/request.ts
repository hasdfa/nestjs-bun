import { EventEmitter } from 'node:events';
import { parse } from 'node:querystring';

class RequestSocket extends EventEmitter {
  constructor(
    private readonly request: Request,
    private readonly server?: Bun.Server<unknown>,
  ) {
    super();
    request.signal.addEventListener('abort', () => this.emit('close'), { once: true });
  }

  get destroyed() {
    return this.request.signal.aborted;
  }

  setTimeout(milliseconds: number) {
    this.server?.timeout(this.request, Math.ceil(milliseconds / 1000));
    return this;
  }
}

export function originalUrl(url: string) {
  const start = url.indexOf('://') + 3;
  const path = url.indexOf('/', start);
  const query = url.indexOf('?', start);
  if (query !== -1 && (path === -1 || query < path)) return '/' + url.slice(query);
  return path === -1 ? '/' : url.slice(path);
}

export const hasNativeFraming = Symbol('request arrived through Bun.serve');

export class BunRequestWrapper {
  readonly method: string;
  readonly url: string;
  readonly originalUrl: string;
  body?: unknown;
  rawBody?: Buffer;

  #headers?: Record<string, string>;
  #query?: ReturnType<typeof parse>;
  #hostname?: string;
  #socket?: RequestSocket;
  #params?: Record<string, string | string[]>;

  constructor(
    readonly native: Request,
    private readonly server?: Bun.Server<unknown>,
  ) {
    this.method = native.method;
    this.originalUrl = this.url = originalUrl(native.url);
  }

  get params(): Record<string, string | string[]> {
    return this.#params ??= Object.create(null);
  }

  set params(value: Record<string, string | string[]> | undefined) {
    this.#params = value;
  }

  get [hasNativeFraming]() { return this.server !== undefined; }

  get headers() {
    return this.#headers ??= Object.fromEntries(this.native.headers);
  }

  get query() {
    const index = this.originalUrl.indexOf('?');
    return this.#query ??= parse(index === -1 ? '' : this.originalUrl.slice(index + 1));
  }

  get hostname() {
    if (this.#hostname !== undefined) return this.#hostname;
    const authority = this.headers.host;
    if (!authority) return this.#hostname = new URL(this.native.url).hostname;
    const colon = authority.indexOf(':', authority.startsWith('[') ? authority.indexOf(']') : 0);
    return this.#hostname = colon === -1 ? authority : authority.slice(0, colon);
  }

  get ip() {
    return this.server?.requestIP(this.native)?.address;
  }

  get socket() {
    return this.#socket ??= new RequestSocket(this.native, this.server);
  }
}
