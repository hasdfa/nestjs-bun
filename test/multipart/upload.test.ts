import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import {
  BadRequestException, Body, Catch, Controller, HttpException, MaxFileSizeValidator, Module, ParseFilePipe,
  Post, Req, UploadedFile, UploadedFiles, UseInterceptors,
} from '@nestjs/common';
import type {
  ArgumentsHost, CallHandler, ExecutionContext, INestApplication, NestInterceptor, Type,
} from '@nestjs/common';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BunAdapter } from '../../src/http/index.js';
import type { BunRequestWrapper, BunResponseWrapper } from '../../src/http/index.js';
import {
  AnyFilesInterceptor, diskStorage, FileFieldsInterceptor, FileInterceptor, FilesInterceptor, memoryStorage,
  MultipartModule, NoFilesInterceptor,
} from '../../src/multipart/index.js';
import type { MultipartOptions, UploadedMultipartFile } from '../../src/multipart/index.js';
import { reservedPaths } from '../../src/multipart/storage.js';
import { inject } from '../../src/testing/inject.js';
import { httpApps, listen } from '../helpers.js';
import { features } from '../nest.js';

const { apps, create } = httpApps();
const MB = 1024 ** 2;
const headers = { 'content-type': 'multipart/form-data; boundary=b' };
const fileHeader = '--b\r\nContent-Disposition: form-data; name="file"; filename="data.bin"\r\n\r\n';
const formEnd = '\r\n--b--\r\n';
const chunk = new Uint8Array(64 * 1024);
const url = 'http://localhost/';
const rejectFile = new ParseFilePipe({ validators: [new MaxFileSizeValidator({ maxSize: 1 })] });
const marksPipeRejections = features.pipeRejectionMarker;
let root: string;
let dest: string;

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'nestjs-bun-upload-'));
  dest = join(root, 'uploads');
  await fs.mkdir(dest);
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

async function appFor(
  interceptor: Type<NestInterceptor>,
  settings: {
    outer?: NestInterceptor;
    pipe?: ParseFilePipe;
    maxRequestBodySize?: number;
    handled?: (file: UploadedMultipartFile | undefined, req: BunRequestWrapper) => void | Promise<void>;
    options?: MultipartOptions;
  } = {},
) {
  @Controller()
  class UploadController {
    @Post()
    @UseInterceptors(...(settings.outer ? [settings.outer, interceptor] : [interceptor]))
    async upload(@UploadedFile(...(settings.pipe ? [settings.pipe] : [])) file: UploadedMultipartFile | undefined,
      @UploadedFiles() files: unknown, @Body() body: unknown, @Req() req: BunRequestWrapper) {
      await settings.handled?.(file, req);
      return { file, files, body, text: file?.buffer?.toString() };
    }
  }

  @Module({
    imports: settings.options ? [MultipartModule.register(settings.options)] : [],
    controllers: [UploadController],
  })
  class UploadModule {}

  return create(UploadModule, new BunAdapter({ serve: { maxRequestBodySize: settings.maxRequestBodySize } }));
}

function form(text = 'bytes', field = 'file', name = 'hello.bin') {
  const data = new FormData();
  data.append(field, new File([text], name, { type: 'application/octet-stream' }));
  return data;
}

function post(body: BodyInit, contentHeaders?: HeadersInit, signal?: AbortSignal): RequestInit {
  return { method: 'POST', body, headers: contentHeaders, signal };
}

function stream(size: number, pauseAt = Infinity, onPause?: () => Promise<void>) {
  let sent = 0;
  let paused = false;
  return new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(Buffer.from(fileHeader)); },
    async pull(controller) {
      if (!paused && sent >= pauseAt) {
        paused = true;
        await onPause?.();
        if (controller.desiredSize === null) return;
      }
      if (sent === size) {
        controller.enqueue(Buffer.from(formEnd));
        controller.close();
      } else {
        const bytes = chunk.subarray(0, Math.min(chunk.length, size - sent));
        sent += bytes.length;
        controller.enqueue(bytes);
      }
    },
  });
}

