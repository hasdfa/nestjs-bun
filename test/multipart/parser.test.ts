import { describe, expect, spyOn, test } from 'bun:test';
import { parseMultipart } from '../../src/multipart/parser.js';
import type { MultipartLimits, UploadedMultipartFile } from '../../src/multipart/index.js';

const contentType = 'multipart/form-data; boundary=b';
const part = (value: string, disposition = 'name="f"', headers = '') =>
  '--b\r\nContent-Disposition: form-data; ' + disposition + '\r\n' + headers + '\r\n' + value + '\r\n';
const close = '--b--\r\n';

function run(chunks: Uint8Array[], type = contentType, limits?: MultipartLimits, preservePath = false) {
  const events: unknown[] = [];
  const reader = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
  }).getReader();
  const parser = parseMultipart(reader, type, limits, {
    field: (name, value) => { events.push([name, value]); },
    file(file) {
      const chunks: Buffer[] = [];
      return {
        write(bytes) { chunks.push(Buffer.from(bytes)); },
        end() { events.push([file, Buffer.concat(chunks).toString()]); },
        abort() { events.push('aborted'); },
      };
    },
  }, { preservePath });
  const result = parser.parse().catch(async error => {
    await parser.abort();
    throw error;
  });
  return { events, result };
}

async function everySplit(body: Buffer, check: (chunks: Uint8Array[]) => Promise<void>) {
  await check(Array.from(body, byte => Uint8Array.of(byte)));
  for (let split = 0; split <= body.length; split++) {
    await check([body.subarray(0, split), body.subarray(split)]);
  }
}

function file(name: string, fieldname = 'f'): Partial<UploadedMultipartFile> {
  return { fieldname, originalname: name, encoding: '7bit', mimetype: 'text/plain' };
}

