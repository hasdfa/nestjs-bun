import { expect, test } from 'bun:test';
import { Body, Controller, Get, Injectable, Module, NotFoundException, Param, Post } from '@nestjs/common';
import {
  CommandBus, CommandHandler, CqrsModule, EventBus, EventsHandler, QueryBus, QueryHandler, Saga, UnhandledExceptionBus, ofType,
} from '@nestjs/cqrs';
import type { ICommandHandler, IEvent, IEventHandler, IQueryHandler } from '@nestjs/cqrs';
import { map } from 'rxjs';
import type { Observable } from 'rxjs';
import { httpApps, listen } from '../../helpers.js';
import { until } from './services.js';

const { create } = httpApps();
const accounts = new Map<string, { welcomed: boolean }>();

class Open { constructor(readonly name: string) {} }
class Welcome { constructor(readonly name: string) {} }
class Find { constructor(readonly name: string) {} }
class Opened { constructor(readonly name: string) {} }

@CommandHandler(Open)
class OpenHandler implements ICommandHandler<Open> {
  constructor(private readonly events: EventBus) {}
  async execute({ name }: Open) {
    accounts.set(name, { welcomed: false });
    this.events.publish(new Opened(name));
    return { name };
  }
}

@CommandHandler(Welcome)
class WelcomeHandler implements ICommandHandler<Welcome> {
  async execute({ name }: Welcome) { accounts.get(name)!.welcomed = true; }
}

@QueryHandler(Find)
class FindHandler implements IQueryHandler<Find> {
  async execute({ name }: Find) {
    const account = accounts.get(name);
    if (!account) throw new NotFoundException(`No account ${name}`);
    return account;
  }
}

@EventsHandler(Opened)
class Audit implements IEventHandler<Opened> {
  handle({ name }: Opened) { if (name === 'broken') throw new Error('audit failed'); }
}

@Injectable()
class Sagas {
  @Saga()
  opened = (events: Observable<IEvent>) => events.pipe(ofType(Opened), map(({ name }) => new Welcome(name)));
}

@Controller('accounts')
class Accounts {
  constructor(private readonly commands: CommandBus, private readonly queries: QueryBus) {}
  @Post() open(@Body() body: { name: string }) { return this.commands.execute(new Open(body.name)); }
  @Get(':name') find(@Param('name') name: string) { return this.queries.execute(new Find(name)); }
}

@Module({
  imports: [CqrsModule.forRoot()], controllers: [Accounts],
  providers: [OpenHandler, WelcomeHandler, FindHandler, Audit, Sagas],
})
class AccountsModule {}

test('commands, queries, events and sagas run from HTTP requests', async () => {
  const app = await create(AccountsModule);
  const failures: string[] = [];
  app.get(UnhandledExceptionBus).subscribe(({ exception }) => { failures.push((exception as Error).message); });
  const call = await listen(app);
  const open = (name: string) =>
    call('/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) });
  const opened = await open('ada');
  expect([opened.status, await opened.json()]).toEqual([201, { name: 'ada' }]);
  await until(() => accounts.get('ada')!.welcomed);
  expect(await (await call('/accounts/ada')).json()).toEqual({ welcomed: true });
  // Exceptions from a query handler reach Nest's exception filter.
  const missing = await call('/accounts/nobody');
  expect([missing.status, await missing.json()]).toMatchObject([404, { message: 'No account nobody' }]);
  // Exceptions from an event handler go to the UnhandledExceptionBus.
  expect((await open('broken')).status).toBe(201);
  await until(() => failures.length);
  expect(failures).toEqual(['audit failed']);
});
