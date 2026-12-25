import 'reflect-metadata';
import { Module, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { AbstractHttpAdapter } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { NotesController } from './notes.controller.js';
import { NotesService } from './notes.service.js';
import { env } from './store.js';
import { variants } from './variants.js';
import type { Variant } from './variants.js';

const { adapter: adapterName, drivers } = variants[process.argv[2] as Variant];

async function createAdapter(): Promise<AbstractHttpAdapter> {
  if (adapterName === 'nestjs-bun') return new (await import('nestjs-bun')).BunAdapter();
  if (adapterName === 'fastify') return new (await import('@nestjs/platform-fastify')).FastifyAdapter();
  const adapter = new (await import('@nestjs/platform-express')).ExpressAdapter();
  // The other platforms send neither header, and hashing every body for an ETag costs CPU.
  adapter.set('etag', false);
  adapter.disable('x-powered-by');
  return adapter;
}

const Drivers = drivers === 'bun'
  ? (await import('./bun-drivers.js')).BunDrivers
  : (await import('./node-drivers.js')).NodeDrivers;

@Module({
  imports: [
    Drivers,
    JwtModule.register({ secret: env('JWT_SECRET'), verifyOptions: { algorithms: ['HS256'] } }),
  ],
  controllers: [NotesController],
  providers: [NotesService],
})
class AppModule {}

const app = await NestFactory.create(AppModule, await createAdapter(), { logger: ['error', 'warn'] });
app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
await app.listen(0, '127.0.0.1');
console.log(`READY ${await app.getUrl()}`);
