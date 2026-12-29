import { ConflictException, Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { BunRequestWrapper } from '../http/request.js';

export interface UploadedMultipartFile extends MultipartFileInfo {
  size: number;
  destination?: string;
  filename?: string;
  path?: string;
  buffer?: Buffer;
}

export interface MultipartFileInfo {
  fieldname: string;
  originalname: string;
  encoding: string;
  mimetype: string;
}

export type FileCallback<T> = (
  req: BunRequestWrapper, file: MultipartFileInfo, callback: (error: Error | null, value?: T) => void,
) => void | Promise<void>;

export interface DiskStorageOptions {
  destination?: string | FileCallback<string>;
  filename?: FileCallback<string>;
}

interface StorageSink {
  write(chunk: Uint8Array): void | Promise<void>;
  end(): Promise<UploadedMultipartFile>;
  abort(): Promise<void>;
}

export interface StorageEngine {
  open(req: BunRequestWrapper, file: MultipartFileInfo, signal: AbortSignal): Promise<StorageSink>;
  remove(req: BunRequestWrapper, file: UploadedMultipartFile): Promise<boolean>;
  release(file: UploadedMultipartFile): void;
}

export const multipartLogger = new Logger('Multipart');
interface Reservation { removing?: Promise<boolean> }
const owners = new Map<string, Reservation>();

export function reservedPaths() { return owners.size; }

export async function callFileCallback<T>(fn: FileCallback<T>, req: BunRequestWrapper, file: MultipartFileInfo) {
  const result = Promise.withResolvers<T | undefined>();
  const invoke = Promise.resolve().then(() => fn(req, file, (error, value) => {
    if (error) result.reject(error);
    else result.resolve(value);
  }));
  const [value] = await Promise.all([result.promise, invoke]);
  return value;
}

function errorCode(error: unknown) {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function release(path: string, owner: Reservation) {
  if (owners.get(path) === owner && !owner.removing) owners.delete(path);
}

function removeOwned(path: string, owner: Reservation) {
  if (owners.get(path) !== owner) return Promise.resolve(false);
  return owner.removing ??= unlink(path).then(() => true, (error: unknown) => {
    if (errorCode(error) !== 'ENOENT') multipartLogger.warn(error);
    return false;
  }).finally(() => owners.delete(path));
}

export function diskStorage({ destination = tmpdir(), filename }: DiskStorageOptions = {}): StorageEngine {
  if (typeof destination === 'string') mkdirSync(destination, { recursive: true });
  const stored = new WeakMap<UploadedMultipartFile, { absolutePath: string; path: string; owner: Reservation }>();
  return {
    async open(req, file, signal) {
      if (typeof Bun === 'undefined') throw new Error('Multipart disk storage requires Bun');
      const directory = typeof destination === 'string' ? destination : await callFileCallback(destination, req, file);
      signal.throwIfAborted();
      if (typeof directory !== 'string') throw new Error('Multipart destination callback must return a directory');
      const name = filename ? await callFileCallback(filename, req, file) : randomBytes(16).toString('hex');
      signal.throwIfAborted();
      if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[\\/\0]/.test(name)) {
        throw new Error('Invalid multipart storage filename');
      }
      const path = join(directory, name);
      const absolutePath = resolve(path);
      const owner: Reservation = {};
      if (owners.has(absolutePath)) throw new ConflictException('Upload target already exists');
      owners.set(absolutePath, owner);

      const handle = await open(absolutePath, 'wx', 0o600).catch((error: unknown) => {
        release(absolutePath, owner);
        if (errorCode(error) === 'EEXIST') throw new ConflictException('Upload target already exists');
        throw error;
      });
      try {
        signal.throwIfAborted();
        const writer = Bun.file(handle.fd).writer();
        let size = 0;
        let closing: Promise<void> | undefined;
        const close = () => closing ??= (async () => {
          try {
            await writer.end();
          } catch (error) {
            await handle.close().catch((error: unknown) => multipartLogger.warn(error));
            throw error;
          }
          await handle.close();
        })();
        return {
          write(chunk) {
            size += chunk.length;
            const written = writer.write(chunk);
            if (typeof written !== 'number') return written.then(() => undefined);
          },
          async end() {
            await close();
            signal.throwIfAborted();
            const upload = { ...file, size, destination: directory, filename: name, path };
            stored.set(upload, { absolutePath, path, owner });
            return upload;
          },
          async abort() {
            await close().catch((error: unknown) => multipartLogger.warn(error));
            await removeOwned(absolutePath, owner);
          },
        };
      } catch (error) {
        await handle.close().catch((error: unknown) => multipartLogger.warn(error));
        await removeOwned(absolutePath, owner);
        throw error;
      }
    },
    async remove(_req, file) {
      const entry = stored.get(file);
      if (!entry) return false;
      if (file.path === entry.path) return removeOwned(entry.absolutePath, entry.owner);
      release(entry.absolutePath, entry.owner);
      return false;
    },
    release(file) {
      const entry = stored.get(file);
      if (entry) release(entry.absolutePath, entry.owner);
    },
  };
}

export function memoryStorage(): StorageEngine {
  return {
    async open(_req, file, signal) {
      signal.throwIfAborted();
      const chunks: Buffer[] = [];
      let size = 0;
      return {
        write(chunk) {
          chunks.push(Buffer.from(chunk));
          size += chunk.length;
        },
        async end() {
          const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size);
          chunks.length = 0;
          return { ...file, size, buffer };
        },
        async abort() { chunks.length = 0; },
      };
    },
    async remove(_req, file) {
      delete file.buffer;
      return true;
    },
    release() {},
  };
}
