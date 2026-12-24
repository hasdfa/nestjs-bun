import { finished, Writable } from 'node:stream';
import type { Readable } from 'node:stream';
import type { BunResponseWrapper } from './response.js';

export type NodeHeaders = Record<string, string | number | readonly string[] | undefined>;
export type WriteCallback = (error?: Error | null) => void;

export const deliver = Symbol('deliver native response');
export const delivered = Symbol('native response delivered');

export function prepareStreamError(response: BunResponseWrapper) {
  for (const name of [
    'content-length', 'content-disposition', 'content-type', 'content-encoding', 'content-range',
    'etag', 'last-modified', 'expires', 'accept-ranges', 'transfer-encoding',
  ]) response.removeHeader(name);
  response.setHeader('cache-control', 'no-store');
}

export class BunRawResponse extends Writable {
  #controller?: ReadableStreamDefaultController<Uint8Array>;
  #writing?: WriteCallback;
  #source?: Readable;
  #ending = false;
  /** Whether this stream, rather than a complete body, answers the request. */
  streaming = false;

  constructor(protected readonly response: BunResponseWrapper) {
    super();
    this.on('error', () => {});
    this.on('pipe', (source: Readable) => { this.#source = source; });
    this.on('unpipe', (source: Readable) => {
      if (this.#source === source) this.#source = undefined;
    });
  }

  get headersSent() { return this.response.headersSent; }
  get statusCode() { return this.response.statusCode; }
  set statusCode(code: number) { this.response.statusCode = code; }
  setHeader(name: string, value: NonNullable<NodeHeaders[string]>) { this.response.setHeader(name, value); }
  getHeaders() { return this.response.getHeaders(); }

  writeHead(statusCode: number, headers?: NodeHeaders) {
    this.statusCode = statusCode;
    for (const [name, value] of Object.entries(headers ?? {})) {
      if (value !== undefined) this.setHeader(name, value);
    }
    this.flushHeaders();
    return this;
  }

  flushHeaders() {
    if (this.response[delivered]) return;
    if (!this.response.canSendBody) {
      this.response[deliver]();
      return;
    }
    this.streaming = true;
    const stream = new ReadableStream<Uint8Array>({
      start: controller => { this.#controller = controller; },
      pull: () => { this.completeWrite(); },
      cancel: () => {
        this.#controller = undefined;
        this.destroy(new Error('Response body cancelled'));
      },
    });
    this.response[deliver](stream);
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: WriteCallback) {
    this.flushHeaders();
    const controller = this.#controller;
    if (!controller) return callback();
    controller.enqueue(chunk);
    if ((controller.desiredSize ?? 0) > 0) callback();
    else this.#writing = callback;
  }

  override end(...args: unknown[]) {
    const source = this.#source;
    if (!this.#ending && (!source?.readableLength || this.writableEnded || this.destroyed)) {
      return super.end(...(args as []));
    }

    // Every caller waiting on a deferred end needs its own completion notification.
    if (typeof args.at(-1) === 'function') {
      const callback = args.pop() as WriteCallback;
      const cleanup = finished(this, { readable: false }, error => {
        cleanup();
        callback(error);
      });
    }
    if (this.#ending || !source) return this;

    this.#ending = true;
    const drained = () => queueMicrotask(() => { if (!source.readableLength) settle(); });
    const settle = () => {
      if (!this.#ending) return;
      this.#ending = false;
      source.off('data', drained).off('close', settle).off('error', settle);
      this.off('unpipe', unpiped).off('close', settle);
      if (!this.writableEnded && !this.destroyed) super.end(...(args as []));
    };
    const unpiped = (detached: Readable) => { if (detached === source) settle(); };
    source.on('data', drained).once('close', settle).once('error', settle);
    this.on('unpipe', unpiped).once('close', settle);
    return this;
  }

  override _final(callback: WriteCallback) {
    if (!this.response[delivered]) this.response[deliver]();
    this.#controller?.close();
    this.#controller = undefined;
    callback();
  }

  override _destroy(error: Error | null, callback: WriteCallback) {
    if (!this.response[delivered]) {
      prepareStreamError(this.response);
      this.response.status(500)[deliver]();
    }
    const failure = error ?? new Error('Response body closed');
    this.#controller?.error(failure);
    this.#controller = undefined;
    this.completeWrite(failure);
    callback(error);
  }

  private completeWrite(error?: Error) {
    const callback = this.#writing;
    this.#writing = undefined;
    callback?.(error);
  }
}

/** Sends raw writes through the response methods that middleware has replaced. */
export class HookedRawResponse extends BunRawResponse {
  #stalled?: WriteCallback;

  constructor(response: BunResponseWrapper) {
    super(response);
    // One lasting listener: compression moves drain to its own stream, where once() cannot remove itself.
    response.on('drain', () => {
      const callback = this.#stalled;
      this.#stalled = undefined;
      callback?.();
    });
    response.once('close', () => this.destroy());
  }

  override writeHead(statusCode: number, headers?: NodeHeaders) {
    this.response.writeHead(statusCode, headers);
    this.flushHeaders();
    return this;
  }

  override flushHeaders() { this.response.flushHeaders(); }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: WriteCallback) {
    if (this.response.write(chunk) === false) this.#stalled = callback;
    else callback();
  }

  override _final(callback: WriteCallback) {
    this.response.end();
    callback();
  }

  override _destroy(error: Error | null, callback: WriteCallback) {
    if (!this.writableFinished) this.response.destroy(error ?? undefined);
    callback(error);
  }
}
