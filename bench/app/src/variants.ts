export const variants = {
  'node-express': { runtime: 'node', adapter: 'express', drivers: 'node' },
  'node-fastify': { runtime: 'node', adapter: 'fastify', drivers: 'node' },
  'bun-express': { runtime: 'bun', adapter: 'express', drivers: 'node' },
  'nestjs-bun': { runtime: 'bun', adapter: 'nestjs-bun', drivers: 'node' },
  'nestjs-bun-native': { runtime: 'bun', adapter: 'nestjs-bun', drivers: 'bun' },
} as const;

export type Variant = keyof typeof variants;
export const variantNames = Object.keys(variants) as Variant[];
