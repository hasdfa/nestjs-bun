import { expect, test } from 'bun:test';
import { Inject, Injectable, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

@Injectable()
class Dependency {}

@Injectable()
class Service {
  @Inject(Dependency)
  byProperty!: Dependency;

  constructor(readonly byConstructor: Dependency) {}
}

@Module({ providers: [Dependency, Service] })
class AppModule {}

test('Bun emits metadata for Nest constructor and property injection', async () => {
  const context = await NestFactory.createApplicationContext(AppModule, { logger: false });
  try {
    const service = context.get(Service);
    expect(service.byConstructor).toBe(context.get(Dependency));
    expect(service.byProperty).toBe(service.byConstructor);
  } finally {
    await context.close();
  }
});
