import { stat } from 'node:fs/promises';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { inside } from './static.js';

export interface ViewSettings {
  views: string | string[];
  'view engine': string;
  'view options': Record<string, unknown>;
  'view cache': boolean;
}

export type ViewData = Record<string, unknown> & { settings: ViewSettings };

export type ExpressViewEngine = (path: string, data: ViewData, callback: (error: unknown, html?: string | null) => void) => unknown;

interface EngineModule {
  __express?: ExpressViewEngine;
  renderFile?: ExpressViewEngine;
}

export interface BunViewOptions {
  engine: Record<string, ExpressViewEngine | EngineModule>;
  root?: string | string[];
  templates?: string | string[];
  viewExt?: string;
  defaultContext?: Record<string, unknown>;
  options?: Record<string, unknown>;
  production?: boolean;
}

type Render = (data: Record<string, unknown>) => Promise<string>;

interface State {
  name?: string;
  load: { engine?: Promise<ExpressViewEngine> };
  roots: string[];
  ext?: string;
  defaultContext: Record<string, unknown>;
  options: Record<string, unknown>;
  production: boolean;
  cache: Map<string, Render>;
}

export class Views {
  private state: State;
  private readonly locals: Record<string, unknown> = Object.create(null);

  constructor(private readonly production = process.env.NODE_ENV === 'production') {
    this.state = {
      load: {}, roots: [resolve('views')], defaultContext: {}, options: {},
      production, cache: new Map(),
    };
  }

  get configured() { return this.state.name !== undefined; }

  setEngine(config: string | BunViewOptions) {
    if (typeof config === 'string') {
      this.state = { ...this.state, name: config, ext: undefined, load: {}, cache: new Map() };
      return;
    }
    const entry = Object.entries(config?.engine ?? {})[0];
    if (!entry?.[0]) throw new TypeError('setViewEngine() requires an engine, e.g. { engine: { ejs } }');
    const [name, module] = entry;
    const engine = pick(name, module);
    const root = config.root ?? config.templates;
    this.state = {
      name, load: { engine: Promise.resolve(engine) },
      roots: root === undefined ? this.state.roots : toRoots(root),
      ext: config.viewExt, defaultContext: config.defaultContext ?? {}, options: config.options ?? {},
      production: config.production ?? this.production, cache: new Map(),
    };
  }

  setRoots(path: string | string[]) {
    // Root changes invalidate resolved files and share the in-flight engine import.
    this.state = { ...this.state, roots: toRoots(path), cache: new Map() };
  }

  setLocal(key: string, value: unknown) { this.locals[key] = value; }

  async render(view: string, data: object) {
    const state = this.state;
    let render = state.cache.get(view);
    if (!render) {
      render = await compile(state, view);
      if (state.production) state.cache.set(view, render);
    }
    return render({ ...state.defaultContext, ...this.locals, ...data });
  }
}

function toRoots(path: string | string[]) {
  return (typeof path === 'string' ? [path] : path).map(root => resolve(root));
}

async function compile(state: State, view: string): Promise<Render> {
  const name = state.name;
  if (name === undefined) throw new Error('No view engine is configured');
  const loading = state.load.engine ??= load(name);
  const engine = await loading.catch(error => {
    if (state.load.engine === loading) state.load.engine = undefined;
    throw error;
  });
  const ext = state.ext ?? name;
  const file = await lookup(state.roots, view, ext);
  const settings: ViewSettings = {
    views: state.roots.length === 1 ? state.roots[0] : state.roots,
    'view engine': ext, 'view options': state.options, 'view cache': state.production,
  };
  // Pass settings last so handler data cannot override the engine's settings.
  return data => call(engine, file, { ...state.options, ...data, cache: state.production, settings });
}

function call(engine: ExpressViewEngine, file: string, data: ViewData) {
  return new Promise<string>((resolveHtml, reject) => {
    const result = engine(file, data, (error, html) => error ? reject(error) : resolveHtml(html ?? ''));
    if (typeof result === 'string') resolveHtml(result);
    else void Promise.resolve(result).then(html => {
      if (typeof html === 'string') resolveHtml(html);
    }, reject);
  });
}

async function lookup(roots: string[], view: string, ext: string) {
  if (!isAbsolute(view)) {
    const explicit = extname(view);
    const suffix = explicit || `.${ext}`;
    const name = explicit ? view : view + suffix;
    const index = join(name.slice(0, -suffix.length), `index${suffix}`);

    for (const candidate of [name, index]) {
      for (const root of roots) {
        const file = resolve(root, candidate);
        if (inside(root, file) && await stat(file).then(info => info.isFile(), () => false)) return file;
      }
    }
  }
  const dirs = roots.map(root => `"${root}"`).join(', ');
  throw new Error(`Failed to lookup view "${view}" in views ${roots.length === 1 ? 'directory' : 'directories'} ${dirs}`);
}

function pick(name: string, candidate: unknown): ExpressViewEngine {
  if (typeof candidate === 'function') return candidate as ExpressViewEngine;
  const module = candidate as EngineModule | undefined;
  if (typeof module?.__express === 'function') return module.__express.bind(module);
  if (typeof module?.renderFile === 'function') return module.renderFile.bind(module);
  throw new TypeError(`View engine "${name}" is not a function and exposes neither __express() nor renderFile()`);
}

async function importEngine(name: string) {
  let module: { default?: unknown };
  try {
    module = await import(name);
  } catch (cause) {
    throw new Error(`Cannot load the "${name}" view engine; install it with "bun add ${name}" or pass it as setViewEngine({ engine: { ${name} } })`, { cause });
  }
  return pick(name, module.default ?? module);
}

let load = importEngine;

// Bun caches failed resolutions, so retry tests need a loader with transient failures.
export function setViewEngineLoaderForTest(loader = importEngine) {
  load = loader;
}
