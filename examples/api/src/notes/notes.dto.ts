import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsNotEmpty, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';

export class NoteInput {
  @ApiProperty({ maxLength: 200 })
  @IsString() @IsNotEmpty() @MaxLength(200)
  title!: string;

  @ApiProperty({ maxLength: 10_000 })
  @IsString() @MaxLength(10_000)
  body!: string;
}

export class PageQuery {
  @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: 100 })
  @Type(() => Number) @IsInt() @Min(1) @Max(100)
  limit = 20;

  @ApiPropertyOptional({ format: 'uuid', description: 'The `next` value of the previous page' })
  @IsOptional() @IsUUID()
  before?: string;
}

export class Note {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() title!: string;
  @ApiProperty() body!: string;
  // A Date from Postgres, a string from the cache. Both serialize to the same JSON.
  @ApiProperty({ type: String, format: 'date-time' }) createdAt!: Date | string;
  @ApiProperty({ type: String, format: 'date-time' }) updatedAt!: Date | string;
}

export class NotePage {
  @ApiProperty({ type: [Note] }) items!: Note[];
  @ApiPropertyOptional({ format: 'uuid', description: 'Pass as `before` to read the next page' }) next?: string;
}

export class Revision {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() title!: string;
  @ApiProperty() body!: string;
  @ApiProperty() replacedAt!: Date;
}
