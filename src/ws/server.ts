import { EventEmitter } from 'node:events';
import { BunWsClient } from './client.js';
import type { WsPayload } from './client.js';
import type { BunUpgrade, UpgradeFactory } from '../http/upgrade.js';

export type WsMessage = { event: string; data?: unknown };

let serverId = 0;

export class BunWsServer extends EventEmitter {
  readonly clients = new Set<BunWsClient>();
  private readonly topicPrefix = `nest:${++serverId}:`;
  private closing?: Promise<void>;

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

  readonly upgrade: UpgradeFactory = request => {
    let client: BunWsClient | undefined;
    return {
      open: socket => {
        if (this.closing) return socket.terminate();
        client = new BunWsClient(socket, this.topicPrefix);
        this.clients.add(client);
        this.emit('connection', client, request);
      },
      message: frame => {
        if (this.closing || client?.readyState !== 1) return;
        let message: unknown;
        try {
          message = JSON.parse(frame.toString());
        } catch {
          return;
        }
        if (message && typeof message === 'object' && 'event' in message && typeof message.event === 'string') {
          client.emit('message', message);
        }
      },
      close: (_code, reason) => {
        if (!client) return;
        this.clients.delete(client);
        client.emit('disconnect', reason);
      },
    };
  };

  close(callback?: (error?: unknown) => void) {
    if (!this.closing) {
      const clients = [...this.clients];
      const disconnected = clients.map(client => new Promise<void>(resolve => client.once('disconnect', resolve)));
      this.closing = Promise.resolve().then(async () => {
        for (const client of clients) client.terminate();
        await Promise.all([this.release(), ...disconnected]);
        this.emit('close');
      });
    }
    if (callback) void this.closing.then(() => callback(), callback);
    return this.closing;
  }
}
