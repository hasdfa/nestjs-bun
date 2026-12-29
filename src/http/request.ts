import { EventEmitter } from 'node:events';
import { parse } from 'node:querystring';

type CloseListener = (...args: unknown[]) => void;

function closeOnly(event: 'close') {
  if (event !== 'close') throw new TypeError('BunRequestWrapper only supports close listeners');
}

class RequestSocket extends EventEmitter {
  #late?: { listener: CloseListener }[];
  constructor(
    private readonly request: Request,
    private readonly server?: Bun.Server<unknown>,
  ) {
    super();
    request.signal.addEventListener('abort', () => this.emit('close'), { once: true });
  }

  get remoteAddress() {
    return this.server?.requestIP(this.request)?.address;
  }

  get remotePort() {
    return this.server?.requestIP(this.request)?.port;
  }

  get encrypted() {
    // The URL has no scheme when the Host header is missing or invalid.
    return this.server?.protocol === 'https' || this.request.url.startsWith('https:');
  }

  get destroyed() {
    return this.request.signal.aborted;
  }

  setKeepAlive() { return this; }
  setNoDelay() { return this; }

  override on(event: string | symbol, listener: CloseListener) {
    if (event !== 'close' || !this.destroyed) return super.on(event, listener);
    // Early Nest 11 attaches the SSE listener after guards have run.
    const registrations = this.#late ??= [];
    const registration = { listener };
    registrations.push(registration);
    queueMicrotask(() => {
      const index = registrations.indexOf(registration);
      if (index === -1) return;
      registrations.splice(index, 1);
      listener.call(this);
    });
    return this;
  }

  override removeListener(event: string | symbol, listener: CloseListener) {
    if (event === 'close' && this.#late?.length) {
      const index = this.#late.findLastIndex(registration =>
        registration.listener === listener || (registration.listener as { listener?: CloseListener }).listener === listener);
      if (index !== -1) {
        this.#late.splice(index, 1);
        return this;
      }
    }
    return super.removeListener(event, listener);
  }

  override off(event: string | symbol, listener: CloseListener) {
    return this.removeListener(event, listener);
  }

  setTimeout(milliseconds: number) {
    this.server?.timeout(this.request, Math.ceil(milliseconds / 1000));
    return this;
  }
}

export function originalUrl(url: string) {
  // Bun leaves the URL relative when the Host header is missing or invalid.
  let start = 0;
  if (!url.startsWith('/')) {
    const colon = url.indexOf(':');
    // CONNECT targets such as "host:80" have no scheme. No part of them may be dropped.
    if (url.startsWith('//', colon + 1)) start = colon + 3;
    else url = '/' + url;
  }
  const fragment = url.indexOf('#', start);
  if (fragment !== -1) url = url.slice(0, fragment);
  const path = url.indexOf('/', start);
  const query = url.indexOf('?', start);
  if (query !== -1 && (path === -1 || query < path)) return '/' + url.slice(query);
  return path === -1 ? '/' : url.slice(path);
}

// Middleware written for earlier versions may assign these properties itself.
function shadow(target: object, name: string, value: unknown) {
  Object.defineProperty(target, name, { value, writable: true, configurable: true, enumerable: true });
}

export const hasNativeFraming = Symbol('request arrived through Bun.serve');

export class BunRequestWrapper {
  readonly method: string;
  readonly url: string;
  readonly originalUrl: string;
  body?: unknown;
  file?: unknown;
  files?: unknown;
  rawBody?: Buffer;
  /** The matched route, set before its guards and handler run. */
  route?: { readonly path: string };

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
    if (this.#headers) return this.#headers;
    const headers = this.native.headers;
    // Bun's bulk conversion returns an array for Set-Cookie, unlike the iterator.
    return this.#headers = typeof headers.toJSON === 'function' && !headers.has('set-cookie')
      ? headers.toJSON()
      : Object.fromEntries(headers);
  }

  get query() {
    if (this.#query) return this.#query;
    const index = this.originalUrl.indexOf('?');
    return this.#query = parse(index === -1 ? '' : this.originalUrl.slice(index + 1));
  }

  get path() {
    const index = this.url.indexOf('?');
    return index === -1 ? this.url : this.url.slice(0, index);
  }

  set path(value: string) { shadow(this, 'path', value); }

  get hostname() {
    if (this.#hostname !== undefined) return this.#hostname;
    const authority = this.headers.host;
    if (!authority) return this.#hostname = URL.parse(this.native.url)?.hostname ?? '';
    const colon = authority.indexOf(':', authority.startsWith('[') ? authority.indexOf(']') : 0);
    return this.#hostname = colon === -1 ? authority : authority.slice(0, colon);
  }

  get ip() {
    return this.server?.requestIP(this.native)?.address;
  }

  on(event: 'close', listener: CloseListener) {
    closeOnly(event);
    this.socket.on(event, listener);
    return this;
  }

  once(event: 'close', listener: CloseListener) {
    closeOnly(event);
    this.socket.once(event, listener);
    return this;
  }

  removeListener(event: 'close', listener: CloseListener) {
    closeOnly(event);
    this.socket.removeListener(event, listener);
    return this;
  }

  off(event: 'close', listener: CloseListener) {
    return this.removeListener(event, listener);
  }

  get socket() {
    return this.#socket ??= new RequestSocket(this.native, this.server);
  }

  get connection() { return this.socket; }

  set connection(value: RequestSocket) { shadow(this, 'connection', value); }
}
