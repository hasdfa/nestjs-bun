import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import { BunWsClient } from './client.js';
import type { WsPayload } from './client.js';
import type { BunUpgrade } from '../http/upgrade.js';

export const ackKey = Symbol('ack');
export const isClosing = Symbol('server is closing');
export const handshakes = Symbol('pending handshakes');
export type WsMessage = { event: string | number; data?: unknown; [ackKey]?: (response?: unknown) => void };

let serverId = 0;
const maxDepth = 1_000;

/** Bun can take seconds to stringify a small but deeply nested value, which exception replies echo. */
function isTooDeep(json: string): boolean {
  // Every level needs an opening and a closing character, so most messages skip the scan.
  if (json.length <= maxDepth * 2) return false;
  let openers = 0;
  for (const opener of '[{') {
    for (let i = json.indexOf(opener); i !== -1 && openers <= maxDepth; i = json.indexOf(opener, i + 1)) openers++;
  }
  if (openers <= maxDepth) return false;
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < json.length; i++) {
    const char = json[i];
    if (quoted) {
      if (char === '\\') i++;
      else if (char === '"') quoted = false;
    } else if (char === '"') {
      quoted = true;
    } else if (char === '[' || char === '{') {
      if (++depth > maxDepth) return true;
    } else if (char === ']' || char === '}') {
      depth--;
    }
  }
  return false;
}

export class BunWsServer extends EventEmitter {
  readonly clients = new Set<BunWsClient>();
  private readonly logger = new Logger(BunWsServer.name);
  private readonly topicPrefix = `nest:${++serverId}:`;
  private closing?: Promise<void>;
  readonly [handshakes] = new Set<Promise<unknown>>();

  constructor(
    private readonly getNative: () => Bun.Server<BunUpgrade> | undefined,
    private readonly release: () => Promise<void> | void,
  ) { super(); }

  override on(event: string | symbol, listener: Function): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }

  publish(topic: string, payload: WsPayload) {
    return this.getNative()?.publish(this.topicPrefix + topic, payload) ?? 0;
  }

  subscriberCount(topic: string) {
    return this.getNative()?.subscriberCount(this.topicPrefix + topic) ?? 0;
  }

  get [isClosing]() { return this.closing !== undefined; }

  readonly upgrade = (request: Request, identity?: object): BunUpgrade => {
    let client: BunWsClient | undefined;
    return {
      open: socket => {
        if (this.closing) return socket.terminate();
        client = new BunWsClient(socket, this.topicPrefix, identity);
        this.clients.add(client);
        this.emit('connection', client, request);
      },
      message: frame => {
        if (this.closing || client?.readyState !== 1) return;
        let message: unknown;
        try {
          const json = frame.toString();
          if (isTooDeep(json)) return;
          message = JSON.parse(json);
        } catch {
          return;
        }
        if (message && typeof message === 'object' && 'event' in message && ['string', 'number'].includes(typeof message.event)) {
          const id = 'id' in message ? message.id : undefined;
          if (typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id))) {
            const peer = client;
            let sent = false;
            (message as WsMessage)[ackKey] = data => {
              if (sent || peer.readyState !== 1) return;
              try {
                const payload = JSON.stringify({ id, data });
                if (sent) return;
                sent = true;
                peer.send(payload);
              } catch (error) {
                this.logger.error(error);
              }
            };
          }
          client.emit('message', message);
        }
      },
      close: (code, reason) => {
        if (!client || !this.clients.delete(client)) return;
        client.emit('disconnect', reason, code);
      },
    };
  };

  close(callback?: (error?: unknown) => void, force = false) {
    if (!this.closing) {
      const clients = [...this.clients];
      const disconnected = clients.map(client => new Promise<void>(resolve => client.once('disconnect', resolve)));
      this.closing = Promise.resolve().then(async () => {
        for (const client of clients) {
          if (force) client.terminate();
          else client.close(1001, 'Going away');
        }
        const timer = setTimeout(() => {
          for (const client of this.clients) {
            client.terminate();
            if (this.clients.delete(client)) client.emit('disconnect', 'Shutdown timeout', 1006);
          }
        }, 1_000);
        try {
          await Promise.all(disconnected);
        } finally {
          clearTimeout(timer);
        }
        // Nest closes dependencies next. Each handshake ends within authorizeTimeoutMs.
        if (!force) await Promise.all(this[handshakes]);
        await this.release();
        this.emit('close');
      });
    }
    if (callback) void this.closing.then(() => callback(), callback);
    return this.closing;
  }
}
