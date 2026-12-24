import 'reflect-metadata';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { BunAdapter } from 'nestjs-bun';
import { BunWsAdapter } from 'nestjs-bun/ws';
import { AppModule } from './app.module.js';
import { authorizeSocket } from './bun/events.gateway.js';
import { config } from './config.js';

const adapter = new BunAdapter({ drainTimeoutMs: 6_000, serve: { maxRequestBodySize: 128 * 1024 } });
const app = await NestFactory.create(AppModule, adapter);
app.enableCors({ origin: config.allowedOrigins });
app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
app.useWebSocketAdapter(new BunWsAdapter(app, {
  authorize: authorizeSocket(app.get(JwtService), config.allowedOrigins),
  maxPayloadLength: 1024,
}));

const openApi = new DocumentBuilder().setTitle('Notes API').addBearerAuth().build();
SwaggerModule.setup('docs', app, SwaggerModule.createDocument(app, openApi));

async function stop() {
  // Docker kills the process 10 seconds after SIGTERM, and waiting for handlers has no limit of its own.
  setTimeout(() => {
    Logger.error('Shutdown timed out');
    process.exit(1);
  }, 9_000).unref();
  adapter.beginDrain();
  // Requests must finish before app.close() disconnects Postgres and Redis.
  await Promise.all([adapter.waitForDispatches(), adapter.close()]);
  await app.close();
}

let stopping: Promise<void> | undefined;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    stopping ??= stop().then(() => process.exit(0), error => {
      Logger.error(error);
      process.exit(1);
    });
  });
}

await app.listen(config.port, config.host);
Logger.log(`Listening on ${await app.getUrl()}`);
