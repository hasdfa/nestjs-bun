import { Injectable } from '@nestjs/common';
import { InjectSql } from 'nestjs-bun/sql';
import type { Note, NoteInput, Revision } from '../notes/notes.dto.js';

const lastId = 'ffffffff-ffff-ffff-ffff-ffffffffffff';

@Injectable()
export class Database {
  constructor(@InjectSql() private readonly sql: Bun.SQL) {}

  async ping() {
    await this.sql`select 1`;
    return true;
  }

  /** Returns undefined when the email is already registered. */
  async createUser(email: string, passwordHash: string) {
    const [user] = await this.sql<{ id: string }[]>`
      insert into users (email, password_hash) values (${email}, ${passwordHash})
      on conflict (email) do nothing returning id`;
    return user;
  }

  async findUser(email: string) {
    const [user] = await this.sql<{ id: string; passwordHash: string }[]>`
      select id, password_hash as "passwordHash" from users where email = ${email}`;
    return user;
  }

  async listNotes(ownerId: string, limit: number, before = lastId) {
    return await this.sql<Note[]>`
      select id, title, body, created_at as "createdAt", updated_at as "updatedAt" from notes
      where owner_id = ${ownerId} and id < ${before} order by id desc limit ${limit}`;
  }

  async findNote(ownerId: string, id: string) {
    const [note] = await this.sql<Note[]>`
      select id, title, body, created_at as "createdAt", updated_at as "updatedAt" from notes
      where id = ${id} and owner_id = ${ownerId}`;
    return note;
  }

  async createNote(ownerId: string, { title, body }: NoteInput) {
    const [note] = await this.sql<[Note]>`
      insert into notes (owner_id, title, body) values (${ownerId}, ${title}, ${body})
      returning id, title, body, created_at as "createdAt", updated_at as "updatedAt"`;
    return note;
  }

  /** Stores the previous text as a revision in the same transaction. */
  replaceNote(ownerId: string, id: string, { title, body }: NoteInput) {
    return this.sql.begin(async tx => {
      const saved = await tx`
        insert into note_revisions (note_id, title, body)
        select id, title, body from notes where id = ${id} and owner_id = ${ownerId} for update
        returning id`;
      if (!saved.length) return;
      const [note] = await tx<[Note]>`
        update notes set title = ${title}, body = ${body}, updated_at = now() where id = ${id}
        returning id, title, body, created_at as "createdAt", updated_at as "updatedAt"`;
      return note;
    });
  }

  async deleteNote(ownerId: string, id: string) {
    const deleted = await this.sql`delete from notes where id = ${id} and owner_id = ${ownerId} returning id`;
    return deleted.length > 0;
  }

  async listRevisions(ownerId: string, noteId: string, limit: number) {
    return await this.sql<Revision[]>`
      select r.id, r.title, r.body, r.replaced_at as "replacedAt"
      from note_revisions r join notes n on n.id = r.note_id
      where n.id = ${noteId} and n.owner_id = ${ownerId} order by r.id desc limit ${limit}`;
  }
}
