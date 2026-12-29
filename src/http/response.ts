import { EventEmitter } from 'node:events';
import { addAbortSignal, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream, ReadableStreamDefaultReader } from 'node:stream/web';
import type { StreamableFile } from '@nestjs/common';
import { BunRawResponse, HookedRawResponse, deliver, delivered, prepareStreamError } from './raw-response.js';
import type { NodeHeaders, WriteCallback } from './raw-response.js';

type SingleHeader = { name: string; value: string };
type HeaderValue = string | number | readonly string[];
type Listener = Parameters<EventEmitter['on']>[1];
type NodeState = { headWritten?: boolean; observed?: boolean; closed?: boolean; raw?: HookedRawResponse };
const jsonContentType = 'application/json;charset=utf-8';

/** Encodes what a URL cannot contain and keeps existing escapes, as Express does. */
function encodeLocation(url: string) {
  return String(url).toWellFormed().replace(/(?:[^\x21\x23-\x3B\x3D\x3F-\x5F\x61-\x7A\x7C\x7E]|%(?![0-9A-Fa-f]{2}))+/g, encodeURI);
}

// Bun.serve answers file ranges itself, but only for a file it receives as the whole body.
function selectRange(res: BunResponseWrapper, file: Blob, headers: Headers) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(headers.get('range') ?? '');
  if (!match || match[0] === 'bytes=-' || headers.has('if-range')) return file;
  const { size } = file;
  const [, first, last] = match;
  if (first && last && Number(last) < Number(first)) return file;
  const start = first ? Number(first) : Math.max(0, size - Number(last));
  if (start >= size) {
    res.status(416).setHeader('content-range', `bytes */${size}`);
    return new Blob();
  }
  const end = first && last ? Math.min(Number(last), size - 1) : size - 1;
  res.status(206).setHeader('content-range', `bytes ${start}-${end}/${size}`);
  return file.slice(start, end + 1, file.type);
}

/** Emits Node's `drain`, `finish` and `close` once something listens for them. */
// oxlint-disable-next-line typescript/no-unsafe-declaration-merging -- the prototype is linked below
export interface BunResponseWrapper extends EventEmitter {}
// oxlint-disable-next-line typescript/no-unsafe-declaration-merging
export class BunResponseWrapper {
  statusCode = 200;
  #headers?: Headers;
  #single?: SingleHeader;
  #response?: Response;
  #pending?: Promise<Response>;
  #resolve?: (response: Response) => void;
  #raw?: BunRawResponse;
  #implicitJsonType = false;
  // Allocated only for middleware that uses the Node response API.
  #node?: NodeState;

  constructor(
    private readonly method: string,
    private readonly source?: Request | AbortSignal,
    private readonly defaultJsonType?: string,
  ) {}

  private get signal() {
    return this.source instanceof Request ? this.source.signal : this.source;
  }

  get raw(): BunRawResponse {
    if (!this.hooked) return this.sink;
    const node = this.#node ??= {};
    if (node.raw) return node.raw;
    const raw = node.raw = this.abortable(new HookedRawResponse(this));
    // It missed the close event. pipeline() closes its source only if it attaches before the destroy.
    if (node.closed) process.nextTick(() => raw.destroy());
    return raw;
  }

