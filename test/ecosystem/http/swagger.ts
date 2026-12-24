import { expect, test } from 'bun:test';
import { Controller, Get, Module } from '@nestjs/common';
import { ApiOkResponse, ApiProperty, DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { SwaggerCustomOptions } from '@nestjs/swagger';
import { BunAdapter } from '../../../src/http/index.js';
import { httpApps, listen } from '../../helpers.js';

const { create } = httpApps();

class Cat {
  @ApiProperty({ example: 'Micka' }) name!: string;
}

@Controller('cats')
class Cats {
  @Get(':id')
  @ApiOkResponse({ type: Cat })
  one(): Cat { return { name: 'Micka' }; }
}

@Module({ controllers: [Cats] })
class CatsModule {}

async function serve(options?: SwaggerCustomOptions, prefix?: string) {
  const app = await create(CatsModule, new BunAdapter());
  if (prefix) app.setGlobalPrefix(prefix);
  const document = SwaggerModule.createDocument(app, new DocumentBuilder().setTitle('Kočky API').build());
  SwaggerModule.setup('docs', app, document, options);
  return listen(app);
}

test('JSON and YAML documents', async () => {
  const call = await serve();
  const json = await call('/docs-json');
  expect(json.status).toBe(200);
  expect(json.headers.get('content-type')).toStartWith('application/json');
  const document = await json.json();
  expect(document.info.title).toBe('Kočky API');
  expect(Object.keys(document.paths)).toEqual(['/cats/{id}']);
  expect(document.components.schemas.Cat.properties.name.example).toBe('Micka');
  const yaml = await call('/docs-yaml');
  expect(yaml.status).toBe(200);
  expect(yaml.headers.get('content-type')).toBe('text/yaml;charset=utf-8');
  expect(Bun.YAML.parse(await yaml.text())).toEqual(document);
});

test('UI page, init script and static assets', async () => {
  const call = await serve();
  for (const path of ['/docs', '/docs/']) {
    const page = await call(path);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toStartWith('text/html');
    const scripts = [...(await page.text()).matchAll(/<(?:script|link)[^>]+(?:src|href)="([^"]+)"/g)].map(match => match[1]);
    expect(scripts.length).toBeGreaterThanOrEqual(4);
    // Resolve every asset the way a browser would from this page.
    for (const script of scripts) {
      const asset = new URL(script, 'http://host' + path).pathname;
      const response = await call(asset);
      expect([asset, response.status]).toEqual([asset, 200]);
      expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(100);
    }
  }
  const init = await call('/docs/swagger-ui-init.js');
  expect(init.headers.get('content-type')).toContain('javascript');
  expect(await init.text()).toContain('Kočky API');
  expect((await call('/docs/swagger-ui.css')).headers.get('content-type')).toStartWith('text/css');
  expect((await call('/docs/missing.js')).status).toBe(404);
  expect(await (await call('/cats/1')).json()).toEqual({ name: 'Micka' });
});

test('global prefix, custom document URL and per-request patching', async () => {
  const call = await serve({
    useGlobalPrefix: true, jsonDocumentUrl: 'openapi.json',
    patchDocumentOnRequest: (req, _res, document) => ({
      ...document, servers: [{ url: 'https://' + (req as { headers: Record<string, string> }).headers['x-tenant'] }],
    }),
  }, 'api');
  const json = await call('/api/openapi.json', { headers: { 'x-tenant': 'acme.test' } });
  expect((await json.json()).servers).toEqual([{ url: 'https://acme.test' }]);
  expect((await call('/api/docs')).status).toBe(200);
  expect((await call('/api/docs/swagger-ui-bundle.js')).status).toBe(200);
});
