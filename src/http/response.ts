import { addAbortSignal, Readable } from 'node:stream';
import type { ReadableStreamDefaultReader } from 'node:stream/web';
import type { StreamableFile } from '@nestjs/common';
import { BunRawResponse, prepareStreamError } from './raw-response.js';

type SingleHeader = { name: string; value: string };
type HeaderValue = string | number | readonly string[];
const jsonContentType = 'application/json;charset=utf-8';

export class BunResponseWrapper {
  statusCode = 200;
  #headers?: Headers;
  #single?: SingleHeader;
  #response?: Response;
  #pending?: Promise<Response>;
  #resolve?: (response: Response) => void;
  #raw?: BunRawResponse;
  #implicitJsonType = false;

  constructor(
    private readonly method: string,
    private readonly source?: Request | AbortSignal,
    private readonly defaultJsonType?: string,
  ) {}

  private get signal() {
    return this.source instanceof Request ? this.source.signal : this.source;
  }

  get raw() {
    if (!this.#raw) {
      this.#raw = new BunRawResponse(this);
      const signal = this.signal;
      if (signal) addAbortSignal(signal, this.#raw);
    }
    return this.#raw;
  }

  get destroyed() {
    return this.signal?.aborted ?? false;
  }

  get headersSent() {
    return this.#response !== undefined;
  }

  result(): Response | Promise<Response> {
    return this.#response ?? (this.#pending ??= new Promise(resolve => {
      this.#resolve = resolve;
    }));
  }

  status(code: number) {
    this.statusCode = code;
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

  getHeader(name: string) {
    return this.headers?.get(name) ?? undefined;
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

  commit(body?: BodyInit | null) {
    if (!this.headersSent) {
      const payload = this.canSendBody ? body : null;
      if (this.statusCode === 200 && !this.#headers && !this.#implicitJsonType && typeof payload === 'string') {
        return this.finish(new Response(payload), this.#single);
      }
      return this.finish(new Response(payload, { status: this.statusCode, headers: this.headers }));
    }
    return this;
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
    return this;
  }

  end(body?: string | Uint8Array<ArrayBuffer>) {
    return this.commit(body);
  }

  send(body?: unknown) {
    if (body == null) return this.end();
    if (typeof body === 'string') return this.end(body);
    if (Buffer.isBuffer(body)) {
      if (!this.getHeader('content-type')) this.setHeader('content-type', 'application/octet-stream');
      return this.commit(body as Buffer<ArrayBuffer>);
    }
    return this.json(body);
  }

  json(body: unknown) {
    const type = this.#single && this.#single.name.toLowerCase() !== 'content-type'
      ? undefined : this.getHeader('content-type');
    if (type === undefined && this.defaultJsonType === undefined && !this.headersSent && this.canSendBody &&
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
    if (this.headersSent) return this;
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
    const { type, disposition, length } = file.getHeaders();
    if (!this.getHeader('content-type')) this.setHeader('content-type', type);
    if (disposition !== undefined && !this.getHeader('content-disposition')) this.setHeader('content-disposition', disposition);
    if (length !== undefined && !this.getHeader('content-length')) this.setHeader('content-length', length);
    const signal = this.signal;
    if (!this.canSendBody || signal?.aborted) {
      stream.destroy();
      return this.end();
    }

    const beforeHeaders = (error: Error) => {
      prepareStreamError(this);
      file.errorHandler(error, this);
      if (!this.headersSent) this.status(500).end();
    };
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
    } catch (error) {
      cleanup();
      return beforeHeaders(error instanceof Error ? error : new Error(String(error)));
    }
    if (first.done) {
      cleanup();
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
          file.errorLogger(error instanceof Error ? error : new Error(String(error)));
        }
      },
      cancel() {
        cleanup();
        abort();
      },
    }));
  }

  redirect(code: number, url: string) {
    return this.status(code).setHeader('location', url).end();
  }
}
