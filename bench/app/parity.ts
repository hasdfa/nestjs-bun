import { isDeepStrictEqual } from 'node:util';
import { commentBody, noteId, ownerId, token } from './requests.js';
import type { Kind } from './requests.js';
import type { Services } from './services.js';

type Reply = { status: number; headers: Record<string, string>; body: string };
export type Parity = Record<string, Reply>;

const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/;
const createdComment = new RegExp(
  `^\\{"id":"${uuid.source}","noteId":"${noteId(1)}","body":"[^"]+","createdAt":"\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z"\\}$`);
// Connection management differs between HTTP servers and is not part of the application's reply.
const ignoredHeaders = new Set(['date', 'connection', 'keep-alive']);

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(`Parity: ${message}`);
}

/** Sends the same requests to one variant and checks what must hold for all of them. */
export async function probe(origin: string, secret: string, { redis }: Services) {
  const replies: Parity = {};
  const valid = token(secret);
  async function call(name: string, status: number, path: string, { bearer = valid, body }: { bearer?: string; body?: string } = {}) {
    const response = await fetch(origin + path, {
      method: body === undefined ? 'GET' : 'POST', body,
      headers: { ...bearer && { authorization: `Bearer ${bearer}` }, ...body !== undefined && { 'content-type': 'application/json' } },
    });
    const text = await response.text();
    check(response.status === status, `${name} returned ${response.status} instead of ${status}: ${text}`);
    const headers = Object.fromEntries([...response.headers].filter(([key]) => !ignoredHeaders.has(key)).sort());
    // Whitespace after the semicolon has no meaning (RFC 9110, 5.6.6), and nestjs-bun leaves it out.
    if (headers['content-type']) headers['content-type'] = headers['content-type'].replace(/;\s*/g, '; ');
    replies[name] = { status, headers, body: text };
    return text;
  }

  const note = `/notes/${noteId(1)}`;
  const comments = `${note}/comments`;
  const key = `note:${ownerId(0)}:${noteId(1)}`;
  const miss = await call('200 cache miss', 200, note);
  check(isDeepStrictEqual(JSON.parse(miss), {
    id: noteId(1), title: 'Note 1', body: 'Lorem ipsum dolor sit amet. '.repeat(8),
    createdAt: '2026-01-01T00:00:01.123Z', updatedAt: '2026-01-01T00:00:01.123Z', latestComment: 'First comment',
  }), `unexpected note ${miss}`);
  const ttl = await redis.ttl(key);
  check(ttl > 50 && ttl <= 60, `the cached note has a TTL of ${ttl}`);
  check(await call('200 cache hit', 200, note) === miss, 'a cached note differs from a stored one');
  const list = await call('200 list', 200, '/notes?limit=20');
  check((JSON.parse(list) as { items: unknown[] }).items.length === 20, 'the list ignores its limit');
  await call('200 list, default limit', 200, '/notes');
  await call('200 list, next page', 200, `/notes?limit=2&before=${noteId(2)}`);
  const created = await call('201 create', 201, comments, { body: commentBody });
  check(createdComment.test(created), `unexpected comment ${created}`);
  replies['201 create']!.body = created.replace(/"id":"[^"]+"/, '"id":"…"').replace(/"createdAt":"[^"]+"/, '"createdAt":"…"');
  check(!await redis.exists(key), 'create did not invalidate the cache');
  const changed = await call('200 after create', 200, note);
  check(changed.includes(`"latestComment":${JSON.stringify((JSON.parse(commentBody) as { body: string }).body)}`), 'the new comment is missing');

  await call('400 id', 400, '/notes/not-a-uuid');
  await call('400 limit', 400, '/notes?limit=0');
  await call('400 unknown query', 400, '/notes?limit=1&extra=1');
  await call('400 empty body', 400, comments, { body: '{}' });
  await call('400 unknown field', 400, comments, { body: '{"body":"x","extra":true}' });
  await call('400 malformed JSON', 400, comments, { body: '{' });
  // The message is the parser's own text, so only the status can match.
  replies['400 malformed JSON'] = { status: 400, headers: {}, body: '' };

  await call('401 no token', 401, note, { bearer: '' });
  await call('401 wrong signature', 401, note, { bearer: token('x'.repeat(64)) });
  await call('401 expired', 401, note, { bearer: token(secret, -10) });
  await call('401 before validation', 401, comments, { bearer: '', body: '{}' });

  await call('404 note', 404, `/notes/${noteId(99_999)}`);
  await call('404 other owner', 404, `/notes/${noteId(5_000)}`);
  await call('404 create', 404, `/notes/${noteId(99_999)}/comments`, { body: commentBody });
  await call('404 route', 404, '/missing');
  const sizes: Record<Kind, number> = { cached: miss.length, list: list.length, create: created.length };
  return { replies, sizes };
}

export function compare(reference: Parity, actual: Parity, variant: string) {
  const differences = Object.keys(reference).filter(name => !isDeepStrictEqual(reference[name], actual[name]));
  check(!differences.length, `${variant} differs from the first variant:\n` + differences.map(name =>
    `${name}\n  ${JSON.stringify(reference[name])}\n  ${JSON.stringify(actual[name])}`).join('\n'));
}