  private get sink() {
    if (!this.#raw) {
      this.#raw = this.abortable(new BunRawResponse(this));
      if (this.#node?.observed) this.forward(this.#raw);
    }
    return this.#raw;
  }

  private abortable<T extends BunRawResponse>(raw: T) {
    const signal = this.signal;
    return signal ? addAbortSignal(signal, raw) : raw;
  }

  // Middleware such as compression and express-session replaces these methods to intercept the body.
  private get hooked() {
    return this.writeHead !== prototype.writeHead || this.end !== prototype.end || this.write !== prototype.write;
  }

  on(event: string | symbol, listener: Listener) {
    EventEmitter.prototype.on.call(this, event, listener);
    return this.observe();
  }

  prependListener(event: string | symbol, listener: Listener) {
    EventEmitter.prototype.prependListener.call(this, event, listener);
    return this.observe();
  }

  prependOnceListener(event: string | symbol, listener: Listener) {
    EventEmitter.prototype.prependOnceListener.call(this, event, listener);
    return this.observe();
  }

  private observe() {
    const node = this.#node ??= {};
    if (node.observed) return this;
    node.observed = true;
    this.signal?.addEventListener('abort', () => this.closed(), { once: true });
    if (this.#raw) this.forward(this.#raw);
    if (this.writableEnded) this.completed();
    return this;
  }

  addListener(event: string | symbol, listener: Listener) {
    return this.on(event, listener);
  }

  private forward(raw: BunRawResponse) {
    raw.on('drain', () => this.emit('drain'));
    raw.once('finish', () => { if (raw.streaming) this.emit('finish'); });
    raw.once('close', () => { if (raw.streaming) this.closed(); });
  }

  // Bun does not report when a complete body has been sent, so finish means it was handed over.
  private completed() {
    process.nextTick(() => {
      if (!this.#node?.closed) this.emit('finish');
      this.closed();
    });
  }

  private closed() {
    if (this.#node!.closed) return;
    this.#node!.closed = true;
    this.emit('close');
  }

  get destroyed() {
    return this.signal?.aborted ?? false;
  }

  get headersSent() {
    return this.#response !== undefined || this.#node?.headWritten === true;
  }

  get [delivered]() {
    return this.#response !== undefined;
  }

  // express-session reads Node's private header state.
  get _header() {
    return this.headersSent;
  }

  _implicitHeader() {
    this.writeHead(this.statusCode);
  }

  get writableEnded() {
    const raw = this.#raw;
    if (!raw?.streaming) return this.#response !== undefined;
    // Nest ends an SSE response when the client leaves, which must not count as completion.
    return raw.writableEnded && (raw.writableFinished || !this.destroyed);
  }

  result(): Response | Promise<Response> {
    return this.#response ?? (this.#pending ??= new Promise(resolve => {
      this.#resolve = resolve;
    }));
  }

  status(code: number) {
    // As in Node, writeHead() fixes the status. Nest sets its own before every handler reply.
    if (!this.#node?.headWritten) this.statusCode = code;
    return this;
  }

  // Response.json sets the content type itself; materialise it only when a handler reads headers.
  private get headers() {
    if (this.#single) {
      (this.#headers ??= new Headers()).set(this.#single.name, this.#single.value);
      this.#single = undefined;
    }
    if (this.#implicitJsonType) {
      (this.#headers ??= new Headers()).set('content-type', jsonContentType);
      this.#implicitJsonType = false;
    }
    return this.#headers;
  }

  setHeader(name: string, value: HeaderValue) {
    // Defer one simple header to the native response. Other values use Headers validation immediately.
    if (!this.#headers && !this.#single && !this.#implicitJsonType && typeof name === 'string' && typeof value === 'string' &&
      /^[a-zA-Z0-9-]+$/.test(name) && /^[ -~]+$/.test(value)) {
      this.#single = { name, value };
      return this;
    }
    const headers = this.headers ?? (this.#headers = new Headers());
    if (typeof value === 'string' || typeof value === 'number') headers.set(name, String(value));
    else {
      headers.delete(name);
      for (const item of value) headers.append(name, item);
    }
    return this;
  }

  appendHeader(name: string, value: string) {
    (this.headers ?? (this.#headers = new Headers())).append(name, value);
    return this;
  }

  /** After middleware has replaced `writeHead` or `end`, repeated Set-Cookie fields are an array as in Node. */
  getHeader(name: string): string | undefined {
    const value = this.headers?.get(name) ?? undefined;
    if (value !== undefined && name.toLowerCase() === 'set-cookie' && this.hooked) {
      const cookies = this.#headers!.getSetCookie();
      if (cookies.length > 1) return cookies as unknown as string;
    }
    return value;
  }

  type(type: string) {
    const value = type.includes('/') ? type : Bun.file('file.' + type).type;
    return this.setHeader('content-type', /^text\/[^;]+$/.test(value) ? value + ';charset=utf-8' : value);
  }

  removeHeader(name: string) {
    this.headers?.delete(name);
    return this;
  }

  getHeaders() {
    const headers = this.headers;
    const entries: Record<string, string | string[]> = Object.fromEntries(headers ?? []);
    const cookies = headers?.getSetCookie();
    if (cookies?.length) entries['set-cookie'] = cookies;
    return entries;
  }

  get canSendBody() {
    return this.method !== 'HEAD' && this.statusCode !== 204 && this.statusCode !== 205 && this.statusCode !== 304;
  }

  writeHead(statusCode: number, message?: string | NodeHeaders, headers?: NodeHeaders) {
    this.statusCode = statusCode;
    for (const [name, value] of Object.entries((typeof message === 'string' ? headers : message) ?? {})) {
      if (value !== undefined) this.setHeader(name, value);
    }
    (this.#node ??= {}).headWritten = true;
    return this;
  }

  flushHeaders() {
    if (!this.headersSent) this.writeHead(this.statusCode);
    this.sink.flushHeaders();
  }

  write(chunk: string | Uint8Array, encoding?: BufferEncoding | WriteCallback, callback?: WriteCallback): boolean {
    if (!this.headersSent) this.writeHead(this.statusCode);
    return this.sink.write(chunk, encoding as BufferEncoding, callback);
  }

  destroy(error?: Error) {
    if (!this.#response || this.#raw?.streaming) this.sink.destroy(error);
    return this;
  }

  commit(body?: BodyInit | null) {
    // Nothing reads a stream that cannot be sent, so its source would stay open.
    if (body instanceof ReadableStream && (this.#response || !this.canSendBody)) void body.cancel().catch(() => undefined);
    if (this.#response) return this;
    if (this.hooked) this.replay(body);
    else if (this.#node?.observed && body instanceof ReadableStream && this.canSendBody) this.stream(body);
    else this[deliver](body);
    return this;
  }

  // Passes a native body through the replaced write() and end().
  private replay(body?: BodyInit | null) {
    if (body == null || !this.canSendBody) return void this.end();
    if (typeof body === 'string') {
      if (this.getHeader('content-type') === undefined) this.setHeader('content-type', 'text/plain;charset=utf-8');
      return void this.end(body);
    }
    if (body instanceof Uint8Array) return void this.end(body as Uint8Array<ArrayBuffer>);
    if (body instanceof ReadableStream) return this.stream(body);
    if (body instanceof Blob) {
      if (this.statusCode === 200 && this.source instanceof Request) body = selectRange(this, body, this.source.headers);
      this.setHeader('content-length', body.size);
    }
    const { headers, body: stream } = new Response(body);
    const type = headers.get('content-type');
    if (type && this.getHeader('content-type') === undefined) this.setHeader('content-type', type);
    if (stream) this.stream(stream);
    else this.end();
  }

  private stream(body: ReadableStream) {
    this.flushHeaders();
    // A failure or disconnect destroys both sides, and the response reports it as close.
    void pipeline(Readable.fromWeb(body as unknown as NodeReadableStream), this.raw).catch(() => undefined);
  }

  [deliver](body?: BodyInit | null) {
    const payload = this.canSendBody ? body : null;
    if (this.statusCode === 200 && !this.#headers && !this.#implicitJsonType &&
      (typeof payload === 'string' || payload == null || Buffer.isBuffer(payload))) {
      return this.finish(new Response(payload), this.#single);
    }
    return this.finish(new Response(payload, { status: this.statusCode, headers: this.headers }));
  }

  private finish(response: Response, single?: SingleHeader) {
    if (single) {
      // A custom toJSON can read or mutate headers during native serialization.
      if (this.#headers) {
        for (const [name, value] of this.#headers) {
          if (name !== 'set-cookie') response.headers.set(name, value);
        }
        for (const cookie of this.#headers.getSetCookie()) response.headers.append('set-cookie', cookie);
      } else response.headers.set(single.name, single.value);
    }
    this.#response = response;
    this.#resolve?.(response);
    if (this.#node?.observed && !this.#raw?.streaming) this.completed();
    return this;
  }

  end(body?: string | Uint8Array<ArrayBuffer> | WriteCallback | null, encoding?: BufferEncoding | WriteCallback, callback?: WriteCallback): this {
    if (typeof body === 'function') return this.end(undefined, undefined, body);
    if (typeof encoding === 'function') return this.end(body, undefined, encoding);
    if (callback) {
      if (this.#node?.closed) process.nextTick(callback);
      else this.once('finish', callback);
    }
    if (this.#response) {
      if (this.#raw?.streaming) this.#raw.end(body ?? undefined, encoding);
      return this;
    }
    if (!this.headersSent && this.hooked) this.writeHead(this.statusCode);
    return this[deliver](typeof body === 'string' && encoding ? Buffer.from(body, encoding) : body);
  }

  send(body?: unknown) {
    if (body == null) return this.end();
    if (typeof body === 'string') return this.commit(body);
    if (Buffer.isBuffer(body)) {
      if (!this.getHeader('content-type')) this.setHeader('content-type', 'application/octet-stream');
      return this.commit(body as Buffer<ArrayBuffer>);
    }
    return this.json(body);
  }

  json(body: unknown) {
    const type = this.#single && this.#single.name.toLowerCase() !== 'content-type'
      ? undefined : this.getHeader('content-type');
    if (type === undefined && this.defaultJsonType === undefined && !this.headersSent && this.canSendBody && !this.hooked &&
      body !== undefined && typeof body !== 'symbol' && typeof body !== 'function') {
      this.#implicitJsonType = true;
      const status = this.statusCode;
      const single = this.#single;
      if (!this.#headers) {
        if (status === 200) return this.finish(Response.json(body), single);
        // Bun's numeric overload skips ResponseInit parsing, including status validation.
        if (typeof Bun !== 'undefined' && Number.isInteger(status) && status >= 200 && status <= 599) {
          const native = Response as typeof Response & { json(body: unknown, status: number): Response };
          return this.finish(native.json(body, status), single);
        }
      }
      return this.finish(Response.json(body, { status, headers: this.#headers }), single);
    }
    if (!type) this.setHeader('content-type', this.defaultJsonType ?? jsonContentType);
    return this.commit(JSON.stringify(body));
  }

  webResponse(response: Response, statusCode = response.status) {
    if (this.headersSent) {
      void response.body?.cancel().catch(() => undefined);
      return this;
    }
    if (response.bodyUsed || response.body?.locked) throw new TypeError('Response body is already used or locked');
    this.status(statusCode);
    for (const [name, value] of response.headers) {
      if (name !== 'set-cookie') this.setHeader(name, value);
    }
    for (const cookie of response.headers.getSetCookie()) this.appendHeader('set-cookie', cookie);
    if (statusCode === 204 || statusCode === 205) this.removeHeader('content-length').removeHeader('transfer-encoding');
    if (!response.body) return this.end();
    if (!this.canSendBody || this.signal?.aborted) {
      void response.body.cancel().catch(() => undefined);
      return this.end();
    }
    const signal = this.signal;
    return this.commit(signal ? response.body.pipeThrough(new TransformStream(), { signal }) : response.body);
  }

  async file(file: StreamableFile) {
    const stream = file.getStream();
    if (this.#response) {
      stream.destroy();
      return this;
    }
    const { type, disposition, length } = file.getHeaders();
    if (!this.getHeader('content-type')) this.setHeader('content-type', type);
    if (disposition !== undefined && !this.getHeader('content-disposition')) this.setHeader('content-disposition', disposition);
    if (length !== undefined && !this.getHeader('content-length')) this.setHeader('content-length', length);
    const signal = this.signal;
    // A HEAD request still reads the first chunk, because the file may turn out to be missing.
    if ((!this.canSendBody && this.method !== 'HEAD') || signal?.aborted) {
      stream.destroy();
      return this.end();
    }

    const beforeHeaders = (error: Error) => {
      prepareStreamError(this);
      file.errorHandler(error, this);
      if (!this.headersSent) this.status(500).end();
    };
    // The stream source below has its own `this`.
    const fail = (error: Error) => file.errorHandler(error, this);
    if (stream.errored) return beforeHeaders(stream.errored);
    const reader: ReadableStreamDefaultReader<Uint8Array> = Readable.toWeb(stream).getReader();
    const abort = () => {
      stream.destroy();
      void reader.cancel().catch(() => undefined);
    };
    const cleanup = () => signal?.removeEventListener('abort', abort);
    signal?.addEventListener('abort', abort, { once: true });

    let first: Awaited<ReturnType<typeof reader.read>>;
    try {
      first = await reader.read();
      const chunk: unknown = first.value;
      if (!first.done && typeof chunk !== 'string' && !ArrayBuffer.isView(chunk) && !(chunk instanceof ArrayBuffer)) {
        throw new TypeError('A file stream must yield strings or bytes');
      }
    } catch (error) {
      if (!stream.destroyed) stream.destroy();
      cleanup();
      return beforeHeaders(error instanceof Error ? error : new Error(String(error)));
    }
    if (first.done || !this.canSendBody) {
      cleanup();
      if (!first.done) abort();
      return this.end();
    }

    return this.commit(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(first.value); },
      async pull(controller) {
        try {
          const result = await reader.read();
          if (result.done) {
            cleanup();
            controller.close();
          } else controller.enqueue(result.value);
        } catch (error) {
          cleanup();
          controller.error(error);
          const cause = error instanceof Error ? error : new Error(String(error));
          file.errorLogger(cause);
          fail(cause);
        }
      },
      cancel() {
        cleanup();
        abort();
      },
    }));
  }

  redirect(url: string): this;
  redirect(code: number, url: string): this;
  redirect(code: number | string, url?: string) {
    if (typeof code === 'string') return this.redirect(302, code);
    return this.status(code).setHeader('location', encodeLocation(url!)).end();
  }
}

// Inheriting without the EventEmitter constructor keeps listener storage lazy.
Object.setPrototypeOf(BunResponseWrapper.prototype, EventEmitter.prototype);
const prototype = BunResponseWrapper.prototype;
