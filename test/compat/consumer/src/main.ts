import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { Controller, Get, Module, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WebSocketGateway } from '@nestjs/websockets';
import { BunAdapter } from 'nestjs-bun';
import { FileInterceptor, type UploadedMultipartFile } from 'nestjs-bun/multipart';
import { inject } from 'nestjs-bun/testing';
import { BunWsAdapter } from 'nestjs-bun/ws';

@Controller()
class Health {
  @Get('health')
  check() { return { ok: true }; }

  @Post('upload')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 64 } }))
  upload(@UploadedFile() file: UploadedMultipartFile) {
    return { name: file.originalname, text: file.buffer?.toString() };
  }
}

@WebSocketGateway({ path: '/events' })
class Events {}

@Module({ controllers: [Health], providers: [Events] })
class AppModule {}

async function main() {
  const app = await NestFactory.create(AppModule, new BunAdapter(), {
    logger: false, abortOnError: false, forceCloseConnections: true,
  });
  app.useWebSocketAdapter(new BunWsAdapter(app));
  try {
    const form = new FormData();
    form.set('file', new File(['hello'], 'test.txt'));
    const upload = await inject(app, new Request('http://localhost/upload', { method: 'POST', body: form }));
    assert.equal(upload.status, 201);
    assert.deepEqual(await upload.json(), { name: 'test.txt', text: 'hello' });

    await app.listen(0, '127.0.0.1');
    const url = await app.getUrl();
    const response = await fetch(url + '/health');
    console.log('status', response.status, await response.text());
    if (response.status !== 200) throw new Error('The packed consumer did not serve /health');
    const socket = new WebSocket(url.replace(/^http/, 'ws') + '/events');
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => { socket.close(); resolve(); };
      socket.onerror = () => reject(new Error('The packed consumer did not upgrade /events'));
    });
    console.log('WebSocket upgraded');
  } finally {
    await app.close();
  }
}

void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