async function until(check: () => boolean | Promise<boolean>) {
  const limit = performance.now() + 1000;
  while (!await check()) {
    if (performance.now() > limit) throw new Error('Condition did not become true within 1 s');
    await Bun.sleep(5);
  }
}

function earlyReply(ready: Promise<unknown>): NestInterceptor {
  return {
    intercept(context: ExecutionContext, next: CallHandler) {
      const res = context.switchToHttp().getResponse<BunResponseWrapper>();
      void ready.then(() => { setTimeout(() => res.status(503).end(), 0); });
      return next.handle();
    },
  };
}

test('streams a disk file and builds a flat body with repeated fields', async () => {
  const send = await listen(await appFor(FileInterceptor('file', { dest })));
  const body = form('bytes', 'file', '../../etc/evil.bin');
  body.append('title', 'one');
  body.append('title', 'two');
  body.append('__proto__', 'safe');
  body.append('a[b]', 'literal');
  const res = await send('/', post(body));
  expect(res.status).toBe(201);
  const result = await res.json();
  expect(result.file).toMatchObject({
    originalname: 'evil.bin', fieldname: 'file',
    mimetype: 'application/octet-stream', encoding: '7bit', size: 5, destination: dest,
  });
  const { filename, path } = result.file;
  expect(filename).toMatch(/^[a-f0-9]{32}$/);
  expect(path).toBe(join(dest, filename));
  expect(await fs.readFile(path, 'utf8')).toBe('bytes');
  expect((await fs.stat(path)).mode & 0o777).toBe(0o600);
  expect(result.body).toEqual({ title: ['one', 'two'], ['__proto__']: 'safe', 'a[b]': 'literal' });
  expect(await fs.readdir(root)).toEqual(['uploads']);
});

test('sets the expected file properties for all interceptor variants', async () => {
  const many = form();
  many.append('file', new File(['second'], 'second.txt'));
  const twoFields = form();
  twoFields.append('thumb', new File(['thumb'], 'thumb.txt'));
  const array = await listen(await appFor(FilesInterceptor('file', 2, { storage: memoryStorage() })));
  expect((await (await array('/', post(many))).json()).files.map((file: UploadedMultipartFile) => file.originalname))
    .toEqual(['hello.bin', 'second.txt']);
  const grouped = await listen(await appFor(FileFieldsInterceptor([{ name: 'file', maxCount: 1 }, { name: 'thumb' }])));
  expect((await (await grouped('/', post(twoFields))).json()).files).toMatchObject({
    file: [{ originalname: 'hello.bin' }], thumb: [{ originalname: 'thumb.txt' }],
  });
  const any = await listen(await appFor(AnyFilesInterceptor()));
  expect((await (await any('/', post(twoFields))).json()).files).toHaveLength(2);
  const none = await listen(await appFor(NoFilesInterceptor()));
  const capped = await listen(await appFor(FilesInterceptor('file', 1)));
  for (const [send, body] of [[none, many], [capped, many], [grouped, many]] as const) {
    const response = await send('/', post(body));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ message: 'Unexpected file field - file' });
  }
  const memory = await listen(await appFor(FileInterceptor('file')));
  expect(await (await memory('/', post(form()))).json()).toMatchObject({ text: 'bytes' });
});

test('keeps peak RSS within 96 MiB while streaming 256 MiB to disk', async () => {
  const send = await listen(await appFor(FileInterceptor('file', { dest }), { maxRequestBodySize: 1024 * MB }));
  const baseline = process.memoryUsage.rss();
  let peak = baseline;
  const sample = setInterval(() => { peak = Math.max(peak, process.memoryUsage.rss()); }, 5);
  try {
    const response = await send('/', post(stream(256 * MB), headers));
    expect(response.status).toBe(201);
    const { file } = await response.json();
    expect(file.size).toBe(256 * MB);
    expect((await fs.stat(file.path)).size).toBe(256 * MB);
    expect(peak - baseline).toBeLessThan(96 * MB);
  } finally { clearInterval(sample); }
}, 60_000);

