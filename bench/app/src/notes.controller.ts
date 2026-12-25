import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { AuthGuard, UserId } from './auth.guard.js';
import { CommentInput, PageQuery } from './notes.dto.js';
import { NotesService } from './notes.service.js';

@UseGuards(AuthGuard)
@Controller('notes')
export class NotesController {
  constructor(private readonly notes: NotesService) {}

  @Get()
  list(@UserId() userId: string, @Query() page: PageQuery) {
    return this.notes.list(userId, page);
  }

  @Get(':id')
  find(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.notes.find(userId, id);
  }

  @Post(':id/comments')
  comment(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string, @Body() { body }: CommentInput) {
    return this.notes.comment(userId, id, body);
  }
}