describe('multipart parser', () => {
  test('preserves fields and file bytes under arbitrary chunking', async () => {
    const data = 'one\r\n--\u0000two\r\n--';
    const body = Buffer.from('preamble\r\n' + part('text') + part(data, 'name=f; filename=bytes') +
      part('', 'name=f; filename=empty') + close + 'epilogue');
    const check = async (chunks: Uint8Array[]) => {
      const { result, events } = run(chunks);
      await result;
      expect(events).toEqual([['f', 'text'], [file('bytes'), data], [file('empty'), '']]);
    };
    await everySplit(body, check);
    let seed = 127;
    for (let sample = 0; sample < 50; sample++) {
      const chunks = [];
      for (let start = 0; start < body.length;) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const end = start + 1 + seed % 21;
        chunks.push(body.subarray(start, end));
        start = end;
      }
      await check(chunks);
    }
  });

  test('accepts a quoted boundary and rejects missing boundaries and truncated bodies', async () => {
    const bytes = Buffer.from(part('a') + close);
    await run([bytes], 'multipart/form-data; other="; boundary=x"; boundary="b"').result;
    await expect(run([bytes], 'multipart/form-data').result).rejects.toThrow('Boundary not found');
    await expect(run([Buffer.from(part('a'))]).result).rejects.toThrow('Unexpected end of form');
    await expect(run([Buffer.from(part('a', 'name=f', 'X: ' + 'x'.repeat(16_384) + '\r\n') + close)])
      .result).rejects.toThrow('Malformed part header');
  });

  test('handles delimiter transitions, transport padding and empty forms', async () => {
    for (const opening of [part('data'), 'preamble\r\n' + part('data'), part('data').replace('--b\r\n', '--b \t\r\n')]) {
      for (const epilogue of ['', '\r\nx', '\r\n' + 'x'.repeat(64)]) {
        await everySplit(Buffer.from(opening + '--b--' + epilogue), async chunks => {
          const { result, events } = run(chunks);
          await result;
          expect(events).toEqual([['f', 'data']]);
        });
      }
    }
    const empty = new Request('http://localhost', { method: 'POST', body: new FormData() });
    const emptyType = empty.headers.get('content-type')!;
    await everySplit(Buffer.from(await empty.text()), async chunks => {
      const { result, events } = run(chunks, emptyType);
      await result;
      expect(events).toEqual([]);
    });
    await everySplit(Buffer.from(part('bytes', 'name=f; filename=x') + '--bX\r\n'), async chunks => {
      const { result, events } = run(chunks);
      await expect(result).rejects.toThrow('Malformed part header');
      expect(events).toEqual(['aborted']);
    });
  });

  test('keeps bounded parser state through a 64 MiB epilogue', async () => {
    const epilogue = new Uint8Array(64 * 1024);
    let sent = -1;
    const reader = new ReadableStream<Uint8Array>({
      pull(controller) {
        expect(parser.bufferedBytes()).toBeLessThanOrEqual(epilogue.length + '\r\n--b'.length + 1);
        if (++sent === 0) controller.enqueue(Buffer.from(close));
        else if (sent <= 1024) controller.enqueue(epilogue);
        else controller.close();
      },
    }, { highWaterMark: 0 }).getReader();
    const parser = parseMultipart(reader, contentType, undefined, { field() {}, file() {} });
    await parser.parse();
    expect(sent).toBe(1025);
    expect(parser.bufferedBytes()).toBe(0);
  });

  test('does not copy a held part header again for every tiny chunk', async () => {
    const body = Buffer.from(part('a', 'name=f', 'X-Extra: ' + 'x'.repeat(8000) + '\r\n') + close);
    const concat = spyOn(Buffer, 'concat');
    try {
      const { result, events } = run(Array.from(body, byte => Uint8Array.of(byte)));
      await result;
      expect(events).toEqual([['f', 'a']]);
      expect(concat.mock.calls.length).toBeLessThan(100);
    } finally {
      concat.mockRestore();
    }
  });

  test('preserves the caller cancellation reason during a stalled read', async () => {
    const reason = new Error('response committed');
    const reader = new ReadableStream<Uint8Array>({}).getReader();
    const controller = new AbortController();
    const parser = parseMultipart(reader, contentType, undefined, { field() {}, file() {} }, {
      signal: controller.signal,
    });
    const result = parser.parse();
    controller.abort(reason);
    await reader.cancel(reason);
    await expect(result).rejects.toBe(reason);
  });

  test('decodes browser field names, UTF-8 filenames and extended filenames', async () => {
    const body = Buffer.from(part('a', 'name="na%22me%0D%0A"') + part('b', 'name=f; filename="é.txt"') +
      part('c', "name=f; filename=fallback; filename*=UTF-8''%C3%A9.txt") +
      part('d', 'name=f; filename="../../a/b.txt"') + part('e', 'name=f; filename=""') +
      part('f', 'name=f; filename="C:\\dir\\b.txt"') + close);
    for (const preservePath of [false, true]) {
      const { result, events } = run([body], contentType, undefined, preservePath);
      await result;
      expect(events).toEqual([['na"me\r\n', 'a'], [file('é.txt'), 'b'], [file('é.txt'), 'c'],
        [file(preservePath ? '../../a/b.txt' : 'b.txt'), 'd'],
        [file(preservePath ? 'C:\\dir\\b.txt' : 'b.txt'), 'f']]);
    }
    const emptyFilename = run([Buffer.from(part('discarded', 'name=f; filename=""') + close)],
      contentType, { fileSize: 0 });
    await emptyFilename.result;
    expect(emptyFilename.events).toEqual([]);
  });

  test('replaces malformed content types with text/plain', async () => {
    const types = ['image/png,text/html', 'image/png text/html', 'image/png<b>', 'image/', 'image', 'Image/SVG+xml ; charset=x'];
    const { result, events } = run([Buffer.from(types.map(type =>
      part('a', 'name=f; filename=x', `Content-Type: ${type}\r\n`)).join('') + close)]);
    await result;
    expect(events).toEqual([...Array(5).fill('text/plain'), 'image/svg+xml'].map(mimetype => [{ ...file('x'), mimetype }, 'a']));
  });

  const text = part('ab');
  const data = part('ab', 'name=f; filename=x');
  const cases: Array<[keyof MultipartLimits, number, string, string, string, string?, string?]> = [
    ['fileSize', 2, data, data.replace('ab', 'abc'), 'File too large', 'LIMIT_FILE_SIZE', 'f'],
    ['files', 1, data, data + data, 'Too many files', 'LIMIT_FILE_COUNT'],
    ['fields', 1, text, text + text, 'Too many fields', 'LIMIT_FIELD_COUNT'],
    ['fieldSize', 2, text, text.replace('ab', 'abc'), 'Field value too long - f', 'LIMIT_FIELD_VALUE', 'f'],
    ['fieldNameSize', 1, text, part('a', 'name=é'), 'Field name too long', 'LIMIT_FIELD_KEY'],
    ['parts', 1, text, text + data, 'Too many parts', 'LIMIT_PART_COUNT'],
    ['headerPairs', 1, text, part('ab', 'name=f', 'X-Extra: y\r\n'), 'Malformed part header'],
  ];

  for (const [key, limit, exact, excess, message, code, field] of cases) {
    test(`accepts exact ${key} and rejects the next byte or item`, async () => {
      const limits = { [key]: limit };
      await run([Buffer.from(exact + close)], contentType, limits).result;
      const error: unknown = await run([Buffer.from(excess + close)], contentType, limits)
        .result.catch((error: unknown) => error);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(message);
      if (code) expect((error as Error).cause).toEqual({ code, field });
    });
  }
});