test('rejects exceeded limits and cleans up earlier files', async () => {
  const cases: Array<[MultipartOptions['limits'], number, string, (form: FormData) => void]> = [
    [req => ({ fileSize: Number(req.headers['x-cap']) }), 413, 'File too large', () => {}],
    [{ files: 1 }, 400, 'Too many files', form => { form.append('file', new File(['a'], 'another.bin')); }],
    [{ fields: 0 }, 400, 'Too many fields', form => { form.append('note', 'a'); }],
    [{ fieldSize: 0 }, 400, 'Field value too long - note', form => { form.append('note', 'a'); }],
    [{ parts: 1 }, 400, 'Too many parts', form => { form.append('note', 'a'); }],
  ];
  for (const [limits, status, message, extend] of cases) {
    const send = await listen(await appFor(AnyFilesInterceptor({ dest, limits })));
    const body = form();
    extend(body);
    const response = await send('/', post(body, { 'x-cap': '4' }));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({
      message, statusCode: status, error: status === 413 ? 'Payload Too Large' : 'Bad Request',
    });
    expect(await fs.readdir(dest)).toEqual([]);
  }

  const fileFilter = mock();
  const filename = mock();
  const limits = mock(() => ({ fileSize: -1 }));
  const invalid = await listen(await appFor(FileInterceptor('file', {
    storage: diskStorage({ destination: dest, filename }), limits, fileFilter,
  })));
  expect((await invalid('/', post(form()))).status).toBe(500);
  expect(limits).toHaveBeenCalledTimes(1);
  expect(fileFilter).not.toHaveBeenCalled();
  expect(filename).not.toHaveBeenCalled();
  expect(await fs.readdir(dest)).toEqual([]);
});

test('cleans up a disconnected upload once partial bytes reached disk', async () => {
  const handled = mock();
  const send = await listen(await appFor(FileInterceptor('file', { dest }), { handled }));
  const abort = new AbortController();
  const response = send('/', post(stream(64 * MB, 8 * MB, async () => {
    await until(async () => (await fs.readdir(dest)).length === 1);
    abort.abort();
  }), headers, abort.signal));
  await expect(response).rejects.toHaveProperty('name', 'AbortError');
  await until(async () => (await fs.readdir(dest)).length === 0);
  expect(handled).not.toHaveBeenCalled();
});

test.each(['returns', 'throws'])('keeps disk uploads when the client disconnects before the handler %s', async outcome => {
  const entered = Promise.withResolvers<string>();
  const disconnected = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const read = Promise.withResolvers<string>();
  const storage = diskStorage({ destination: dest });
  const remove = mock(storage.remove);
  storage.remove = remove;
  const send = await listen(await appFor(FileInterceptor('file', { storage }), {
    async handled(file, req) {
      const path = file!.path!;
      req.native.signal.addEventListener('abort', () => disconnected.resolve(), { once: true });
      entered.resolve(path);
      await proceed.promise;
      const contents = fs.readFile(path, 'utf8');
      read.resolve(contents);
      await contents;
      if (outcome === 'throws') throw new BadRequestException('handler failed');
    },
  }));
  const abort = new AbortController();
  const response = send('/', post(form(), undefined, abort.signal));
  const path = await entered.promise;
  try {
    abort.abort();
    await expect(response).rejects.toHaveProperty('name', 'AbortError');
    await disconnected.promise;
  } finally { proceed.resolve(); }
  expect(await read.promise).toBe('bytes');
  await until(() => reservedPaths() === 0);
  expect(remove).not.toHaveBeenCalled();
  expect(await fs.readFile(path, 'utf8')).toBe('bytes');
});

