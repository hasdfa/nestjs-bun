import { Injectable, NotFoundException } from '@nestjs/common';
import { Database } from '../bun/database.js';
import { EventsGateway } from '../bun/events.gateway.js';
import { NoteCache } from '../bun/note-cache.js';
import type { NoteInput, NotePage, PageQuery } from './notes.dto.js';

@Injectable()
export class NotesService {
  constructor(
    private readonly database: Database,
    private readonly cache: NoteCache,
    private readonly events: EventsGateway,
  ) {}

  async list(ownerId: string, { limit, before }: PageQuery): Promise<NotePage> {
    const items = await this.database.listNotes(ownerId, limit, before);
    return { items, next: items.length === limit ? items.at(-1)?.id : undefined };
  }

  async find(ownerId: string, id: string) {
    const cached = await this.cache.get(ownerId, id);
    if (cached) return cached;
    const note = await this.database.findNote(ownerId, id);
    if (!note) throw new NotFoundException();
    await this.cache.set(ownerId, note);
    return note;
  }

  async create(ownerId: string, input: NoteInput) {
    const note = await this.database.createNote(ownerId, input);
    await this.events.publish(ownerId, { event: 'note.created', data: note });
    return note;
  }

  async replace(ownerId: string, id: string, input: NoteInput) {
    const note = await this.database.replaceNote(ownerId, id, input);
    if (!note) throw new NotFoundException();
    await this.cache.delete(ownerId, id);
    await this.events.publish(ownerId, { event: 'note.replaced', data: note });
    return note;
  }

  async remove(ownerId: string, id: string) {
    if (!await this.database.deleteNote(ownerId, id)) throw new NotFoundException();
    await this.cache.delete(ownerId, id);
    await this.events.publish(ownerId, { event: 'note.deleted', data: { id } });
  }

  async revisions(ownerId: string, id: string) {
    await this.find(ownerId, id);
    return this.database.listRevisions(ownerId, id, 20);
  }
}
