import { afterAll, expect, test } from 'bun:test';
import { Controller, Get, Module } from '@nestjs/common';
import { ConfigModule, ConfigService, registerAs } from '@nestjs/config';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { httpApps, listen } from '../../helpers.js';

const { create } = httpApps();
const directory = await mkdtemp(join(tmpdir(), 'nestjs-bun-config-'));
afterAll(() => rm(directory, { recursive: true, force: true }));
const envFilePath = join(directory, 'app.env');
await Bun.write(envFilePath, 'ECOSYSTEM_HOST=127.0.0.1\nECOSYSTEM_URL=http://${ECOSYSTEM_HOST}/\nECOSYSTEM_LIMIT=5\n');

const limits = registerAs('limits', () => ({ requests: Number(process.env.ECOSYSTEM_LIMIT) }));

@Controller()
class Settings {
  constructor(private readonly config: ConfigService) {}

  @Get()
  get() { return { url: this.config.get('ECOSYSTEM_URL'), requests: this.config.getOrThrow('limits.requests') }; }

  @Get('missing')
  missing() { return this.config.getOrThrow('ECOSYSTEM_MISSING'); }
}

test('env files, variable expansion and namespaces reach a controller', async () => {
  @Module({ imports: [ConfigModule.forRoot({ envFilePath, expandVariables: true, load: [limits] })], controllers: [Settings] })
  class ConfiguredModule {}
  const app = await create(ConfiguredModule);
  expect(app.get(ConfigService).get('ECOSYSTEM_HOST')).toBe('127.0.0.1');
  const call = await listen(app);
  expect(await (await call('/')).json()).toEqual({ url: 'http://127.0.0.1/', requests: 5 });
  expect((await call('/missing')).status).toBe(500);
});

test('failed validation stops the application from starting', async () => {
  const start = async () => {
    @Module({ imports: [ConfigModule.forRoot({
      envFilePath,
      validate(env) {
        if (!env.ECOSYSTEM_REQUIRED) throw new Error('ECOSYSTEM_REQUIRED is not set');
        return env;
      },
    })] })
    class InvalidModule {}
    return create(InvalidModule);
  };
  await expect(start()).rejects.toThrow('ECOSYSTEM_REQUIRED is not set');
});

test('Bun loads .env itself, so it overrides a custom envFilePath unless --no-env-file is set', async () => {
  await Bun.write(join(directory, '.env'), 'ECOSYSTEM_SOURCE=dotenv\n');
  await Bun.write(join(directory, 'custom.env'), 'ECOSYSTEM_SOURCE=custom\n');
  const script = `
    import 'reflect-metadata';
    import { ConfigModule, ConfigService } from '@nestjs/config';
    import { NestFactory } from '@nestjs/core';
    const app = await NestFactory.createApplicationContext(ConfigModule.forRoot({ envFilePath: 'custom.env' }), { logger: false });
    console.log(app.get(ConfigService).get('ECOSYSTEM_SOURCE'));
  `;
  const entry = join(import.meta.dir, `config-entry-${process.pid}.ts`);
  await Bun.write(entry, script);
  try {
    const { ECOSYSTEM_SOURCE: _, ...env } = process.env;
    const run = (...flags: string[]) => {
      const child = Bun.spawnSync([process.execPath, ...flags, entry], { cwd: directory, env });
      expect(child.stderr.toString()).toBe('');
      return child.stdout.toString().trim();
    };
    expect(run()).toBe('dotenv');
    expect(run('--no-env-file')).toBe('custom');
  } finally {
    await rm(entry);
  }
});
