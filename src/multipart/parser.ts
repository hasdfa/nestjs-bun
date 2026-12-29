import { percentBytes } from '../internal/percent-bytes.js';
import type { MultipartFileInfo } from './storage.js';

export interface MultipartLimits {
  fileSize?: number;
  files?: number;
  fields?: number;
  fieldSize?: number;
  fieldNameSize?: number;
  parts?: number;
  headerPairs?: number;
}

const defaultLimits: Required<MultipartLimits> = {
  fileSize: Infinity, files: Infinity, fields: Infinity, fieldSize: 1024 ** 2,
  fieldNameSize: 100, parts: 1000, headerPairs: 2000,
};

type LimitCode = 'LIMIT_FILE_SIZE' | 'LIMIT_FILE_COUNT' | 'LIMIT_FIELD_COUNT' | 'LIMIT_FIELD_VALUE'
  | 'LIMIT_FIELD_KEY' | 'LIMIT_PART_COUNT' | 'LIMIT_UNEXPECTED_FILE';

export class MultipartError extends Error {
  constructor(message: string, code?: LimitCode, field?: string) {
    super(field !== undefined && code !== 'LIMIT_FILE_SIZE' ? `${message} - ${field}` : message,
      code && { cause: { code, field } });
  }

  declare readonly cause?: { code: LimitCode; field?: string };
}

export class MultipartReadError extends Error {
  constructor(cause: unknown) {
    super('Could not read multipart body', { cause });
  }
}

interface PartSink {
  write(bytes: Uint8Array): void | Promise<void>;
  end(): void | Promise<void>;
  abort(): void | Promise<void>;
}

interface PartHandlers {
  field(name: string, value: string): void;
  file(info: MultipartFileInfo): PartSink | void | Promise<PartSink | void>;
}

type State = 'preamble' | 'afterDelimiter' | 'headers' | 'body' | 'epilogue';

const headerEnd = Buffer.from('\r\n\r\n');
const maxHeaderBytes = 16 * 1024;
const empty = Buffer.alloc(0);

