import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { BunRedisModule } from 'nestjs-bun/redis';
import { BunSqlModule } from 'nestjs-bun/sql';
import { AuthController } from './auth/auth.controller.js';
import { Database } from './bun/database.js';
import { EventsGateway } from './bun/events.gateway.js';
import { NoteCache } from './bun/note-cache.js';
import { Passwords } from './bun/passwords.js';
import { config } from './config.js';
import { HealthController } from './health.controller.js';
import { NotesController } from './notes/notes.controller.js';
import { NotesService } from './notes/notes.service.js';

@Module({
  imports: [
    BunSqlModule.forRoot({ url: config.databaseUrl, max: 10, connection: { statement_timeout: 5_000 } }),
    BunRedisModule.forRoot({
      url: config.redisUrl,
      // By default Bun stops reconnecting after 20 attempts and replays queued commands late.
      options: { maxRetries: 2_147_483_647, enableOfflineQueue: false },
    }),
    JwtModule.register({
      secret: config.jwtSecret,
      signOptions: { algorithm: 'HS256', expiresIn: '1h' },
      verifyOptions: { algorithms: ['HS256'] },
    }),
  ],
  controllers: [AuthController, NotesController, HealthController],
  providers: [NotesService, Database, NoteCache, EventsGateway, Passwords],
})
export class AppModule {}
