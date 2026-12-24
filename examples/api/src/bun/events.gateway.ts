import type { OnApplicationBootstrap } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import type { OnGatewayConnection } from '@nestjs/websockets';
import { RedisPubSub } from 'nestjs-bun/redis';
import type { BunWsAuthorize, BunWsClient, BunWsServer } from 'nestjs-bun/ws';
import { attempt } from '../attempt.js';
import type { Claims } from '../auth/auth.guard.js';
import type { Note } from '../notes/notes.dto.js';

export type NoteEvent =
  | { event: 'note.created' | 'note.replaced'; data: Note }
  | { event: 'note.deleted'; data: { id: string } };

const channel = 'note-events';

/** Browsers cannot set headers on a WebSocket, so the token is the second subprotocol: ['notes', token]. */
export function authorizeSocket(jwt: JwtService, allowedOrigins: string[]): BunWsAuthorize<Claims> {
  return async request => {
    if (!allowedOrigins.includes(request.headers.get('origin') ?? '')) return new Response(null, { status: 403 });
    const token = request.headers.get('sec-websocket-protocol')?.split(',')[1]?.trim() ?? '';
    const claims = await jwt.verifyAsync<Claims>(token).catch(() => undefined);
    return claims ? { identity: claims } : new Response(null, { status: 401 });
  };
}

@WebSocketGateway({ path: '/events' })
export class EventsGateway implements OnApplicationBootstrap, OnGatewayConnection<BunWsClient<Claims>> {
  @WebSocketServer() private readonly server!: BunWsServer;

  constructor(private readonly pubSub: RedisPubSub) {}

  // Redis carries each event to every instance, because the owner can be connected to any of them.
  async onApplicationBootstrap() {
    await this.pubSub.subscribe(channel, message => {
      const { ownerId, ...event } = JSON.parse(message) as NoteEvent & { ownerId: string };
      this.server.publish(ownerId, JSON.stringify(event));
    });
  }

  handleConnection(client: BunWsClient<Claims>) {
    const { sub, exp } = client.identity;
    client.subscribe(sub);
    const expiry = setTimeout(() => client.close(4401, 'Token expired'), exp * 1000 - Date.now());
    client.on('disconnect', () => clearTimeout(expiry));
  }

  async publish(ownerId: string, event: NoteEvent) {
    await attempt('Event', this.pubSub.publish(channel, JSON.stringify({ ownerId, ...event })));
  }
}
