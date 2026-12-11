import { EventEmitter } from 'node:events';
import type { BunUpgrade } from '../http/upgrade.js';

export type WsPayload = Parameters<Bun.ServerWebSocket<BunUpgrade>['send']>[0];

export class BunWsClient extends EventEmitter {
  constructor(
    private readonly socket: Bun.ServerWebSocket<BunUpgrade>,
    private readonly topicPrefix: string,
  ) { super(); }

  override on(event: string | symbol, listener: Function): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }

  send(payload: WsPayload) { return this.socket.send(payload); }
  close(code?: number, reason?: string) { this.socket.close(code, reason); }
  terminate() { this.socket.terminate(); }
  get readyState() { return this.socket.readyState; }
  subscribe(topic: string) { return this.socket.subscribe(this.topicPrefix + topic); }
  unsubscribe(topic: string) { return this.socket.unsubscribe(this.topicPrefix + topic); }
  publish(topic: string, payload: WsPayload) { return this.socket.publish(this.topicPrefix + topic, payload); }
  get subscriptions() {
    return this.socket.subscriptions.map(topic => topic.slice(this.topicPrefix.length));
  }
}
