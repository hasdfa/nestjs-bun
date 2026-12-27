import { EventEmitter } from 'node:events';
import type { BunUpgrade } from '../http/upgrade.js';

export type WsPayload = Parameters<Bun.ServerWebSocket<BunUpgrade>['send']>[0];

export class BunWsClient<T = unknown> extends EventEmitter {
  /** Set by the adapter's authorize option, otherwise undefined. */
  readonly identity: T;

  constructor(
    private readonly socket: Bun.ServerWebSocket<BunUpgrade>,
    private readonly topicPrefix: string,
    identity?: T,
  ) {
    super();
    this.identity = identity as T;
    // Nest 11's default WebSocket exception filter emits on the client.
    this.on('exception', (data: unknown) => this.send(JSON.stringify({ event: 'exception', data })));
  }

  override on(event: string | symbol, listener: Function): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }

  send(payload: WsPayload) {
    const status = this.socket.send(payload);
    if (status === 0 && this.readyState === 1) {
      // Bun also returns zero for a successfully sent empty frame.
      const length = typeof payload === 'string' ? payload.length : 'size' in payload ? payload.size : payload.byteLength;
      if (length) this.close(1013, 'Send buffer full');
    }
    return status;
  }
  /** Without a code, the client sees 1005 as with `ws`. */
  close(code = 1005, reason?: string) { this.socket.close(code, reason); }
  terminate() { this.socket.terminate(); }
  get readyState() { return this.socket.readyState; }
  subscribe(topic: string) { return this.socket.subscribe(this.topicPrefix + topic); }
  unsubscribe(topic: string) { return this.socket.unsubscribe(this.topicPrefix + topic); }
  publish(topic: string, payload: WsPayload) { return this.socket.publish(this.topicPrefix + topic, payload); }
  get subscriptions() {
    return this.socket.subscriptions.map(topic => topic.slice(this.topicPrefix.length));
  }
}
