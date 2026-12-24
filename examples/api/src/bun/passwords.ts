import { Injectable } from '@nestjs/common';

@Injectable()
export class Passwords {
  // Unknown accounts are checked against this hash, so they take as long as known ones.
  private readonly decoy = Bun.password.hash(crypto.randomUUID());

  hash(password: string) { return Bun.password.hash(password); }

  async verify(password: string, hash: string | undefined) {
    const matches = await Bun.password.verify(password, hash ?? await this.decoy);
    return matches && hash !== undefined;
  }
}
