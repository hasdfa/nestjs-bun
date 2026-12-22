import type { RedisOptions } from 'bun';
import { requireBun } from '../internal/runtime.js';
import type { BunRedisConnectionOptions } from './index.js';
import { redisTcpSchemes } from './url.js';

export interface BunRedisSentinelOptions {
  /** Master name configured in Sentinel. */
  name: string;
  /** Sentinel URLs in discovery order, each with its own credentials and TLS scheme. */
  sentinels: string[];
  /** Sentinel connection options. connectionTimeout bounds each attempt and defaults to 2000 ms. */
  options?: RedisOptions;
}

const closed = () => new Error('Redis Sentinel discovery closed');

export function masterUrl(template: string, host: string, port: string) {
  const url = new URL(template);
  const hostname = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
  if (!hostname || !/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('Invalid Redis Sentinel master address');
  }
  // URL setters can silently ignore malformed input.
  const address = new URL('http://' + hostname);
  if (address.username || address.password || address.port || address.pathname !== '/' ||
      address.search || address.hash || /[/@?#\\\s]/.test(hostname)) {
    throw new Error('Invalid Redis Sentinel master address');
  }
  url.hostname = address.hostname;
  url.port = port;
  return url.href;
}

async function bounded(client: Bun.RedisClient, command: string, args: string[], timeout: number, signal?: AbortSignal): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    if (signal?.aborted) throw closed();
    if (timeout <= 0) throw new Error('timed out');
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timed out')), timeout);
      abort = () => reject(closed());
      signal?.addEventListener('abort', abort, { once: true });
    });
    return await Promise.race([client.connect().then(() => client.send(command, args)), deadline]);
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
    client.close();
  }
}

export async function resolveSentinel(
  { url, options, sentinel }: BunRedisConnectionOptions,
  signal?: AbortSignal,
  onReplica?: (url: string) => void | Promise<void>,
) {
  requireBun('BunRedisModule');
  if (!sentinel?.sentinels.length) throw new Error('Redis Sentinel requires at least one Sentinel');
  if (!url) throw new Error('Redis Sentinel requires a data-node URL');
  let template: URL;
  try {
    template = new URL(url);
  } catch {
    throw new Error('Redis Sentinel: `url` is not a valid URL');
  }
  if (!redisTcpSchemes.has(template.protocol) || !template.hostname) {
    throw new Error('Redis Sentinel: `url` must be a Redis or Valkey TCP URL');
  }

  const { name, sentinels } = sentinel;
  const timeout = sentinel.options?.connectionTimeout ?? 2000;
  const limits = { connectionTimeout: timeout, autoReconnect: false, enableOfflineQueue: false };
  const failures: string[] = [];
  for (const [index, endpoint] of sentinels.entries()) {
    if (signal?.aborted) throw closed();
    const started = performance.now();
    let label = 'sentinels[' + index + ']';
    try {
      const peer = new URL(endpoint);
      if (peer.hostname) label = peer.hostname + ':' + (peer.port || '6379');
      const discovery = new Bun.RedisClient(endpoint, { ...sentinel.options, ...limits });
      const address = await bounded(discovery, 'SENTINEL', ['GET-MASTER-ADDR-BY-NAME', name], timeout, signal);
      if (address === null) {
        failures.push(label + ': unknown master "' + name + '"');
        continue;
      }
      if (!Array.isArray(address) || typeof address[0] !== 'string' || typeof address[1] !== 'string') {
        failures.push(label + ': failed');
        continue;
      }
      const candidate = masterUrl(template.href, address[0], address[1]);
      const data = new Bun.RedisClient(candidate, { ...options, ...limits });
      const role = await bounded(data, 'ROLE', [], timeout - (performance.now() - started), signal);
      if (signal?.aborted) throw closed();
      const kind: unknown = Array.isArray(role) ? role[0] : undefined;
      if (kind === 'master') return { url: candidate, options };
      if (kind === 'slave' || kind === 'replica') await onReplica?.(candidate);
      const actual = kind === 'slave' || kind === 'replica' || kind === 'sentinel' ? kind : 'unknown role';
      failures.push(label + ': ' + new URL(candidate).host + ' is a ' + actual + ', not a master');
    } catch (error) {
      if (signal?.aborted) throw closed();
      // Bun's URL errors can include credentials on their input property.
      const message = error instanceof Error ? error.message : '';
      const reason = message === 'timed out' || message === 'Connection closed' ? message : 'failed';
      failures.push(label + ': ' + reason);
    }
  }
  throw new Error('Redis Sentinel discovery failed for "' + name + '": ' + failures.join('; '));
}
