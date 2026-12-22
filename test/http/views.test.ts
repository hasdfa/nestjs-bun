import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Controller, Get, Header, HttpCode, Module, Render } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ejs from 'ejs';
import hbs from 'hbs';
import pug from 'pug';
import { BunAdapter } from '../../src/http/index.js';
import type { BunViewOptions, ExpressViewEngine } from '../../src/http/index.js';
import { setViewEngineLoaderForTest, Views } from '../../src/http/views.js';
import { httpApps, listen } from '../helpers.js';

const { create } = httpApps();
let directory: string;
let root: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'nestjs-bun-views-'));
  root = join(directory, 'views');
  await mkdir(root);
});

afterEach(async () => {
  ejs.clearCache();
  await rm(directory, { recursive: true, force: true });
});

async function template(name: string, text: string, dir = root) {
  const file = join(dir, name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
  return file;
}

const model = { title: '<Home>', settings: { views: 'handler' } };

@Controller()
class Pages {
  @Get('plain') plain() { return 'plain'; }
  @Get() @Render('index') index() { return model; }
  @Get('empty') @Render('index') empty() { return 'ignored'; }
  @Get('created') @HttpCode(201) @Render('index') created() {}
  @Get('header') @Header('content-type', 'text/plain') @Render('index') header() {}
  @Get('no-content') @HttpCode(204) @Render('index') noContent() {}
  @Get('no-layout') @Render('index') noLayout() { return { title: '<Home>', layout: false }; }
  @Get('users') @Render('users') users() {}
  @Get('users-slash') @Render('users/') usersSlash() {}
  @Get('explicit') @Render('index.ejs') explicit() {}
  @Get('escape') @Render('../secret') escape() {}
  @Get('absolute') @Render('/etc/hosts') absolute() {}
  @Get('missing') @Render('missing') missing() {}
}

@Module({ controllers: [Pages] })
class PagesModule {}

test('an unconfigured app serves plain routes and explains why rendering failed', async () => {
  const call = await listen(await create(PagesModule));
  const plain = await call('/plain');
  expect(plain.status).toBe(200);
  expect(await plain.text()).toBe('plain');
  const response = await call('/');
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({ message: expect.stringContaining('No view engine is configured') });
});

test('renders EJS with escaping and a relative include', async () => {
  await template('index.ejs', '<h1><%= title %></h1><%- include("part") %>');
  await template('part.ejs', '<p>Part</p>');
  const adapter = new BunAdapter().setViewEngine({ engine: { ejs }, root });
  const call = await listen(await create(PagesModule, adapter));
  const response = await call('/');
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
  expect(await response.text()).toBe('<h1>&lt;Home&gt;</h1><p>Part</p>');
});

test('loads a string engine on first render', async () => {
  await template('index.ejs', '<%= title %>');
  const adapter = new BunAdapter().setBaseViewsDir(root).setViewEngine('ejs');
  const call = await listen(await create(PagesModule, adapter));
  expect(await (await call('/')).text()).toBe('&lt;Home&gt;');
});

test('logs a package-specific error for a missing string engine', async () => {
  const name = 'nestjs-bun-test-missing-view-engine';
  const adapter = new BunAdapter().setViewEngine(name);
  const errors: unknown[] = [];
  const call = await listen(await create(PagesModule, adapter, {
    logger: { log() {}, warn() {}, error(error: unknown) { errors.push(error); } },
  }));
  const response = await call('/');
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({ message: 'Internal server error' });
  expect(errors.map(String)).toEqual([expect.stringContaining(`Cannot load the "${name}" view engine`)]);
});

test('renders Pug through its Express entry point', async () => {
  await template('index.pug', 'h1= title');
  const adapter = new BunAdapter().setViewEngine({ engine: { pug }, root });
  const call = await listen(await create(PagesModule, adapter));
  expect(await (await call('/')).text()).toBe('<h1>&lt;Home&gt;</h1>');
});

test('hbs finds its layout through settings.views and accepts layout controls', async () => {
  await template('index.hbs', '<h1>{{title}}</h1>');
  await template('layout.hbs', '<main>{{{body}}}</main>');
  const adapter = new BunAdapter().setViewEngine({ engine: { hbs }, root });
  const call = await listen(await create(PagesModule, adapter));
  expect(await (await call('/')).text()).toBe('<main><h1>&lt;Home&gt;</h1></main>');
  expect(await (await call('/no-layout')).text()).toBe('<h1>&lt;Home&gt;</h1>');
});

test('passes the absolute file, merged data and protected settings to a function engine', async () => {
  const file = await template('index.html', '');
  const options = { option: 'engine', title: 'engine' };
  const engine: ExpressViewEngine = (path, data, callback) => {
    expect(path).toBe(file);
    expect(data).toMatchObject({
      option: 'engine', fallback: 'default', site: 'local', title: model.title, cache: false,
      settings: { views: root, 'view engine': 'html', 'view options': options, 'view cache': false },
    });
    data.title = 'changed by engine';
    callback(null, 'rendered');
  };
  const adapter = new BunAdapter().setLocal('site', 'local').setLocal('title', 'local')
    .setViewEngine({
      engine: { custom: engine }, templates: root, viewExt: 'html', options, production: false,
      defaultContext: { fallback: 'default', site: 'default', title: 'default' },
    });
  const call = await listen(await create(PagesModule, adapter));
  expect(await (await call('/')).text()).toBe('rendered');
  expect(model.title).toBe('<Home>');
});

const engineResults: [string, ExpressViewEngine][] = [
  ['a string', () => 'rendered'],
  ['a promise', async () => 'rendered'],
  ['a callback', (_path, _data, callback) => setTimeout(() => callback(null, 'rendered'), 0)],
];

for (const [result, engine] of engineResults) {
  test(`accepts ${result} from an engine`, async () => {
    await template('index.html', '');
    const adapter = new BunAdapter().setViewEngine({ engine: { html: engine }, root });
    const call = await listen(await create(PagesModule, adapter));
    expect(await (await call('/')).text()).toBe('rendered');
  });
}

test('forwards a callback failure to the Nest exception filter', async () => {
  await template('index.html', '');
  const engine: ExpressViewEngine = (_path, _data, callback) => callback(new Error('engine failed'));
  const adapter = new BunAdapter().setViewEngine({ engine: { html: engine }, root });
  const call = await listen(await create(PagesModule, adapter));
  expect((await call('/')).status).toBe(500);
});

test('looks up explicit extensions and index files across roots and rejects paths outside lookup rules', async () => {
  const shared = join(directory, 'shared');
  const absolute = await template('index.ejs', 'primary');
  await template('index.ejs', 'secondary', shared);
  await template('users/index.ejs', 'users index');
  await template('users.ejs', 'direct view', shared);
  await template('secret.ejs', 'outside', directory);

  @Controller()
  class AbsoluteView {
    @Get('absolute-inside') @Render(absolute) index() {}
  }
  @Module({ imports: [PagesModule], controllers: [AbsoluteView] })
  class LookupModule {}

  const adapter = new BunAdapter().setViewEngine({ engine: { ejs }, root: [root, shared], production: false });
  const call = await listen(await create(LookupModule, adapter));
  expect(await (await call('/explicit')).text()).toBe('primary');
  expect(await (await call('/users')).text()).toBe('direct view');
  await rm(join(shared, 'users.ejs'));
  for (const path of ['/users', '/users-slash']) {
    expect(await (await call(path)).text()).toBe('users index');
  }
  for (const path of ['/escape', '/absolute', '/absolute-inside', '/missing']) {
    expect((await call(path)).status).toBe(500);
  }
});

test('preserves Nest status and content type and lets the response wrapper suppress bodies', async () => {
  await template('index.html', '');
  const engine: ExpressViewEngine = (_path, data) => {
    expect(data).not.toHaveProperty('0');
    return 'rendered';
  };
  const adapter = new BunAdapter().setViewEngine({ engine: { html: engine }, root });
  const call = await listen(await create(PagesModule, adapter));

  const created = await call('/created');
  expect(created.status).toBe(201);
  expect(await created.text()).toBe('rendered');
  expect((await call('/header')).headers.get('content-type')).toBe('text/plain');
  expect(await (await call('/empty')).text()).toBe('rendered');

  const head = await call('/', { method: 'HEAD' });
  expect(head.status).toBe(200);
  expect(head.headers.get('content-type')).toBe('text/html; charset=utf-8');
  expect(await head.text()).toBe('');
  const noContent = await call('/no-content');
  expect(noContent.status).toBe(204);
  expect(await noContent.text()).toBe('');
});

for (const production of [true, false]) {
  test(`respects the engine cache setting with production=${production}`, async () => {
    await template('index.ejs', 'before');
    const adapter = new BunAdapter().setViewEngine({ engine: { ejs }, root, production });
    const call = await listen(await create(PagesModule, adapter));
    expect(await (await call('/')).text()).toBe('before');
    await template('index.ejs', 'after');
    expect(await (await call('/')).text()).toBe(production ? 'before' : 'after');
  });
}

test('invalid engine configuration does not configure the adapter', async () => {
  const adapter = new BunAdapter();
  expect(() => adapter.setViewEngine({ engine: { x: {} } })).toThrow(TypeError);
  const call = await listen(await create(PagesModule, adapter));
  const response = await call('/');
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({ message: expect.stringContaining('No view engine is configured') });
});

test('Nest app methods forward view setup to the adapter', async () => {
  await template('index.ejs', '<%= site %>');
  const adapter = new BunAdapter();
  const app = await create(PagesModule, adapter) as INestApplication & {
    setViewEngine(engine: string | BunViewOptions): INestApplication;
    setBaseViewsDir(dir: string): INestApplication;
    setLocal(key: string, value: unknown): BunAdapter;
  };

  expect(app.setViewEngine('ejs').getUrl).toBeFunction();
  expect(app.setBaseViewsDir(root).getUrl).toBeFunction();
  expect(app.setLocal('site', 'Docs')).toBe(adapter);
  const call = await listen(app);
  expect(await (await call('/')).text()).toBe('Docs');
});

test('passes EJS compiler options through a wrapper with the configured roots and cache', async () => {
  const shared = join(directory, 'shared');
  await template('index.ejs', '<?= 1 + 1 ?>');
  await template('part.ejs', 'first', shared);
  const adapter = new BunAdapter().setViewEngine({
    engine: { ejs }, root: [root, shared], options: { delimiter: '?' }, production: false,
  });
  const call = await listen(await create(PagesModule, adapter));
  expect(await (await call('/')).text()).toBe('<?= 1 + 1 ?>');

  await template('index.ejs', '<?= 1 + 1 ?>|<?- include("part") ?>');
  adapter.setViewEngine({
    engine: { ejs: (file, data, cb) => ejs.renderFile(file, data, {
      delimiter: '?', views: data.settings.views, cache: data.settings['view cache'],
    }, cb) },
    root: [root, shared],
    production: true,
  });
  expect(await (await call('/')).text()).toBe('2|first');
  await template('part.ejs', 'second', shared);
  expect(await (await call('/')).text()).toBe('2|first');
});

test('an in-flight render cannot repopulate the cache after an engine change', async () => {
  await template('index.html', '');
  const views = new Views();
  views.setRoots(root);
  views.setEngine({
    engine: { html: (_path, _data, callback) => setTimeout(() => callback(null, 'A'), 0) },
    production: true,
  });

  const first = views.render('index', {});
  views.setEngine({ engine: { html: () => 'B' }, production: true });
  expect(await first).toBe('A');
  expect(await views.render('index', {})).toBe('B');
});

test('a late import failure cannot clear the new engine', async () => {
  await template('index.html', '');
  const views = new Views();
  views.setRoots(root);
  const pending = Promise.withResolvers<ExpressViewEngine>();
  setViewEngineLoaderForTest(() => pending.promise);
  try {
    views.setEngine('old-engine');
    const first = views.render('index', {});
    views.setEngine({ engine: { html: () => 'B' } });
    pending.reject(new Error('old engine failed'));
    await expect(first).rejects.toThrow('old engine failed');
    expect(await views.render('index', {})).toBe('B');
  } finally {
    setViewEngineLoaderForTest();
  }
});

test('retries a failed import on the first render after a root change', async () => {
  const shared = join(directory, 'shared');
  const file = await template('index.html', '', shared);
  const views = new Views();
  const pending = Promise.withResolvers<ExpressViewEngine>();
  let attempts = 0;
  setViewEngineLoaderForTest(async () => ++attempts === 1 ? pending.promise : path => path);
  try {
    views.setRoots(root);
    views.setEngine('html');
    const first = views.render('index', {});
    views.setRoots(shared);
    pending.reject(new Error('temporary import failure'));
    await expect(first).rejects.toThrow('temporary import failure');
    expect(await views.render('index', {})).toBe(file);
    expect(await views.render('index', {})).toBe(file);
    expect(attempts).toBe(2);
  } finally {
    setViewEngineLoaderForTest();
  }
});
