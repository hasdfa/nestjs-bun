import { expect, test } from 'bun:test';
import {
  Controller, Get, Inject, Injectable, Module, Post, Req, UnauthorizedException, UseGuards,
} from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { AuthGuard, PassportModule, PassportSerializer, PassportStrategy } from '@nestjs/passport';
import session from 'express-session';
import passport from 'passport';
import { createHmac } from 'node:crypto';
import { ExtractJwt, Strategy as JwtStrategy } from 'passport-jwt';
import { Strategy as LocalStrategy } from 'passport-local';
import type { BunRequestWrapper } from '../../../src/http/index.js';
import { httpApps, listen } from '../../helpers.js';
import { cookieHeader } from './client.js';

const { create } = httpApps();
const secret = 'disposable-test-secret';

type User = { name: string };
type AuthRequest = BunRequestWrapper & {
  user?: User;
  isAuthenticated(): boolean;
  logout(done: (error?: unknown) => void): void;
};

@Injectable()
class Local extends PassportStrategy(LocalStrategy) {
  validate(username: string, password: string): User {
    if (password !== 'correct') throw new UnauthorizedException('Wrong password');
    return { name: username };
  }
}

@Injectable()
class Jwt extends PassportStrategy(JwtStrategy) {
  constructor() { super({ jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(), secretOrKey: secret }); }
  validate(payload: { sub: string }): User { return { name: payload.sub }; }
}

@Injectable()
class Serializer extends PassportSerializer {
  serializeUser(user: User, done: (error: unknown, id: string) => void) { done(null, user.name); }
  deserializeUser(name: string, done: (error: unknown, user: User) => void) { done(null, { name }); }
}

@Injectable()
class LoginGuard extends AuthGuard('local') {
  override async canActivate(context: ExecutionContext) {
    const allowed = await super.canActivate(context) as boolean;
    await super.logIn(context.switchToHttp().getRequest());
    return allowed;
  }
}

class SessionGuard implements CanActivate {
  canActivate(context: ExecutionContext) { return context.switchToHttp().getRequest<AuthRequest>().isAuthenticated(); }
}

@Controller()
class Accounts {
  @UseGuards(AuthGuard('local'))
  @Post('local')
  local(@Req() req: AuthRequest) { return req.user; }

  @UseGuards(AuthGuard('jwt'))
  @Get('jwt')
  jwt(@Req() req: AuthRequest) { return req.user; }

  @UseGuards(LoginGuard)
  @Post('login')
  login(@Req() req: AuthRequest) { return req.user; }

  @UseGuards(SessionGuard)
  @Get('me')
  me(@Req() req: AuthRequest) { return req.user; }

  @Post('logout')
  async logout(@Req() req: AuthRequest) {
    await new Promise<void>((resolve, reject) => req.logout(error => error ? reject(error) : resolve()));
    return { user: req.user ?? null };
  }
}

@Module({ imports: [PassportModule.register({})], controllers: [Accounts], providers: [Local, Jwt, Serializer, LoginGuard] })
class AccountsModule {
  constructor(@Inject(Local) readonly local: Local) {}
}

const credentials = (password: string, headers = {}) => ({
  method: 'POST', headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify({ username: 'alice', password }),
});

function token(expiresIn: number, key = secret) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = encode({ alg: 'HS256', typ: 'JWT' }) + '.' +
    encode({ sub: 'alice', exp: Math.floor(Date.now() / 1000) + expiresIn });
  return body + '.' + createHmac('sha256', key).update(body).digest('base64url');
}

test('passport-local accepts valid credentials and rejects others with 401', async () => {
  const call = await listen(await create(AccountsModule));
  const ok = await call('/local', credentials('correct'));
  expect(ok.status).toBe(201);
  expect(await ok.json()).toEqual({ name: 'alice' });
  const wrong = await call('/local', credentials('wrong'));
  expect(wrong.status).toBe(401);
  expect(await wrong.json()).toMatchObject({ message: 'Wrong password' });
  expect((await call('/local', { method: 'POST' })).status).toBe(401);
});

test('passport-jwt verifies signature and expiry', async () => {
  const call = await listen(await create(AccountsModule));
  const get = (value?: string) => call('/jwt', { headers: value ? { authorization: 'Bearer ' + value } : {} });
  expect(await (await get(token(60))).json()).toEqual({ name: 'alice' });
  for (const bad of [undefined, 'garbage', token(-60), token(60, 'other-secret')]) expect((await get(bad)).status).toBe(401);
});

async function withSessions() {
  const app = await create(AccountsModule);
  app.use(session({ secret, resave: false, saveUninitialized: false }));
  app.use(passport.initialize());
  app.use(passport.session());
  return app;
}

test('passport sessions log in, restore the user and log out', async () => {
  const call = await listen(await withSessions());
  expect((await call('/me')).status).toBe(403);
  const login = await call('/login', credentials('correct'));
  expect(login.status).toBe(201);
  const cookie = cookieHeader(login);
  expect(cookie).toStartWith('connect.sid=');
  expect(await (await call('/me', { headers: { cookie } })).json()).toEqual({ name: 'alice' });
  const again = await call('/login', credentials('correct', { cookie }));
  expect(cookieHeader(again)).not.toBe(cookie);
  const renewed = cookieHeader(again);
  expect((await call('/me', { headers: { cookie } })).status).toBe(403);
  expect(await (await call('/logout', { method: 'POST', headers: { cookie: renewed } })).json()).toEqual({ user: null });
  expect((await call('/me', { headers: { cookie: renewed } })).status).toBe(403);
});

test('passport.authenticate as middleware redirects after login', async () => {
  const app = await withSessions();
  // Registered after init so that the body parser has run.
  await app.init();
  app.use('/form', passport.authenticate('local', { successRedirect: '/me', failureRedirect: '/retry' }));
  const call = await listen(app);
  const ok = await call('/form', { ...credentials('correct'), redirect: 'manual' });
  expect([ok.status, ok.headers.get('location')]).toEqual([302, '/me']);
  expect(await (await call('/me', { headers: { cookie: cookieHeader(ok) } })).json()).toEqual({ name: 'alice' });
});
