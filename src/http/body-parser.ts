import { BadRequestException, HttpException, Logger, PayloadTooLargeException, UnsupportedMediaTypeException } from '@nestjs/common';
import { parse } from 'node:querystring';
import { isTooDeep, maxShallowJson } from '../internal/json-depth.js';
import { percentBytes } from '../internal/percent-bytes.js';
import { requestPath } from './router.js';
import { hasNativeFraming, type BunRequestWrapper } from './request.js';

const parserTypes = ['json', 'urlencoded', 'text'] as const;
export type ParserType = typeof parserTypes[number];
export type ParserOptions = { limit?: number };
type ParseContinuation = { resume(): void; fail(error: unknown): void };
type Settings = { rawBody: boolean; limit: number };
const defaultParserLimit = 1024 * 1024;
const maxFormFields = 1000;
const utf8 = new TextDecoder();
const compressions = new Map([['gzip', 'gzip'], ['x-gzip', 'gzip'], ['deflate', 'deflate'], ['br', 'brotli']]);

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

function bodyDecoder(contentType: string) {
  const charset = contentType.includes(';') ? /;\s*charset\s*=\s*"?([^\s;"]+)/i.exec(contentType)?.[1] : undefined;
  if (!charset || /^utf-?8$/i.test(charset)) return utf8;
  try {
    return new TextDecoder(charset);
  } catch {
    throw new UnsupportedMediaTypeException(`unsupported charset "${charset}"`);
  }
}

function parseForm(bytes: Uint8Array, decoder: TextDecoder) {
  // Other charsets are decoded after the escapes, which stand for bytes.
  const text = decoder === utf8 ? decoder.decode(bytes) : Buffer.from(bytes).toString('latin1');
  let fields = 1;
  for (let at = text.indexOf('&'); at !== -1; at = text.indexOf('&', at + 1)) {
    // parse() would drop the rest without an error.
    if (++fields > maxFormFields) throw new PayloadTooLargeException('too many parameters');
  }
  if (decoder === utf8) return parse(text);
  return parse(text, '&', '=', {
    decodeURIComponent: value => decoder.decode(percentBytes(value)),
  });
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
    if (!parserTypes.includes(type)) {
      // Nest forwards app.useBodyParser() untyped, and 1.x has always started with such calls.
      Logger.warn(`Body parser type "${type}" is not supported. Read the body from req.native instead.`, 'BunAdapter');
      return;
    }
    this.settings.set(type, { rawBody, limit });
  }

  start(req: BunRequestWrapper, dispatch: ParseContinuation): boolean {
    // Bun.serve discards GET and HEAD bodies, and reading request headers is costly.
    if ((req.method === 'GET' || req.method === 'HEAD') && req[hasNativeFraming]) return false;
    const native = req.native;
    const headers = native.headers;
    const contentType = headers.get('content-type');
    if (!contentType || native.bodyUsed) return false;
    const type = parserType(contentType);
    if (!type) return false;
    const settings = this.settings.get(type);
    if (!settings && !this.enabled) return false;
    if (this.shouldParse && !this.shouldParse(req.method, requestPath(req.originalUrl, true))) return false;
    const limit = settings?.limit ?? defaultParserLimit;
    const decoder = bodyDecoder(contentType);
    const encoding = headers.get('content-encoding')?.toLowerCase();
    const compressed = encoding !== undefined && encoding !== 'identity';
    const format = compressed ? compressions.get(encoding) : undefined;
    if (compressed && !format) throw new UnsupportedMediaTypeException(`unsupported content encoding "${encoding}"`);
    const contentLength = headers.get('content-length');
    const length = Number(contentLength);
    if (length > limit) throw new PayloadTooLargeException();
    // The listener has already bounded fixed-length bodies by HTTP framing.
    const fixed = !compressed && req[hasNativeFraming] && contentLength !== null && length > 0 && /^\d+$/.test(contentLength)
      && !headers.has('transfer-encoding');
    const raw = settings?.rawBody ?? this.rawBody;
    if (fixed && type === 'json' && !raw && decoder === utf8 && length <= maxShallowJson) {
      void native.json().then(body => {
        try {
          req.body = body;
          dispatch.resume();
        } catch (error) {
          dispatch.fail(error);
        }
      }, error => dispatch.fail(new BadRequestException(error instanceof SyntaxError
        ? 'Invalid request body' : 'Could not read request body')));
      return true;
    }
    let body = fixed ? null : native.body;
    if (!fixed && !body) return false;
    // Bun also decodes Brotli. The limit applies to the decoded bytes.
    if (format) body = body!.pipeThrough(new DecompressionStream(format as CompressionFormat));
    const bytes = body ? readBody(body, limit) : native.bytes();
    void bytes.then(bytes => {
      try {
        const keepRaw = () => {
          if (raw) req.rawBody = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        };
        try {
          if (type === 'urlencoded') req.body = parseForm(bytes, decoder);
          else {
            const text = decoder.decode(bytes);
            if (type === 'json' && isTooDeep(text)) throw new BadRequestException('JSON is nested too deeply');
            req.body = type === 'json' ? JSON.parse(text) : text;
          }
        } catch (error) {
          // Exception filters may read it.
          keepRaw();
          return dispatch.fail(error instanceof HttpException ? error : new BadRequestException('Invalid request body'));
        }
        keepRaw();
        dispatch.resume();
      } catch (error) {
        dispatch.fail(error);
      }
    }, cause => dispatch.fail(cause instanceof PayloadTooLargeException
      ? cause : new BadRequestException('Could not read request body')));
    return true;
  }
}
