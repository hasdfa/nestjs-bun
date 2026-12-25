import { Injectable, NotFoundException } from '@nestjs/common';
import type { Note, NoteComment, NoteDetail, PageQuery } from './notes.dto.js';
import { Cache, Database } from './store.js';

const lastId = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
const ttlSeconds = 60;
const cacheKey = (ownerId: string, id: string) => `note:${ownerId}:${id}`;

const listSql = `
  select id, title, body, created_at as "createdAt", updated_at as "updatedAt" from notes
  where owner_id = $1 and id < $2 order by id desc limit $3`;
const findSql = `
  select id, title, body, created_at as "createdAt", updated_at as "updatedAt",
    (select c.body from comments c where c.note_id = n.id order by c.id desc limit 1) as "latestComment"
  from notes n where id = $1 and owner_id = $2`;
const commentSql = `
  insert into comments (note_id, body) select id, $3 from notes where id = $1 and owner_id = $2
  returning id, note_id as "noteId", body, created_at as "createdAt"`;

/** A cache error fails the request, so that it invalidates the run instead of changing the workload. */
@Injectable()
export class NotesService {
  constructor(private readonly database: Database, private readonly cache: Cache) {}

  async list(ownerId: string, { limit, before = lastId }: PageQuery) {
    const items = await this.database.query<Note>('list', listSql, [ownerId, before, limit]);
    return { items, next: items.length === limit ? items.at(-1)?.id : undefined };
  }

  async find(ownerId: string, id: string) {
    const key = cacheKey(ownerId, id);
    const cached = await this.cache.get(key);
    if (cached) return JSON.parse(cached) as NoteDetail;
    const [note] = await this.database.query<NoteDetail>('find', findSql, [id, ownerId]);
    if (!note) throw new NotFoundException();
    await this.cache.set(key, JSON.stringify(note), ttlSeconds);
    return note;
  }

  async comment(ownerId: string, id: string, body: string) {
    const [comment] = await this.database.query<NoteComment>('comment', commentSql, [id, ownerId, body]);
    if (!comment) throw new NotFoundException();
    await this.cache.delete(cacheKey(ownerId, id));
    return comment;
  }
}
