import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import { parse } from 'node:querystring';
import { requestPath } from './router.js';
import { hasNativeFraming, type BunRequestWrapper } from './request.js';

export type ParserType = 'json' | 'urlencoded' | 'text';
export type ParserOptions = { limit?: number };
type Settings = { rawBody: boolean; limit: number };
const defaultParserLimit = 1024 * 1024;
const decoder = new TextDecoder();

async function readBody(body: ReadableStream<Uint8Array>, limit: number) {
  const reader = body.getReader();
  let first: Uint8Array | undefined;
  let chunks: Uint8Array[] | undefined;
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return chunks ? Buffer.concat(chunks, length) : first ?? new Uint8Array();
      length += value.byteLength;
      if (length > limit) {
        void reader.cancel().catch(() => undefined);
        throw new PayloadTooLargeException();
      }
      if (first) (chunks ??= [first]).push(value);
      else first = value;
    }
  } finally {
    reader.releaseLock();
  }
}

function parserType(contentType: string): ParserType | undefined {
  if (contentType === 'application/json') return 'json';
  const end = contentType.indexOf(';');
  const mediaType = (end === -1 ? contentType : contentType.slice(0, end)).trim().toLowerCase();
  if (mediaType === 'application/json' || mediaType.endsWith('+json')) return 'json';
  if (mediaType === 'application/x-www-form-urlencoded') return 'urlencoded';
  if (mediaType.startsWith('text/')) return 'text';
}

export class BodyParser {
  private readonly settings = new Map<ParserType, Settings>();
  private enabled = false;
  private rawBody = false;

  constructor(private readonly shouldParse?: (method: string, path: string) => boolean) {}

  enable(rawBody: boolean) {
    this.enabled = true;
    this.rawBody = rawBody;
  }

  configure(type: ParserType, rawBody: boolean, options?: ParserOptions) {
    const limit = options?.limit ?? defaultParserLimit;
    if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Body parser limit must be a nonnegative byte count');
    this.settings.set(type, { rawBody, limit });
  }

  error(cause: unknown) {
    if (cause instanceof PayloadTooLargeException) return cause;
    return new BadRequestException(cause instanceof SyntaxError ? 'Invalid request body' : 'Could not read request body');
  }

  parse(req: BunRequestWrapper): Promise<unknown> | undefined {
    // Bun.serve discards GET and HEAD bodies, and reading request headers is costly.
    if ((req.method === 'GET' || req.method === 'HEAD') && req[hasNativeFraming]) return;
    const native = req.native;
    const headers = native.headers;
    const contentType = headers.get('content-type');
    if (!contentType || native.bodyUsed) return;
    const type = parserType(contentType);
    if (!type) return;
    const settings = this.settings.get(type);
    if (!settings && !this.enabled) return;
    if (this.shouldParse && !this.shouldParse(req.method, requestPath(req.originalUrl, true))) return;
    const limit = settings?.limit ?? defaultParserLimit;
    const contentLength = headers.get('content-length');
    const length = Number(contentLength);
    if (length > limit) throw new PayloadTooLargeException();
    // The listener has already bounded fixed-length bodies by HTTP framing.
    const fixed = req[hasNativeFraming] && contentLength !== null && length > 0 && /^\d+$/.test(contentLength)
      && !headers.has('transfer-encoding');
    const raw = settings?.rawBody ?? this.rawBody;
    if (fixed && type === 'json' && !raw) return native.json();
    const body = fixed ? null : native.body;
    if (!fixed && !body) return;
    const bytes = body ? readBody(body, limit) : native.bytes();
    return bytes.then(bytes => {
      const text = decoder.decode(bytes);
      const parsed = type === 'json' ? JSON.parse(text) : type === 'urlencoded' ? parse(text) : text;
      if (raw) {
        req.rawBody = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      }
      return parsed;
    }, cause => {
      // A stream can itself reject with SyntaxError before JSON decoding begins.
      if (cause instanceof SyntaxError) throw new BadRequestException('Could not read request body');
      throw cause;
    });
  }
}
