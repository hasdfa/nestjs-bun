import { Injectable, Module } from '@nestjs/common';
import { BunRedisModule, InjectRedis } from 'nestjs-bun/redis';
import { BunSqlModule, InjectSql } from 'nestjs-bun/sql';
import { Cache, Database, env, poolSize, statementTimeoutMs } from './store.js';

@Injectable()
class BunDatabase extends Database {
  constructor(@InjectSql() private readonly sql: Bun.SQL) { super(); }

  async query<Row>(_name: string, text: string, values: (string | number)[]) {
    return await this.sql.unsafe<Row[]>(text, values);
  }
}

@Injectable()
class BunCache extends Cache {
  constructor(@InjectRedis() private readonly redis: Bun.RedisClient) { super(); }

  get(key: string) { return this.redis.get(key); }
  set(key: string, value: string, ttlSeconds: number) { return this.redis.set(key, value, 'EX', ttlSeconds); }
  delete(key: string) { return this.redis.del(key); }
}

@Module({
  imports: [
    BunSqlModule.forRoot({ url: env('DATABASE_URL'), max: poolSize, connection: { statement_timeout: statementTimeoutMs } }),
    BunRedisModule.forRoot({ url: env('REDIS_URL') }),
  ],
  providers: [{ provide: Database, useClass: BunDatabase }, { provide: Cache, useClass: BunCache }],
  exports: [Database, Cache],
})
export class BunDrivers {}
