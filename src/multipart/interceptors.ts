import {
  BadRequestException, Inject, Module, Optional, PayloadTooLargeException, UnsupportedMediaTypeException, mixin,
} from '@nestjs/common';
import type { CallHandler, DynamicModule, ExecutionContext, NestInterceptor, Type } from '@nestjs/common';
import { tap } from 'rxjs';
import type { BunRequestWrapper } from '../http/request.js';
import type { BunResponseWrapper } from '../http/response.js';
import { MultipartError, MultipartReadError, parseMultipart } from './parser.js';
import type { MultipartLimits } from './parser.js';
import { callFileCallback, diskStorage, memoryStorage, multipartLogger } from './storage.js';
import type { FileCallback, StorageEngine, UploadedMultipartFile } from './storage.js';

export interface MultipartOptions {
  dest?: string;
  storage?: StorageEngine;
  limits?: MultipartLimits | ((req: BunRequestWrapper) => MultipartLimits);
  fileFilter?: FileCallback<boolean>;
  preservePath?: boolean;
}

export interface MultipartField {
  name: string;
  maxCount?: number;
}

const MULTIPART_OPTIONS = Symbol('MULTIPART_OPTIONS');
const rejectedByPipes = Symbol.for('nestjs:rejected-by-pipes');

@Module({})
export class MultipartModule {
  static register(options: MultipartOptions): DynamicModule {
    return {
      module: MultipartModule,
      providers: [{ provide: MULTIPART_OPTIONS, useValue: options }],
      exports: [MULTIPART_OPTIONS],
    };
  }
}

function definedOptions<T extends object>(options: T): Partial<T> {
  return Object.fromEntries(Object.entries(options).filter(([, value]) => value != null)) as Partial<T>;
}

function mergeOptions(defaults: MultipartOptions, local: MultipartOptions) {
  const overrides = definedOptions(local);
  const merged = { ...defaults, ...overrides };
  if (typeof defaults.limits === 'object' && typeof overrides.limits === 'object') {
    merged.limits = { ...defaults.limits, ...definedOptions(overrides.limits) };
  }
  if (overrides.dest && !overrides.storage) delete merged.storage;
  return merged;
}

function validateLimits(limits?: MultipartLimits) {
  for (const [key, value] of Object.entries(limits ?? {})) {
    if (value !== Infinity && (!Number.isInteger(value) || value < 0)) {
      throw new TypeError(`Expected limits.${key} to be a non-negative integer or Infinity`);
    }
  }
}

// Nest 11 omits the default `error` text when options are passed without a description.
const badRequest = (message: string, cause: unknown) =>
  new BadRequestException(message, { cause, description: 'Bad Request' });

function mapError(reason: unknown) {
  if (reason instanceof MultipartError) {
    const cause = reason.cause ?? reason;
    if (reason.cause?.code === 'LIMIT_FILE_SIZE') {
      return new PayloadTooLargeException(reason.message, { cause, description: 'Payload Too Large' });
    }
    return badRequest(reason.message, cause);
  }
  if (reason instanceof MultipartReadError) {
    const cause: unknown = reason.cause;
    if (cause instanceof Error && cause.message.includes('Request body exceeded maxRequestBodySize')) {
      return new PayloadTooLargeException(undefined, { cause });
    }
    return badRequest(reason.message, cause);
  }
  return reason;
}

async function settleRemovals(actions: Array<() => unknown>) {
  const results = await Promise.allSettled(actions.map(action => Promise.resolve().then(action)));
  for (const result of results) {
    if (result.status === 'rejected') multipartLogger.warn(result.reason);
  }
}

type UploadSpec = { shape: 'single' | 'array' | 'grouped' | 'none'; fields?: readonly MultipartField[] };
type UploadRequest = BunRequestWrapper & { [rejectedByPipes]?: boolean };