test('maps a read error with its original cause and cleans both completed and partial files', async () => {
  const stored = diskStorage({ destination: dest });
  const remove = mock(stored.remove);
  stored.remove = async (req, file) => {
    const removing = remove(req, file);
    const first = remove.mock.calls.length === 1;
    const removed = await removing;
    if (first) throw new Error('cleanup failure');
    return removed;
  };

  const app = await appFor(AnyFilesInterceptor({ storage: stored }));
  const cause = new Error('boom');
  const captured = Promise.withResolvers<unknown>();
  @Catch()
  class Capture {
    catch(error: unknown, host: ArgumentsHost) {
      captured.resolve(error);
      host.switchToHttp().getResponse<BunResponseWrapper>().status(400).end();
    }
  }
  app.useGlobalFilters(new Capture());
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from(fileHeader + 'first\r\n' + fileHeader + 'second\r\n' + fileHeader));
    },
    async pull(controller) {
      await until(async () => (await fs.readdir(dest)).length === 3);
      controller.error(cause);
    },
  }, { highWaterMark: 0 });
  expect((await inject(app, new Request(url, post(body, headers)))).status).toBe(400);
  expect(await captured.promise).toHaveProperty('cause', cause);
  expect(await fs.readdir(dest)).toEqual([]);
  expect(remove).toHaveBeenCalledTimes(2);
});

test('cleans partial disk uploads when an outer interceptor answers a stalled sender', async () => {
  const ready = Promise.withResolvers<void>();
  const sender = Promise.withResolvers<void>();
  const outer = earlyReply(ready.promise);
  const send = await listen(await appFor(FileInterceptor('file', { dest }), { outer }));
  try {
    const response = send('/', post(stream(2 * MB, MB, async () => {
      await until(async () => (await fs.readdir(dest)).length === 1);
      ready.resolve();
      await sender.promise;
    }), headers));
    expect((await response).status).toBe(503);
    await until(async () => (await fs.readdir(dest)).length === 0);
  } finally { sender.resolve(); }
});

test('cancelled filename callbacks cannot create files after the response', async () => {
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<void>();
  const storage = diskStorage({
    destination: dest,
    async filename(_req, _file, cb) {
      entered.resolve();
      await proceed.promise;
      cb(null, 'late.bin');
      exited.resolve();
    },
  });
  const send = await listen(await appFor(FileInterceptor('file', { storage }), { outer: earlyReply(entered.promise) }));
  try {
    expect((await send('/', post(form()))).status).toBe(503);
  } finally { proceed.resolve(); }
  await exited.promise;
  expect(await fs.readdir(dest)).toEqual([]);
  await Bun.sleep(200);
  expect(await fs.readdir(dest)).toEqual([]);
});

test('cleans up when a chunked body exceeds the listener cap', async () => {
  const send = await listen(await appFor(FileInterceptor('file', { dest }), { maxRequestBodySize: 4 * MB }));
  expect((await send('/', post(stream(8 * MB), headers))).status).toBe(413);
  await until(async () => (await fs.readdir(dest)).length === 0);
});

test.skipIf(!marksPipeRejections)('cleans up after ParseFilePipe rejects a completed upload', async () => {
  const send = await listen(await appFor(FileInterceptor('file', { dest }), { pipe: rejectFile }));
  expect((await send('/', post(form()))).status).toBe(400);
  await until(async () => (await fs.readdir(dest)).length === 0);
});

test.skipIf(marksPipeRejections)('keeps a completed upload when Nest does not mark a pipe rejection', async () => {
  const send = await listen(await appFor(FileInterceptor('file', { dest }), { pipe: rejectFile }));
  expect((await send('/', post(form()))).status).toBe(400);
  await until(() => reservedPaths() === 0);
  expect(await fs.readdir(dest)).toHaveLength(1);
});

function holdingFilter(wait: Promise<unknown>, onRejected: (req: BunRequestWrapper) => void | Promise<void>) {
  @Catch(BadRequestException)
  class HoldingFilter {
    async catch(_error: HttpException, host: ArgumentsHost) {
      await onRejected(host.switchToHttp().getRequest());
      await wait;
      host.switchToHttp().getResponse<BunResponseWrapper>().status(400).end();
    }
  }
  return new HoldingFilter();
}

