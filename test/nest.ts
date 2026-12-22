import * as common from '@nestjs/common';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
export const { version: nestVersion } = require('@nestjs/core/package.json') as { version: string };
// Look inside the resolved package: a bare deep import can fall back to another installed Nest.
const coreFile = (path: string) => existsSync(join(dirname(require.resolve('@nestjs/core/package.json')), path));
export const nestMajor = Number(nestVersion.split('.')[0]);
export const features = {
  sseSignal: 'SseSignal' in common,
  cookies: 'Cookies' in common,
  pipeRejectionMarker: coreFile('router/rejected-by-pipes.js'),
};

export const nestAtLeast = (minimum: string) => Bun.semver.order(nestVersion, minimum) >= 0;
