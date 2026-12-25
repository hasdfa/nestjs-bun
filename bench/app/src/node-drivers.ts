import { Module } from '@nestjs/common';
import { Redis } from 'ioredis';
import pg from 'pg';
import type { QueryResultRow } from 'pg';
import { Cache, Database, env, poolSize, statementTimeoutMs } from './store.js';

class PgDatabase extends Database {
  private readonly pool = new pg.Pool({
    connectionString: env('DATABASE_URL'), max: poolSize, statement_timeout: statementTimeoutMs,
  });

  async query<Row>(name: string, text: string, values: (string | number)[]) {
    // pg prepares a statement only when it has a name. Bun SQL prepares by default.
    const { rows } = await this.pool.query<QueryResultRow & Row>({ name, text, values });
    return rows;
  }
}

class IoRedisCache extends Cache {
  private readonly redis = new Redis(env('REDIS_URL'));

  get(key: string) { return this.redis.get(key); }
  set(key: string, value: string, ttlSeconds: number) { return this.redis.set(key, value, 'EX', ttlSeconds); }
  delete(key: string) { return this.redis.del(key); }
}

@Module({
  providers: [{ provide: Database, useClass: PgDatabase }, { provide: Cache, useClass: IoRedisCache }],
  exports: [Database, Cache],
})
export class NodeDrivers {}