test.skipIf(!marksPipeRejections)('cleans a rejected upload during a pending exception filter on client disconnect', async () => {
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const app = await appFor(FileInterceptor('file', { dest }), { pipe: rejectFile });
  app.useGlobalFilters(holdingFilter(proceed.promise, () => entered.resolve()));
  const send = await listen(app);
  const abort = new AbortController();
  const response = send('/', post(form(), undefined, abort.signal));
  try {
    await entered.promise;
    expect(await fs.readdir(dest)).toHaveLength(1);
    abort.abort();
    await expect(response).rejects.toHaveProperty('name', 'AbortError');
    await until(async () => (await fs.readdir(dest)).length === 0);
  } finally { proceed.resolve(); }
});

test.skipIf(!marksPipeRejections)('cleans a rejected upload when the signal was already aborted at rejection', async () => {
  const abort = new AbortController();
  class AbortingPipe extends ParseFilePipe {
    override async transform() {
      abort.abort();
      throw new BadRequestException('rejected');
    }
  }
  const app = await appFor(FileInterceptor('file', { dest }), { pipe: new AbortingPipe() });
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  app.useGlobalFilters(holdingFilter(proceed.promise, () => entered.resolve()));
  const response = inject(app, new Request(url, post(form(), undefined, abort.signal)));
  try {
    await entered.promise;
    await until(async () => (await fs.readdir(dest)).length === 0);
  } finally { proceed.resolve(); }
  expect((await response).status).toBe(400);
});

test.skipIf(!marksPipeRejections)('reserves an externally removed path until the rejected response commits', async () => {
  const storage = diskStorage({ destination: dest, filename: (_req, _file, cb) => cb(null, 'same.bin') });
  const app = await appFor(FileInterceptor('file', { storage }), { pipe: rejectFile });
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  app.useGlobalFilters(holdingFilter(proceed.promise, async () => {
    await fs.unlink(join(dest, 'same.bin'));
    entered.resolve();
  }));
  const first = await listen(app);
  const second = await listen(await appFor(FileInterceptor('file', { storage })));
  const rejected = first('/', post(form('A bytes')));
  try {
    await entered.promise;
    expect((await second('/', post(form('B bytes')))).status).toBe(409);
    expect(await fs.readdir(dest)).toEqual([]);
  } finally { proceed.resolve(); }
  expect((await rejected).status).toBe(400);
  await until(() => reservedPaths() === 0);
  expect((await second('/', post(form('B bytes')))).status).toBe(201);
  expect(await fs.readFile(join(dest, 'same.bin'), 'utf8')).toBe('B bytes');
});

test('stale cleanup cannot remove a new file during its exclusive creation', async () => {
  const actual = { ...fs };
  const exposed = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const req = {} as BunRequestWrapper;
  const signal = new AbortController().signal;
  const info = { fieldname: 'file', originalname: 'original.bin', mimetype: 'application/octet-stream', encoding: '7bit' };
  const path = join(dest, 'same.bin');
  const storage = diskStorage({ destination: dest, filename: (_req, _file, cb) => cb(null, 'same.bin') });
  const first = await storage.open(req, info, signal);
  await first.write(Buffer.from('A bytes'));
  const old = await first.end();
  await fs.unlink(path);
  await storage.remove(req, old);
  mock.module('node:fs/promises', () => ({
    ...actual,
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await actual.open(...args);
      exposed.resolve();
      await proceed.promise;
      return handle;
    },
  }));
  const pending = storage.open(req, { ...info }, signal);
  try {
    await exposed.promise;
    expect(await fs.readdir(dest)).toEqual(['same.bin']);
    expect(await storage.remove(req, old)).toBe(false);
    expect(await fs.readdir(dest)).toEqual(['same.bin']);
  } finally {
    proceed.resolve();
    mock.module('node:fs/promises', () => actual);
  }
  const second = await pending;
  await second.write(Buffer.from('B bytes'));
  const winner = await second.end();
  storage.release(winner);
  expect(await fs.readFile(path, 'utf8')).toBe('B bytes');
  expect(reservedPaths()).toBe(0);
});

