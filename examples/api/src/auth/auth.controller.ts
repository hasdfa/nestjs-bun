import { Body, ConflictException, Controller, HttpCode, Post, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ApiProperty, ApiTags } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, IsString, Length } from 'class-validator';
import { Database } from '../bun/database.js';
import { Passwords } from '../bun/passwords.js';

class Credentials {
  @ApiProperty({ example: 'ada@example.com' })
  @Transform(({ value }) => typeof value === 'string' ? value.trim().toLowerCase() : value)
  @IsEmail()
  email!: string;

  @ApiProperty({ minLength: 12, maxLength: 128 })
  @IsString()
  @Length(12, 128)
  password!: string;
}

class AccessToken {
  @ApiProperty() accessToken!: string;
}

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly database: Database,
    private readonly passwords: Passwords,
    private readonly jwt: JwtService,
  ) {}

  @Post('register')
  async register(@Body() { email, password }: Credentials): Promise<AccessToken> {
    const user = await this.database.createUser(email, await this.passwords.hash(password));
    if (!user) throw new ConflictException('Email is already registered');
    return this.issue(user.id);
  }

  @Post('login')
  @HttpCode(200)
  async login(@Body() { email, password }: Credentials): Promise<AccessToken> {
    const user = await this.database.findUser(email);
    const valid = await this.passwords.verify(password, user?.passwordHash);
    if (!user || !valid) throw new UnauthorizedException('Wrong email or password');
    return this.issue(user.id);
  }

  private async issue(userId: string) {
    return { accessToken: await this.jwt.signAsync({ sub: userId }) };
  }
}
