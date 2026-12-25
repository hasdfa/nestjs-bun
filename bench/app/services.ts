import { $, RedisClient, SQL } from 'bun';
import { randomBytes } from 'node:crypto';

// The images behind postgres:18-alpine and redis:7-alpine, pinned by digest.
const images = {
  postgres: 'postgres@sha256:77f585114c32fbca283dc835b0596f4e52b51b4c6662d7810b2f4084f60a1873',
  redis: 'redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe',
};
const file = (name: string) => Bun.file(new URL(name, import.meta.url)).text();

export type Services = Awaited<ReturnType<typeof startServices>>;

/** Starts its own containers, so that a reset can never touch an existing database. */
export async function startServices(cpus: string) {
  const name = `nestjs-bun-app-bench-${randomBytes(6).toString('hex')}`;
  const names = [`${name}-postgres`, `${name}-redis`];
  const password = randomBytes(18).toString('hex');
  const stop = async () => { await $`docker rm --force --volumes ${names}`.quiet().nothrow(); };
  try {
    const postgresFlags = ['-c', 'autovacuum=off', '-c', 'max_wal_size=4GB', '-c', 'checkpoint_timeout=30min'];
    await $`docker run --detach --rm --name ${names[0]} --cpuset-cpus ${cpus} --env POSTGRES_PASSWORD ${images.postgres} ${postgresFlags}`
      .env({ ...process.env, POSTGRES_PASSWORD: password }).quiet();
    const redisCommand = ['redis-server', '--requirepass', password, '--save', ''];
    await $`docker run --detach --rm --name ${names[1]} --cpuset-cpus ${cpus} ${images.redis} ${redisCommand}`.quiet();
    // The container address avoids Docker's port proxy, which would run on the measured cores.
    const [postgresIp, redisIp] = (await $`docker inspect --format ${'{{.NetworkSettings.Networks.bridge.IPAddress}}'} ${names}`.text())
      .trim().split('\n');
    const databaseUrl = `postgres://postgres:${password}@${postgresIp}/postgres`;
    const redisUrl = `redis://:${password}@${redisIp}:6379`;

    const sql = new SQL({ url: databaseUrl, max: 1 });
    // The init phase of the image listens on a socket only, so a TCP reply means that Postgres is ready.
    for (let attempt = 1; ; attempt++) {
      try { await sql`select 1`; break; } catch (error) {
        if (attempt === 120) throw error;
        await Bun.sleep(250);
      }
    }
    const redis = new RedisClient(redisUrl);
    await redis.connect();
    await sql.unsafe(await file('schema.sql'));
    const seed = await file('seed.sql');

    return {
      databaseUrl, redisUrl, redis, images,
      async reset() {
        await sql.unsafe(seed);
        await sql.unsafe('vacuum analyze');
        await sql.unsafe('checkpoint');
        await redis.send('FLUSHALL', []);
      },
      async cacheStats() {
        const info = String(await redis.send('INFO', ['stats']));
        const read = (field: string) => Number(info.match(new RegExp(`^${field}:(\\d+)`, 'm'))?.[1]);
        return { hits: read('keyspace_hits'), misses: read('keyspace_misses') };
      },
      async stop() {
        redis.close();
        await sql.close({ timeout: 0 });
        await stop();
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
