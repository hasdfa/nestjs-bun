import { Type } from 'class-transformer';
import { IsInt, IsNotEmpty, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';

export class CommentInput {
  @IsString() @IsNotEmpty() @MaxLength(1_000)
  body!: string;
}

export class PageQuery {
  @Type(() => Number) @IsInt() @Min(1) @Max(100)
  limit = 20;

  @IsOptional() @IsUUID()
  before?: string;
}

// Dates come from Postgres and strings from the cache. Both serialize to the same JSON.
export type Note = { id: string; title: string; body: string; createdAt: Date | string; updatedAt: Date | string };
export type NoteDetail = Note & { latestComment: string | null };
export type NoteComment = { id: string; noteId: string; body: string; createdAt: Date };