test('skips rejected files and cleans up on filter errors', async () => {
  for (const [fileFilter, status] of [
    [((_req, _file, cb) => cb(null, false)) satisfies MultipartOptions['fileFilter'], 201],
    [((_req, _file, cb) => cb(new Error('filter error'))) satisfies MultipartOptions['fileFilter'], 500],
    [(async () => { throw new Error('async filter error'); }) satisfies MultipartOptions['fileFilter'], 500],
  ] as const) {
    const send = await listen(await appFor(FileInterceptor('file', { dest, fileFilter })));
    expect((await send('/', post(form()))).status).toBe(status);
    expect(await fs.readdir(dest)).toEqual([]);
  }
});

test('rejects custom path traversal before creating a file', async () => {
  const storage = diskStorage({ destination: dest, filename: (_req, _file, cb) => cb(null, '../x') });
  const send = await listen(await appFor(FileInterceptor('file', { storage })));
  expect((await send('/', post(form()))).status).toBe(500);
  expect(await fs.readdir(dest)).toEqual([]);
  expect(await fs.readdir(root)).toEqual(['uploads']);
});

test('preserves existing files and allows only one concurrent exclusive create', async () => {
  const storage = diskStorage({ destination: dest, filename: (_req, _file, cb) => cb(null, 'same.bin') });
  const path = join(dest, 'same.bin');
  const send = await listen(await appFor(FileInterceptor('file', { storage })));
  await fs.writeFile(path, 'existing');
  expect((await send('/', post(form()))).status).toBe(409);
  expect(await fs.readFile(path, 'utf8')).toBe('existing');
  expect(reservedPaths()).toBe(0);
  await fs.unlink(path);
  const results = await Promise.all(['first', 'second'].map(async text => ({
    text, status: (await send('/', post(form(text)))).status,
  })));
  expect(results.map(result => result.status).sort()).toEqual([201, 409]);
  expect(await fs.readFile(path, 'utf8')).toBe(results.find(result => result.status === 201)!.text);
  expect(reservedPaths()).toBe(0);
});

test('passes JSON through and supports socketless FormData', async () => {
  const app = await appFor(FileInterceptor('file', { dest }));
  const send = await listen(app);
  const json = await send('/', post('{"test":1}', { 'content-type': 'application/json' }));
  expect(await json.json()).toEqual({ body: { test: 1 } });
  const upload = await inject(app, new Request(url, post(form())));
  expect(upload.status).toBe(201);
  expect(await fs.readFile((await upload.json()).file.path, 'utf8')).toBe('bytes');
});

test('reports malformed framing for an absent body and rejects already read uploads', async () => {
  const app = await appFor(FileInterceptor('file', { dest }));
  for (const [headers, message] of [
    [{ 'content-type': 'multipart/form-data' }, 'Multipart: Boundary not found'],
    [{ 'content-type': 'multipart/form-data; boundary=b' }, 'Multipart: Unexpected end of form'],
  ] as const) {
    const response = await inject(app, new Request(url, { method: 'POST', headers }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ message });
  }
  const consumed = new Request(url, post(form()));
  expect(consumed.headers.get('content-type')).toContain('multipart/form-data; boundary=');
  await consumed.text();
  expect((await inject(app, consumed)).status).toBe(500);
  expect(await fs.readdir(dest)).toEqual([]);
});

test('merges module limits and lets a local dest override module storage', async () => {
  const interceptor = FileInterceptor('file', { dest, limits: { fileSize: 10 } });
  const send = await listen(await appFor(interceptor, { options: { storage: memoryStorage(), limits: { fields: 0 } } }));
  const body = form();
  body.append('extra', 'no');
  expect((await send('/', post(body))).status).toBe(400);
  expect(await fs.readdir(dest)).toEqual([]);
  const result = await send('/', post(form()));
  expect(result.status).toBe(201);
  expect((await result.json()).file.destination).toBe(dest);
});

