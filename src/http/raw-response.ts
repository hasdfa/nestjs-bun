import { Writable } from 'node:stream';
import type { BunResponseWrapper } from './response.js';

type NodeHeaders = Record<string, string | number | readonly string[] | undefined>;
type WriteCallback = (error?: Error | null) => void;

export class BunRawResponse extends Writable {
  #controller?: ReadableStreamDefaultController<Uint8Array>;
  #writing?: WriteCallback;

  constructor(private readonly response: BunResponseWrapper) {
    super();
    this.on('error', () => {});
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
    if (this.headersSent) return;
    if (!this.response.canSendBody) {
      this.response.commit();
      return;
    }
    const stream = new ReadableStream<Uint8Array>({
      start: controller => { this.#controller = controller; },
      pull: () => { this.completeWrite(); },
      cancel: () => {
        this.#controller = undefined;
        this.destroy(new Error('Response body cancelled'));
      },
    });
    this.response.commit(stream);
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: WriteCallback) {
    this.flushHeaders();
    const controller = this.#controller;
    if (!controller) return callback();
    controller.enqueue(chunk);
    if ((controller.desiredSize ?? 0) > 0) callback();
    else this.#writing = callback;
  }

  override _final(callback: WriteCallback) {
    if (!this.headersSent) this.response.commit();
    this.#controller?.close();
    this.#controller = undefined;
    callback();
  }

  override _destroy(error: Error | null, callback: WriteCallback) {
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
