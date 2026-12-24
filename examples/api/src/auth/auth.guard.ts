import { Injectable, UnauthorizedException, createParamDecorator } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';

/** `sub` is the user ID and `exp` is in seconds. */
export type Claims = { sub: string; exp: number };
type AuthRequest = { headers: { authorization?: string }; userId?: string };

const requestOf = (context: ExecutionContext) => context.switchToHttp().getRequest<AuthRequest>();

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly jwt: JwtService) {}

  async canActivate(context: ExecutionContext) {
    const request = requestOf(context);
    const token = request.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1] ?? '';
    const claims = await this.jwt.verifyAsync<Claims>(token).catch(() => undefined);
    if (!claims) throw new UnauthorizedException();
    request.userId = claims.sub;
    return true;
  }
}

export const UserId = createParamDecorator((_: unknown, context: ExecutionContext) => requestOf(context).userId);
