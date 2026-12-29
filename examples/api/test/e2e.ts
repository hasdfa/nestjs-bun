// Run by scripts/example.sh, which starts the containers and sets these variables.
import { $, SQL, sleep } from 'bun';
import { afterAll, expect, test } from 'bun:test';
import type { NoteEvent } from '../src/bun/events.gateway.js';
import type { Note, NotePage, Revision } from '../src/notes/notes.dto.js';

function env(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing. Run scripts/example.sh.`);
  return value;
}

const api = env('API_URL');
const origin = env('ALLOWED_ORIGINS');
const apiContainer = env('API_CONTAINER');
const redisContainer = env('REDIS_CONTAINER');
const database = new SQL(env('DATABASE_URL'));
afterAll(() => database.close());

const password = 'correct horse battery';
const missingId = '00000000-0000-7000-8000-000000000000';

async function call<T = unknown>(method: string, path: string, { token, body }: { token?: string; body?: unknown } = {}) {
  const response = await fetch(api + path, {
    method,
    headers: {
      ...token && { authorization: `Bearer ${token}` },
      ...body !== undefined && { 'content-type': 'application/json' },
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : undefined) as T };
}

async function register(email: string) {
  const { status, body } = await call<{ accessToken: string }>('POST', '/auth/register', { body: { email, password } });
  expect(status).toBe(201);
  return body.accessToken;
}

const createNote = async (token: string, title: string) =>
  (await call<Note>('POST', '/notes', { token, body: { title, body: '' } })).body;

async function until(done: () => boolean | Promise<boolean>) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await done()) return;
    await sleep(100);
  }
  throw new Error('The expected state was not reached within 10 seconds');
}

async function listen(token: string) {
  const socket = new WebSocket(`${api.replace('http', 'ws')}/events`, { protocols: ['notes', token], headers: { origin } });
  const events: NoteEvent[] = [];
  const closed = Promise.withResolvers<number>();
  socket.onmessage = message => { events.push(JSON.parse(String(message.data)) as NoteEvent); };
  socket.onclose = ({ code }) => closed.resolve(code);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error('The WebSocket was refused'));
  });
  expect(socket.protocol).toBe('notes');
  return { socket, events, closed: closed.promise };
}

/** Returns the status of a raw handshake, which the WebSocket client does not expose. */
async function handshake(headers: Record<string, string>) {
  const response = await fetch(`${api}/events`, {
    headers: {
      connection: 'Upgrade', upgrade: 'websocket',
      'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers,
    },
  });
  return response.status;
}

let ada = '';
let bob = '';

test('registration and login', async () => {
  ada = await register('ada@example.com');
  bob = await register('bob@example.com');
  expect((await call('POST', '/auth/register', { body: { email: 'Ada@example.com', password } })).status).toBe(409);
  const login = await call<{ accessToken: string }>('POST', '/auth/login', { body: { email: ' ADA@example.com', password } });
  expect(login.status).toBe(200);
  expect((await call('GET', '/notes', { token: login.body.accessToken })).status).toBe(200);
  for (const body of [{ email: 'ada@example.com', password: 'wrong password' }, { email: 'eve@example.com', password }]) {
    expect((await call('POST', '/auth/login', { body })).status).toBe(401);
  }
});

test('protected routes refuse missing, altered and unsigned tokens', async () => {
  const [, payload] = ada.split('.');
  const unsigned = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${payload}.`;
  for (const token of [undefined, 'nonsense', `${ada.slice(0, -4)}AAAA`, unsigned]) {
    expect((await call('GET', '/notes', { token })).status).toBe(401);
  }
});

test('invalid input is refused with 400', async () => {
  for (const body of [{}, { title: '', body: 'x' }, { title: 'x', body: 1 }, { title: 'x', body: 'x', ownerId: missingId }]) {
    expect((await call('POST', '/notes', { token: ada, body })).status).toBe(400);
  }
  for (const path of ['/notes?limit=101', '/notes?limit=0', '/notes?before=x', '/notes/not-a-uuid']) {
    expect((await call('GET', path, { token: ada })).status).toBe(400);
  }
});

test('create, read, replace, list revisions and delete', async () => {
  const input = { title: "Robert'); drop table notes;--", body: 'žluťoučký kůň' };
  const created = await call<Note>('POST', '/notes', { token: ada, body: input });
  expect(created).toMatchObject({ status: 201, body: input });
  const path = `/notes/${created.body.id}`;
  expect(await call('GET', path, { token: ada })).toEqual({ status: 200, body: created.body });

  const replaced = await call<Note>('PUT', path, { token: ada, body: { title: 'Second', body: '' } });
  expect(replaced).toMatchObject({ status: 200, body: { id: created.body.id, title: 'Second', createdAt: created.body.createdAt } });
  const revisions = await call<Revision[]>('GET', `${path}/revisions`, { token: ada });
  expect(revisions.body).toMatchObject([input]);

  expect(await call('DELETE', path, { token: ada })).toEqual({ status: 204, body: undefined });
  expect((await call('GET', path, { token: ada })).status).toBe(404);
  expect((await call('DELETE', path, { token: ada })).status).toBe(404);
});

test('pages are bounded and do not overlap', async () => {
  const pager = await register('pager@example.com');
  for (const title of ['1', '2', '3']) await createNote(pager, title);
  const first = await call<NotePage>('GET', '/notes?limit=2', { token: pager });
  expect(first.body.items.map(note => note.title)).toEqual(['3', '2']);
  const second = await call<NotePage>('GET', `/notes?limit=2&before=${first.body.next}`, { token: pager });
  expect(second.body.items.map(note => note.title)).toEqual(['1']);
  expect(second.body.next).toBeUndefined();
});

