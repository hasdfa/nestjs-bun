import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AuthGuard, UserId } from '../auth/auth.guard.js';
import { Note, NoteInput, NotePage, PageQuery, Revision } from './notes.dto.js';
import { NotesService } from './notes.service.js';

@ApiTags('notes')
@ApiBearerAuth()
@UseGuards(AuthGuard)
@Controller('notes')
export class NotesController {
  constructor(private readonly notes: NotesService) {}

  @Get()
  list(@UserId() userId: string, @Query() page: PageQuery): Promise<NotePage> {
    return this.notes.list(userId, page);
  }

  @Post()
  create(@UserId() userId: string, @Body() input: NoteInput): Promise<Note> {
    return this.notes.create(userId, input);
  }

  @Get(':id')
  find(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string): Promise<Note> {
    return this.notes.find(userId, id);
  }

  @Put(':id')
  replace(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string, @Body() input: NoteInput): Promise<Note> {
    return this.notes.replace(userId, id, input);
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string): Promise<void> {
    return this.notes.remove(userId, id);
  }

  /** The 20 most recent earlier versions. */
  @Get(':id/revisions')
  revisions(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string): Promise<Revision[]> {
    return this.notes.revisions(userId, id);
  }
}
