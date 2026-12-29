import { Injectable } from '@nestjs/common';
import type { OnModuleInit } from '@nestjs/common';
import { InjectRedis } from 'nestjs-bun/redis';
import { attempt } from '../attempt.js';
import type { Note } from '../notes/notes.dto.js';

// A read that overlaps a write can store the old note, so this is also the longest it can stay stale.
const ttlSeconds = 30;
// Postgres accepts a UUID in any case, so every spelling must share one entry.
const key = (ownerId: string, id: string) => `note:${ownerId}:${id.toLowerCase()}`;

/** A Redis outage makes reads slower but does not fail them. */
@Injectable()
export class NoteCache implements OnModuleInit {
  constructor(@InjectRedis() private readonly redis: Bun.RedisClient) {}

  // Without an offline queue, commands and subscriptions fail until the client has connected.
  onModuleInit() { return this.redis.connect(); }

  ping() { return this.redis.ping(); }

  async get(ownerId: string, id: string) {
    const json = await attempt('Cache read', this.redis.get(key(ownerId, id)));
    return json ? JSON.parse(json) as Note : undefined;
  }

  async set(ownerId: string, note: Note) {
    await attempt('Cache write', this.redis.set(key(ownerId, note.id), JSON.stringify(note), 'EX', ttlSeconds));
  }

  async delete(ownerId: string, id: string) {
    await attempt('Cache invalidation', this.redis.del(key(ownerId, id)));
  }
}
