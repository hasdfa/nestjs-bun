import { expect, test } from 'bun:test';
import { ApolloServer } from '@apollo/server';
import { expressMiddleware } from '@as-integrations/express5';
import type { Type } from '@nestjs/common';
import { BadRequestException, Injectable, Module } from '@nestjs/common';
import { ApolloDriver } from '@nestjs/apollo';
import type { ApolloDriverConfig } from '@nestjs/apollo';
import { Args, Context, Field, GraphQLModule, Int, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import type { BunRequestWrapper } from '../../../src/http/index.js';
import { httpApps, listen } from '../../helpers.js';

const { create } = httpApps();

@ObjectType()
class Cat {
  @Field(() => Int) id!: number;
  @Field() name!: string;
}

@Resolver(() => Cat)
class Cats {
  private readonly cats: Cat[] = [{ id: 1, name: 'Micka' }];

  @Query(() => [Cat])
  all() { return this.cats; }

  @Query(() => String)
  agent(@Context('req') req: BunRequestWrapper) { return req.headers['x-agent']; }

  @Query(() => String)
  fails(): string { throw new BadRequestException('refused'); }

  @Mutation(() => Cat)
  add(@Args('name') name: string) {
    const cat = { id: this.cats.length + 1, name };
    this.cats.push(cat);
    return cat;
  }
}

// Application code: the stock driver accepts only adapters whose type it knows.
@Injectable()
class BunApolloDriver extends ApolloDriver {
  override async registerServer({ context, path, ...options }: ApolloDriverConfig) {
    const adapter = this.httpAdapterHost.httpAdapter!;
    const server = new ApolloServer(options as ConstructorParameters<typeof ApolloServer>[0]);
    await server.start();
    adapter.use(path!, (req: BunRequestWrapper, _res: unknown, next: () => void) => {
      req.body ??= {};
      next();
    });
    adapter.all(path!, expressMiddleware(server, { context }) as never);
    this.apolloServer = server;
  }
}

function moduleWith(driver: Type<ApolloDriver>) {
  @Module({
    imports: [GraphQLModule.forRoot<ApolloDriverConfig>({
      driver, autoSchemaFile: true, path: '/graphql', context: ({ req }: { req: BunRequestWrapper }) => ({ req }),
    })],
    providers: [Cats],
  })
  class ApiModule {}
  return ApiModule;
}

async function client() {
  const call = await listen(await create(moduleWith(BunApolloDriver)));
  return {
    call,
    query: (query: string, variables?: object, headers = {}) => call('/graphql', {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ query, variables }),
    }),
  };
}

// Fails when @nestjs/apollo accepts other adapters, at which point the custom driver can go.
test('the stock ApolloDriver rejects the adapter type', async () => {
  const app = await create(moduleWith(ApolloDriver));
  await expect(app.init()).rejects.toThrow('No support for current HttpAdapter: bun');
});

test('query, mutation with variables and request context', async () => {
  const { query } = await client();
  const all = await query('{ all { id name } }');
  expect(all.status).toBe(200);
  expect(all.headers.get('content-type')).toContain('application/json');
  expect(await all.json()).toEqual({ data: { all: [{ id: 1, name: 'Micka' }] } });
  const added = await query('mutation Add($name: String!) { add(name: $name) { id name } }', { name: 'Mourek' });
  expect(await added.json()).toEqual({ data: { add: { id: 2, name: 'Mourek' } } });
  expect(await (await query('{ agent }', undefined, { 'x-agent': 'test' })).json()).toEqual({ data: { agent: 'test' } });
});

test('validation errors return 400 and resolver errors return a GraphQL error', async () => {
  const { query } = await client();
  const invalid = await query('{ all { missing } }');
  expect(invalid.status).toBe(400);
  expect((await invalid.json()).errors[0].extensions.code).toBe('GRAPHQL_VALIDATION_FAILED');
  const syntax = await query('{ all {');
  expect(syntax.status).toBe(400);
  const failed = await query('{ fails }');
  expect(failed.status).toBe(200);
  expect((await failed.json()).errors[0].message).toBe('refused');
});

test('GET queries work and the CSRF check applies', async () => {
  const { call } = await client();
  const path = '/graphql?query=' + encodeURIComponent('{ all { name } }');
  expect((await call(path)).status).toBe(400);
  const response = await call(path, { headers: { 'apollo-require-preflight': '1' } });
  expect(await response.json()).toEqual({ data: { all: [{ name: 'Micka' }] } });
});
