export function requireBun(feature: string) {
  if (typeof Bun === 'undefined') {
    throw new Error(`${feature} requires the Bun runtime (>= 1.4.3) and cannot run on Node.js. Use @nestjs/platform-express or @nestjs/platform-fastify on Node; nestjs-bun's Redis transport is wire-compatible with Transport.REDIS.`);
  }
}
