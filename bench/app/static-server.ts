// Answers with constant bodies of the real sizes, to find how fast the load generator can go.
import type { Kind } from './requests.js';

const sizes = JSON.parse(process.argv[2]!) as Record<Kind, number>;
const bodies = { cached: 'x'.repeat(sizes.cached), list: 'x'.repeat(sizes.list), create: 'x'.repeat(sizes.create) };
const server = Bun.serve({
  port: 0, hostname: '127.0.0.1', development: false,
  fetch(request) {
    if (request.method === 'POST') return new Response(bodies.create, { status: 201 });
    return new Response(request.url.includes('?') ? bodies.list : bodies.cached);
  },
});
console.log(`READY ${server.url.origin}`);
