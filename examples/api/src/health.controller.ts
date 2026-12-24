import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { attempt } from './attempt.js';
import { Database } from './bun/database.js';
import { NoteCache } from './bun/note-cache.js';

@Controller('health')
export class HealthController {
  constructor(private readonly database: Database, private readonly cache: NoteCache) {}

  @Get()
  async check() {
    const [postgres, redis] = await Promise.all([
      attempt('Postgres', this.database.ping(), 2_000),
      attempt('Redis', this.cache.ping(), 2_000),
    ]);
    const status = { postgres: !!postgres, redis: !!redis };
    if (!postgres || !redis) throw new ServiceUnavailableException(status);
    return status;
  }
}