test('bootstraps the README example', async () => {
  const readme = await fs.readFile(new URL('../../README.md', import.meta.url), 'utf8');
  const section = readme.split('## File uploads\n')[1];
  const example = section.split('```ts\n')[1].split('\n```')[0];
  const imports = {
    'nestjs-bun': new URL('../../src/http/index.ts', import.meta.url).href,
    'nestjs-bun/multipart': new URL('../../src/multipart/index.ts', import.meta.url).href,
    'reflect-metadata': import.meta.resolve('reflect-metadata'),
    '@nestjs/common': import.meta.resolve('@nestjs/common'),
    '@nestjs/core': import.meta.resolve('@nestjs/core'),
  };
  let source = example.replace("'./tmp'", JSON.stringify(dest))
    .replace("'/var/uploads'", JSON.stringify(dest))
    .replace('await app.listen(3000);', 'export { app };');
  for (const [specifier, target] of Object.entries(imports)) {
    source = source.replaceAll(`'${specifier}'`, JSON.stringify(target));
  }
  const entry = join(root, 'example.ts');
  await fs.copyFile(new URL('../../tsconfig.json', import.meta.url), join(root, 'tsconfig.json'));
  await fs.writeFile(entry, source);
  const { app } = await import(entry) as { app: INestApplication };
  apps.push(app);
  const send = await listen(app);
  const body = form();
  body.append('title', 'Sample');
  const response = await send('/upload', post(body));
  expect(response.status).toBe(201);
  const file = await response.json();
  expect(file).toMatchObject({ size: 5, name: 'hello.bin', title: 'Sample' });
  expect(await fs.readFile(file.path, 'utf8')).toBe('bytes');
});

test('file callbacks see earlier fields, and declined files use no limits', async () => {
  const text = (name: string, value: string) => `--b\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const file = (name: string, value: string) =>
    `--b\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\n\r\n${value}\r\n`;
  const send = await listen(await appFor(FileInterceptor('file', {
    storage: diskStorage({ destination: dest, filename: (req, _file, cb) => cb(null, `${(req.body as { title: string }).title}.txt`) }),
    fileFilter: (req, info, cb) => cb(null, (req.body as { title: string }).title === 'cats' && info.originalname !== 'skip.txt'),
    limits: { fileSize: 2 },
  })));
  expect((await send('/', { method: 'POST', headers, body: text('title', 'cats') + file('a.txt', 'too long') + '--b--\r\n' })).status).toBe(413);
  const response = await send('/', { method: 'POST', headers, body: text('title', 'cats') + file('skip.txt', 'too long') + file('a%22b.txt', 'ok') + '--b--\r\n' });
  expect(await response.json()).toMatchObject({ body: { title: 'cats' }, file: { filename: 'cats.txt', originalname: 'a"b.txt', mimetype: 'text/plain' } });
  expect(await fs.readdir(dest)).toEqual(['cats.txt']);
});

test('charsets of fields and file names, and other multipart types', async () => {
  const send = await listen(await appFor(FileInterceptor('file')));
  const body = Buffer.from('--b\r\nContent-Disposition: form-data; name="title"\r\nContent-Type: text/plain; charset=ISO-8859-1\r\n\r\ncaf\xe9\r\n'
    + "--b\r\nContent-Disposition: form-data; name=\"file\"; filename=\"x\"; filename*=ISO-8859-1''caf%E9.txt\r\n\r\na\r\n--b--\r\n", 'latin1');
  expect(await (await send('/', { method: 'POST', headers, body })).json()).toMatchObject({ body: { title: 'café' }, file: { originalname: 'café.txt' } });
  expect((await send('/', { method: 'POST', headers: { 'content-type': 'multipart/mixed; boundary=b' }, body })).status).toBe(415);
});
