import { JwtService } from '@nestjs/jwt';

export const noteId = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
export const ownerId = (n: number) => `00000000-0000-7000-9000-${String(n).padStart(12, '0')}`;
export const token = (secret: string, expiresIn = 3_600) =>
  new JwtService().sign({ sub: ownerId(0) }, { secret, algorithm: 'HS256', expiresIn });

/** Reads and comments go to the same 100 notes, so comments cause cache misses in the mixed workload. */
export const hotNotes = 100;
export const commentBody = JSON.stringify({ body: 'A comment of ordinary length for a benchmark.' });

export const kinds = {
  cached: { method: 'GET', path: (n: number) => `/notes/${noteId(n)}`, status: 200 },
  list: { method: 'GET', path: () => '/notes?limit=20', status: 200 },
  create: { method: 'POST', path: (n: number) => `/notes/${noteId(n)}/comments`, status: 201 },
} as const;
export type Kind = keyof typeof kinds;

/** Percent of requests. */
export const mix: Record<Kind, number> = { cached: 80, list: 15, create: 5 };
export const scenarios = [...Object.keys(kinds) as Kind[], 'mixed'] as const;
export type Scenario = typeof scenarios[number];