function parameters(header: string) {
  const values = new Map<string, string>();
  const start = header.indexOf(';');
  if (start < 0) return values;
  const entries = header.slice(start)
    .matchAll(/;[ \t]*([^=; \t]+)[ \t]*=[ \t]*(?:"((?:[^"\\]|\\.)*)"|([^;" \t]+))[ \t]*(?=;|$)/g);
  for (const [, name, quoted, bare] of entries) {
    const key = name.toLowerCase();
    if (!values.has(key)) values.set(key, quoted?.replace(/\\(["\\])/g, '$1') ?? bare);
  }
  return values;
}

function decodeFormName(value: string) {
  return value.replace(/%0A|%0D|%22/gi, escape => String.fromCharCode(parseInt(escape.slice(1), 16)));
}

function decodeText(bytes: Buffer, charset: string) {
  try { return new TextDecoder(charset).decode(bytes); }
  catch { /* unknown charset */ }
}

function partHeaders(bytes: Buffer, limit: number) {
  const headers = new Map<string, string>();
  const lines = bytes.toString('utf8').split('\r\n');
  if (lines.length > limit) throw malformed();
  for (const line of lines) {
    const colon = line.indexOf(':');
    const name = line.slice(0, colon).toLowerCase();
    if (colon < 1 || !/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name) || /[\0\r\n]/.test(line)) throw malformed();
    if (!headers.has(name)) headers.set(name, line.slice(colon + 1).trim());
  }
  const disposition = headers.get('content-disposition');
  if (!disposition || !/^form-data[ \t]*(?:;|$)/i.test(disposition)) throw malformed();
  const values = parameters(disposition);
  const name = values.get('name');
  if (name === undefined) throw malformed();
  const extended = values.get('filename*')?.match(/^([\w-]+)'[^']*'(.*)$/);
  // Browsers escape a quote this way.
  let filename = values.get('filename')?.replaceAll('%22', '"');
  if (extended && /^utf-8$/i.test(extended[1])) {
    try { filename = decodeURIComponent(extended[2]); }
    catch { throw malformed(); }
  } else if (extended) filename = decodeText(percentBytes(extended[2]), extended[1]) ?? filename;
  const mimetype = headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  const charset = /;\s*charset\s*=\s*"?([^\s;"]+)/i.exec(headers.get('content-type') ?? '')?.[1];
  // As in busboy, so `image/png,text/html` does not pass a filter that looks for an image type.
  const valid = mimetype && /^[!#$%&'*+.^_`|~0-9a-z-]+\/[!#$%&'*+.^_`|~0-9a-z-]+$/.test(mimetype);
  return { name: decodeFormName(name), filename, mimetype: valid ? mimetype : 'text/plain', charset };
}

function malformed() {
  return new MultipartError('Multipart: Malformed part header');
}

export function parseMultipart(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  contentType: string,
  limits: MultipartLimits = {},
  handlers: PartHandlers,
  { signal, preservePath }: { signal?: AbortSignal; preservePath?: boolean } = {},
) {
  const caps = { ...defaultLimits, ...limits };
  let state: State = 'preamble';
  let buffer: Buffer = Buffer.from('\r\n');
  let held: Buffer | undefined;
  let active: PartSink | void;
  let field: Buffer[] | undefined;
  let name = '';
  let charset: string | undefined;
  let size = 0;
  let files = 0;
  let fields = 0;
  let parts = 0;
  let padding = false;
  let emptyFilename = false;

  function write(bytes: Buffer) {
    if (emptyFilename) return;
    size += bytes.length;
    if (field) {
      if (size > caps.fieldSize) throw new MultipartError('Field value too long', 'LIMIT_FIELD_VALUE', name);
      if (bytes.length) field.push(Buffer.from(bytes));
    } else if (active) {
      if (size > caps.fileSize) throw new MultipartError('File too large', 'LIMIT_FILE_SIZE', name);
      if (bytes.length) return active.write(bytes);
    }
  }

  return {
    bufferedBytes: () => buffer.length,
    async abort() {
      const sink = active;
      active = undefined;
      buffer = empty;
      field = undefined;
      await sink?.abort();
    },
    async parse() {
      const boundary = parameters(contentType).get('boundary');
      if (!boundary || !/^[0-9A-Za-z'()+_,./:=? -]{1,70}$/.test(boundary) || boundary.endsWith(' ')) {
        throw new MultipartError('Multipart: Boundary not found');
      }
      const delimiter = Buffer.from('\r\n--' + boundary);
      const tail = delimiter.length + 1;
      for (;;) {
        signal?.throwIfAborted();
        const { done, value } = await reader.read().catch((cause: unknown) => { throw new MultipartReadError(cause); });
        signal?.throwIfAborted();
        if (done) break;
        if (state === 'epilogue') continue;
        const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        if (held && buffer.length + chunk.length <= held.length) {
          chunk.copy(held, buffer.length);
          buffer = held.subarray(0, buffer.length + chunk.length);
        } else {
          buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
          held = undefined;
        }
        while (buffer.length) {
          if (state === 'preamble' || state === 'body') {
            const index = buffer.indexOf(delimiter);
            const end = index < 0 ? Math.max(0, buffer.length - tail) : index;
            if (state === 'body') {
              const pending = write(buffer.subarray(0, end));
              if (pending) {
                await pending;
                signal?.throwIfAborted();
              }
            }
            if (index < 0) {
              buffer = Buffer.from(buffer.subarray(end));
              break;
            }
            buffer = buffer.subarray(index + delimiter.length);
            state = 'afterDelimiter';
            padding = false;
          } else if (state === 'afterDelimiter') {
            let at = 0;
            while (buffer[at] === 32 || buffer[at] === 9) at++;
            padding ||= at > 0;
            if (buffer.length - at < 2) {
              buffer = Buffer.from(buffer.subarray(at));
              break;
            }
            const closing = !padding && buffer[at] === 45 && buffer[at + 1] === 45;
            if (!closing && (buffer[at] !== 13 || buffer[at + 1] !== 10)) throw malformed();
            if (active) {
              await active.end();
              signal?.throwIfAborted();
              active = undefined;
            } else if (field) {
              const bytes = Buffer.concat(field, size);
              handlers.field(name, (charset && decodeText(bytes, charset)) ?? bytes.toString('utf8'));
              field = undefined;
            }
            buffer = closing ? empty : buffer.subarray(at + 2);
            state = closing ? 'epilogue' : 'headers';
          } else {
            const index = buffer.indexOf(headerEnd);
            if ((index < 0 ? buffer.length - (headerEnd.length - 1) : index) > maxHeaderBytes) {
              throw malformed();
            }
            if (index < 0) {
              // Room for the longest header, so tiny chunks do not copy it again on every read.
              if (!held) {
                held = Buffer.allocUnsafeSlow(2 * maxHeaderBytes);
                buffer.copy(held);
                buffer = held.subarray(0, buffer.length);
              }
              break;
            }
            held = undefined;
            if (++parts > caps.parts) throw new MultipartError('Too many parts', 'LIMIT_PART_COUNT');
            const part = partHeaders(buffer.subarray(0, index), caps.headerPairs);
            name = part.name;
            charset = part.charset;
            if (Buffer.byteLength(name) > caps.fieldNameSize) {
              throw new MultipartError('Field name too long', 'LIMIT_FIELD_KEY');
            }
            buffer = buffer.subarray(index + headerEnd.length);
            size = 0;
            emptyFilename = part.filename === '';
            state = 'body';
            if (part.filename === undefined) {
              if (++fields > caps.fields) throw new MultipartError('Too many fields', 'LIMIT_FIELD_COUNT');
              field = [];
            } else {
              if (++files > caps.files) throw new MultipartError('Too many files', 'LIMIT_FILE_COUNT');
              if (emptyFilename) continue;
              const originalname = preservePath ? part.filename : part.filename.split(/[\\/]/).at(-1)!;
              const sink = await handlers.file({ fieldname: name, originalname, mimetype: part.mimetype, encoding: '7bit' });
              if (signal?.aborted) {
                await sink?.abort();
                signal.throwIfAborted();
              }
              active = sink;
            }
          }
        }
      }
      if (state !== 'epilogue') throw new MultipartError('Multipart: Unexpected end of form');
    },
  };
}
