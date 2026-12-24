import { connect } from 'node:net';

export function cookieHeader(response: Response) {
  return response.headers.getSetCookie().map(cookie => cookie.split(';')[0]).join('; ');
}

// A raw socket shows when bytes arrive and can disconnect at a chosen moment.
export async function open(url: string, path: string, headers: Record<string, string> = {}) {
  const { hostname, port } = new URL(url);
  const socket = connect(Number(port), hostname);
  await new Promise<void>((resolve, reject) => socket.once('connect', resolve).once('error', reject));
  let received = '';
  socket.on('data', chunk => { received += chunk.toString('latin1'); }).on('error', () => {});
  const fields = Object.entries({ host: hostname, ...headers }).map(([name, value]) => `${name}: ${value}\r\n`).join('');
  socket.write(`GET ${path} HTTP/1.1\r\n${fields}\r\n`);
  return { received: () => received, disconnect: () => socket.destroy() };
}

export async function until(condition: () => unknown, timeout = 2000) {
  const deadline = performance.now() + timeout;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error('Condition not met within ' + timeout + ' ms');
    await Bun.sleep(5);
  }
}
