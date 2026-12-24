import { Logger } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { trackDispatch } from '../http/server-shim.js';
import type { BunHttpServer } from '../http/server-shim.js';
import type { BunUpgrade, BunWsOptions } from '../http/upgrade.js';
import { handshakes, isClosing } from './server.js';
import type { BunWsServer } from './server.js';

const refuse = (status: number) => new Response(null, { status });

function identityOf(result: unknown) {
  if (typeof result !== 'object' || result === null || !('identity' in result)) return;
  const { identity } = result;
  // A promise or lazy query here means a missing await, so the identity was never verified.
  if (typeof identity !== 'object' || identity === null) return;
  if ('then' in identity && typeof identity.then === 'function') return;
  return identity;
}

export function authorizer({ authorize, authorizeTimeoutMs = 5_000 }: BunWsOptions, http?: BunHttpServer, app?: INestApplication) {
  if (typeof authorize !== 'function') throw new TypeError('authorize must be a function');
  if (!Number.isInteger(authorizeTimeoutMs) || authorizeTimeoutMs < 1 || authorizeTimeoutMs > 2_147_483_647) {
    throw new RangeError('authorizeTimeoutMs must be an integer from 1 to 2147483647');
  }
  const logger = new Logger('BunWsAdapter');

  async function handshake(gate: BunWsServer, path: string, port: number, request: Request, server: Bun.Server<BunUpgrade>) {
    const controller = new AbortController();
    const { signal } = controller;
    request.signal.addEventListener('abort', () => controller.abort(), { once: true });
    const expired = Promise.withResolvers<void>();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // Settle first so a check that rejects on abort cannot hide the timeout.
      expired.resolve();
      controller.abort();
    }, authorizeTimeoutMs);
    const check = async () => authorize!(request, {
      path, port, remoteAddress: server.requestIP(request)?.address, signal,
    });
    try {
      // The drain follows the check itself, which can outlive both the client and the timeout.
      const result: unknown = await Promise.race([http ? http[trackDispatch](check, request) : check(), expired.promise]);
      if (timedOut) {
        logger.warn(`authorize timed out after ${authorizeTimeoutMs} ms`);
        return refuse(503);
      }
      // Bun answers an unsendable Response with its own error page, which can expose source code.
      if (result instanceof Response && result.status >= 300 && !result.bodyUsed) return result;
      const identity = identityOf(result);
      if (!identity) {
        logger.error('authorize must return { identity: object } or an unused Response with status 300 or higher');
        return refuse(500);
      }
      // A stopping Bun server still upgrades requests it has already received.
      if (signal.aborted || gate[isClosing] || http?.draining) return refuse(503);
      return server.upgrade(request, { data: gate.upgrade(request, identity) }) ? undefined : refuse(426);
    } catch (error) {
      if (!signal.aborted) logger.error(error);
      return refuse(500);
    } finally {
      clearTimeout(timer);
    }
  }

  // Nest opens separate ports before it runs onModuleInit. This flag is protected in its types.
  const starting = () => (app as { isInitialized?: boolean } | undefined)?.isInitialized === false;

  return (gate: BunWsServer, path: string, port: number, request: Request, server: Bun.Server<BunUpgrade>) => {
    if (starting() || gate[isClosing] || http?.draining) return refuse(503);
    const pending = handshake(gate, path, port, request, server);
    gate[handshakes].add(pending);
    void pending.then(() => gate[handshakes].delete(pending));
    // Bun ignores the undefined result of an upgraded request.
    return pending as Promise<Response>;
  };
}