function createUploadInterceptor(spec: UploadSpec, local: MultipartOptions): Type<NestInterceptor> {
  const fieldLimits = spec.fields && new Map(spec.fields.map(field => [field.name, field.maxCount ?? Infinity]));

  class UploadInterceptor implements NestInterceptor {
    private readonly options: MultipartOptions;
    private readonly storage: StorageEngine;

    constructor(@Optional() @Inject(MULTIPART_OPTIONS) defaults: MultipartOptions = {}) {
      this.options = mergeOptions(defaults, local);
      if (typeof this.options.limits !== 'function') validateLimits(this.options.limits);
      const { storage, dest } = this.options;
      this.storage = storage ?? (dest ? diskStorage({ destination: dest }) : memoryStorage());
    }

    async intercept(context: ExecutionContext, next: CallHandler) {
      const http = context.switchToHttp();
      const req = http.getRequest<UploadRequest>();
      const contentType = req.native.headers.get('content-type');
      if (!contentType || !/^multipart\//i.test(contentType)) return next.handle();
      if (!/^multipart\/form-data[ \t]*(?:;|$)/i.test(contentType)) throw new UnsupportedMediaTypeException('Unsupported content type');

      const res = http.getResponse<BunResponseWrapper>();
      const { signal, body } = req.native;
      if (req.native.bodyUsed || body?.locked) throw new Error('Multipart body was already read');

      const reader = (body ?? new ReadableStream<Uint8Array>({
        start(stream) { stream.close(); },
      })).getReader();
      const controller = new AbortController();
      const stopped = Promise.withResolvers<unknown>();
      const files: UploadedMultipartFile[] = [];
      const removeFiles = () => files.map(file => () => this.storage.remove(req, file));
      const fields: Record<string, string | string[]> = Object.create(null);
      const counts = new Map<string, number>();
      let parser: ReturnType<typeof parseMultipart> | undefined;
      let failed: { reason: unknown; cleaned: Promise<void> } | undefined;

      const fail = (reason: unknown) => {
        if (failed) return failed;
        failed = { reason, cleaned: settleRemovals([() => parser?.abort(), ...removeFiles()]) };
        controller.abort(reason);
        void reader.cancel(reason).catch(() => undefined);
        stopped.resolve(reason);
        return failed;
      };
      const abort = () => fail(signal.reason);
      const earlyResponse = () => fail(new Error('Response committed during multipart upload'));
      let onReply: (() => void) | undefined = earlyResponse;
      void Promise.resolve(res.result()).then(() => onReply?.());
      signal.addEventListener('abort', abort, { once: true });
      try {
        if (signal.aborted) abort();
        if (res.headersSent) earlyResponse();
        controller.signal.throwIfAborted();

        const configured = this.options.limits;
        const limits = typeof configured === 'function' ? configured(req) : configured;
        if (typeof configured === 'function') validateLimits(limits);
        // File callbacks can read the fields sent before the file.
        req.body = fields;
        parser = parseMultipart(reader, contentType, limits, {
          field(name, value) {
            const previous = fields[name];
            if (previous === undefined) fields[name] = value;
            else if (typeof previous === 'string') fields[name] = [previous, value];
            else previous.push(value);
          },
          file: async info => {
            const name = info.fieldname;
            const count = counts.get(name) ?? 0;
            if (fieldLimits && count >= (fieldLimits.get(name) ?? 0)) {
              throw new MultipartError('Unexpected file field', 'LIMIT_UNEXPECTED_FILE', name);
            }
            const filter = this.options.fileFilter;
            if (filter && !await callFileCallback(filter, req, info)) return;
            counts.set(name, count + 1);
            controller.signal.throwIfAborted();
            const sink = await this.storage.open(req, info, controller.signal);
            return {
              write: bytes => sink.write(bytes),
              async end() {
                const file = await sink.end();
                controller.signal.throwIfAborted();
                files.push(file);
              },
              abort: () => sink.abort(),
            };
          },
        }, { signal: controller.signal, preservePath: this.options.preservePath });
        await Promise.race([
          parser.parse(),
          stopped.promise.then(reason => { throw reason; }),
        ]);
        if (res.headersSent) earlyResponse();
        controller.signal.throwIfAborted();
      } catch (reason) {
        const first = fail(reason);
        await first.cleaned;
        throw mapError(first.reason);
      } finally {
        onReply = undefined;
        signal.removeEventListener('abort', abort);
        reader.releaseLock();
      }

      if (spec.shape === 'single') req.file = files[0];
      if (spec.shape === 'array') req.files = files.slice();
      if (spec.shape === 'grouped') {
        const groups: Record<string, UploadedMultipartFile[]> = Object.create(null);
        for (const file of files) (groups[file.fieldname] ??= []).push(file);
        req.files = groups;
      }

      if (!files.length) return next.handle();
      let settled = false;
      const release = () => {
        if (settled) return;
        settled = true;
        for (const file of files) this.storage.release(file);
      };
      const onError = () => {
        if (settled) return;
        if (req[rejectedByPipes] !== true) return release();
        settled = true;
        const remove = () => {
          onReply = undefined;
          signal.removeEventListener('abort', remove);
          void settleRemovals(removeFiles());
        };
        if (signal.aborted || res.headersSent) remove();
        else {
          onReply = remove;
          signal.addEventListener('abort', remove, { once: true });
        }
      };
      return next.handle().pipe(tap({ next: release, complete: release, error: onError, unsubscribe: release }));
    }
  }

  return mixin(UploadInterceptor);
}

export function FileInterceptor(fieldName: string, options: MultipartOptions = {}) {
  return createUploadInterceptor({ shape: 'single', fields: [{ name: fieldName, maxCount: 1 }] }, options);
}

export function FilesInterceptor(fieldName: string, maxCount?: number, options: MultipartOptions = {}) {
  return createUploadInterceptor({ shape: 'array', fields: [{ name: fieldName, maxCount }] }, options);
}

export function FileFieldsInterceptor(fields: readonly MultipartField[], options: MultipartOptions = {}) {
  return createUploadInterceptor({ shape: 'grouped', fields }, options);
}

export function AnyFilesInterceptor(options: MultipartOptions = {}) {
  return createUploadInterceptor({ shape: 'array' }, options);
}

export function NoFilesInterceptor(options: MultipartOptions = {}) {
  return createUploadInterceptor({ shape: 'none', fields: [] }, options);
}
