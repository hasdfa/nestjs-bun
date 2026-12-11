import {
  Body, Controller, Get, Header, Inject, Injectable, Module, Param, Post, Query, Req,
  UseGuards, UseInterceptors, ValidationPipe,
} from '@nestjs/common';
import type { CallHandler, DynamicModule, ExecutionContext } from '@nestjs/common';
import { ConnectedSocket, MessageBody, SubscribeMessage, WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import { IsInt, IsString } from 'class-validator';
import { map } from 'rxjs';
import { jsonBody, textBody, wsPath, wsTopic } from './scenarios.js';
import type { WsMode } from './scenarios.js';

export class Input {
  @IsString() name!: string;
  @IsInt() count!: number;
}

export const pipe = new ValidationPipe({ whitelist: true });

type Store = { sql(): Promise<number>; redis(): Promise<string | null>; close(): Promise<void> };
const STORE = Symbol('benchmark store');
const WS_MODE = Symbol('benchmark WebSocket mode');

@Injectable()
class ChainGuard {
  canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<{ benchmark?: boolean; raw?: { benchmark?: boolean } }>();
    return (request.raw?.benchmark ?? request.benchmark) === true;
  }
}

@Injectable()
class ChainInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler<typeof jsonBody>) {
    return next.handle().pipe(map(body => ({ ...body, intercepted: true })));
  }
}

@Controller()
class Routes {
  constructor(@Inject(STORE) private readonly store: Store) {}

  @Get('text')
  @Header('content-type', 'text/plain; charset=utf-8')
  text() { return textBody; }

  @Get('json')
  json() { return jsonBody; }

  @Get('params/:id')
  params(@Param('id') id: string, @Query('q') q: string) { return { id, q }; }

  @Post('post')
  post(@Body() body: Input) { return body; }

  @Post('validated')
  validated(@Body(pipe) body: Input) { return body; }

  @Get('chain')
  @UseGuards(ChainGuard)
  @UseInterceptors(ChainInterceptor)
  chain(@Req() _request: unknown) { return jsonBody; }

  @Get('sql')
  async sql() { return { value: await this.store.sql() }; }

  @Get('redis')
  async redis() { return { value: await this.store.redis() }; }
}

type FanoutClient = {
  readyState: number;
  subscribe(topic: string): void;
  send(payload: string): void;
  join(topic: string): Promise<void> | void;
};
type FanoutServer = {
  clients: Set<FanoutClient>;
  publish(topic: string, payload: string): void;
  to(topic: string): { emit(event: string, payload: string): void };
};

@WebSocketGateway({ path: wsPath, perMessageDeflate: false })
class Fanout {
  @WebSocketServer() private server!: FanoutServer;
  private readonly subscribers = new Set<FanoutClient>();

  constructor(@Inject(WS_MODE) private readonly mode: WsMode) {}

  @SubscribeMessage('subscribe')
  async subscribe(@ConnectedSocket() client: FanoutClient) {
    if (this.mode === 'native') client.subscribe(wsTopic);
    else if (this.mode === 'socket.io') await client.join(wsTopic);
    else this.subscribers.add(client);
    return 'subscribed';
  }

  @SubscribeMessage('publish')
  publish(@MessageBody() payload: string) {
    if (this.mode === 'native') this.server.publish(wsTopic, payload);
    else if (this.mode === 'socket.io') this.server.to(wsTopic).emit('delivery', payload);
    else {
      for (const client of this.subscribers) {
        if (client.readyState === 1) client.send(payload);
      }
    }
  }

  handleDisconnect(client: FanoutClient) {
    this.subscribers.delete(client);
  }
}

@Module({})
export class Fixture {
  static register(store: Store, wsMode?: WsMode): DynamicModule {
    return {
      module: Fixture,
      controllers: [Routes],
      providers: [
        { provide: STORE, useValue: store },
        { provide: WS_MODE, useValue: wsMode },
        ...(wsMode ? [Fanout] : []),
      ],
    };
  }
}

export function chainMiddleware(req: { benchmark?: boolean }, res: { setHeader(name: string, value: string): void }, next: () => void) {
  req.benchmark = true;
  res.setHeader('x-benchmark', 'middleware');
  next();
}

export type { Store };