test('reads come from the cache until a write invalidates it', async () => {
  const { id } = await createNote(ada, 'cached');
  const title = async () => (await call<Note>('GET', `/notes/${id}`, { token: ada })).body.title;
  expect(await title()).toBe('cached');
  // Changing the row behind the API shows whether the next read reaches Postgres.
  await database`update notes set title = 'changed directly' where id = ${id}`;
  expect(await title()).toBe('cached');
  await call('PUT', `/notes/${id}`, { token: ada, body: { title: 'replaced', body: '' } });
  expect(await title()).toBe('replaced');
  // Postgres accepts the ID in upper case, which must invalidate the same entry.
  expect((await call('DELETE', `/notes/${id.toUpperCase()}`, { token: ada })).status).toBe(204);
  expect((await call('GET', `/notes/${id}`, { token: ada })).status).toBe(404);
});

test("one user cannot reach another user's notes", async () => {
  const { id } = await createNote(ada, 'private');
  // Reading first puts the note in the cache, which must be scoped to its owner too.
  expect((await call('GET', `/notes/${id}`, { token: ada })).status).toBe(200);
  expect((await call('GET', `/notes/${id}`, { token: bob })).status).toBe(404);
  expect((await call('GET', `/notes/${id}/revisions`, { token: bob })).status).toBe(404);
  expect((await call('PUT', `/notes/${id}`, { token: bob, body: { title: 'x', body: '' } })).status).toBe(404);
  expect((await call('DELETE', `/notes/${id}`, { token: bob })).status).toBe(404);
  expect((await call<NotePage>('GET', '/notes', { token: bob })).body.items).toEqual([]);
  expect((await call<Note>('GET', `/notes/${id}`, { token: ada })).body.title).toBe('private');
});

test('WebSocket handshakes need a valid token and an allowed Origin', async () => {
  const protocol = { 'sec-websocket-protocol': `notes, ${ada}` };
  expect(await handshake({ origin })).toBe(401);
  expect(await handshake({ origin, 'sec-websocket-protocol': 'notes, nonsense' })).toBe(401);
  expect(await handshake({ origin: 'https://evil.example', ...protocol })).toBe(403);
  expect(await handshake(protocol)).toBe(403);
  const { socket, closed } = await listen(ada);
  socket.close();
  await closed;
});

test('live updates reach only the owner', async () => {
  const [adaLive, bobLive] = await Promise.all([listen(ada), listen(bob)]);
  const { id } = await createNote(ada, 'live');
  await call('PUT', `/notes/${id}`, { token: ada, body: { title: 'live 2', body: '' } });
  await call('DELETE', `/notes/${id}`, { token: ada });
  // Events arrive in order, so Bob's own note proves that nothing came before it.
  const own = await createNote(bob, 'own');
  await until(() => adaLive.events.length >= 3 && bobLive.events.length >= 1);
  expect(adaLive.events).toMatchObject([
    { event: 'note.created', data: { id, title: 'live' } },
    { event: 'note.replaced', data: { id, title: 'live 2' } },
    { event: 'note.deleted', data: { id } },
  ]);
  expect(bobLive.events).toMatchObject([{ event: 'note.created', data: { id: own.id } }]);
  for (const { socket, closed } of [adaLive, bobLive]) {
    socket.close();
    await closed;
  }
});

test('Swagger UI and document', async () => {
  const page = await fetch(`${api}/docs`);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('swagger-ui-bundle.js');
  expect((await fetch(`${api}/docs/swagger-ui-bundle.js`)).status).toBe(200);
  const document = await call<{ paths: object }>('GET', '/docs-json');
  expect(Object.keys(document.body.paths)).toContain('/notes/{id}');
});

test('a Redis outage shows in health, keeps notes readable and recovers', async () => {
  const live = await listen(ada);
  const { id } = await createNote(ada, 'outage');
  expect(await call('GET', '/health')).toEqual({ status: 200, body: { postgres: true, redis: true } });
  await $`docker stop --timeout 1 ${redisContainer}`.quiet();
  expect(await call('GET', '/health')).toEqual({ status: 503, body: { postgres: true, redis: false } });
  expect((await call('GET', `/notes/${id}`, { token: ada })).status).toBe(200);
  await $`docker start ${redisContainer}`.quiet();
  await until(async () => (await call('GET', '/health')).status === 200);
  const before = live.events.length;
  await until(async () => {
    await createNote(ada, 'recovered');
    return live.events.length > before;
  });
  live.socket.close();
  await live.closed;
}, 30_000);

// Keep this last. It stops the API.
test('SIGTERM lets the request in flight finish and closes the rest', async () => {
  const { id } = await createNote(ada, 'before');
  const live = await listen(ada);
  const lock = await database.reserve();
  await lock`begin`;
  await lock`select id from notes where id = ${id} for update`;
  const pending = call<Note>('PUT', `/notes/${id}`, { token: ada, body: { title: 'after', body: '' } });
  // The request is in flight once Postgres reports its transaction waiting for this lock.
  await until(async () => (await database`select 1 from pg_locks where not granted`).length > 0);

  await $`docker kill --signal TERM ${apiContainer}`.quiet();
  expect(await live.closed).toBe(1001);
  // The listener is draining by now, so it answers 503 or refuses the connection.
  expect(await fetch(`${api}/health`).then(response => response.status, () => 'refused')).toBeOneOf([503, 'refused']);
  expect((await $`docker inspect --format {{.State.Running}} ${apiContainer}`.text()).trim()).toBe('true');

  await lock`commit`;
  lock.release();
  expect(await pending).toMatchObject({ status: 200, body: { id, title: 'after' } });
  expect((await $`docker wait ${apiContainer}`.text()).trim()).toBe('0');
}, 20_000);
