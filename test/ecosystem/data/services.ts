import { afterAll } from 'bun:test';
import { redisUrl } from '../../helpers.js';

export async function until(condition: () => unknown, timeout = 5000) {
  const deadline = performance.now() + timeout;
  while (!await condition()) {
    if (performance.now() > deadline) throw new Error(`Condition not met within ${timeout} ms: ${condition}`);
    await Bun.sleep(10);
  }
}

/** Creates a database for one suite, so its connections can be counted, and drops it afterwards. */
export async function database() {
  const server = process.env.PLATFORM_BUN_TEST_POSTGRES;
  if (!server) throw new Error('PLATFORM_BUN_TEST_POSTGRES is required. Run scripts/services.sh up.');
  const name = 'ecosystem_' + crypto.randomUUID().replaceAll('-', '');
  const admin = new Bun.SQL(server, { max: 1 });
  await admin`CREATE DATABASE ${admin(name)}`;
  afterAll(async () => {
    await admin`DROP DATABASE ${admin(name)} WITH (FORCE)`;
    await admin.close();
  });
  const url = new URL(server);
  url.pathname = name;
  return {
    url: url.href,
    async connections(query = '%') {
      const [{ count }] = await admin`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = ${name} AND query LIKE ${query}`;
      return count as number;
    },
  };
}

/** Selects one Redis database for a suite, so its connections can be counted. */
export function redis(db: number) {
  const url = new URL(redisUrl());
  url.pathname = String(db);
  const admin = new Bun.RedisClient(redisUrl());
  const flush = async () => {
    await admin.send('SELECT', [String(db)]);
    await admin.send('FLUSHDB', []);
    await admin.send('SELECT', ['0']);
  };
  afterAll(async () => {
    await flush();
    admin.close();
  });
  return {
    url: url.href,
    flush,
    options: { host: url.hostname, port: Number(url.port), password: url.password, db },
    async connections() {
      const clients: string = await admin.send('CLIENT', ['LIST']);
      return clients.split('\n').filter(line => line.includes(` db=${db} `)).length;
    },
  };
}
