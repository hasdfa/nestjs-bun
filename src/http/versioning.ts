import { VERSION_NEUTRAL, VersioningType } from '@nestjs/common';
import type { VersioningOptions } from '@nestjs/common';
import type { VersionValue } from '@nestjs/common/interfaces/version-options.interface.js';
import type { Handler } from './router.js';

// Accept header parsing ported from Nest platform-node (MIT).
const splitOutsideQuotes = (value: string, separator: ',' | ';'): string[] => {
  const parts: string[] = [];
  let start = 0;
  let isQuoted = false;
  const len = value.length;
  for (let index = 0; index < len; index++) {
    const character = value[index];
    if (isQuoted && character === '\\') {
      index++;
    } else if (character === '"') {
      isQuoted = !isQuoted;
    } else if (character === separator && !isQuoted) {
      parts.push(value.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
};

function getMediaTypeVersion(
  acceptHeader: string | undefined,
  key: string,
): string | undefined {
  const mediaRanges = splitOutsideQuotes(acceptHeader ?? '', ',');

  for (const mediaRange of mediaRanges) {
    const [, ...parameters] = splitOutsideQuotes(mediaRange, ';');
    for (const parameter of parameters) {
      const trimmedParameter = parameter.trim();
      if (trimmedParameter.startsWith(key)) {
        const version = trimmedParameter.slice(key.length);
        if (version.startsWith('"') && version.endsWith('"')) {
          return version.slice(1, -1).replace(/\\([\s\S])/g, '$1');
        }
        return version;
      }
    }
  }
  return undefined;
}

// Nest platform-node uses next() when the version filter does not match.
export function versionFilter(handler: Function, version: VersionValue, options: VersioningOptions): Handler {
  if (version === VERSION_NEUTRAL || options.type === VersioningType.URI) {
    return (req, res, next) => handler(req, res, next);
  }
  const versions = Array.isArray(version) ? version : [version];
  return (req, res, next) => {
    let values: Array<string | typeof VERSION_NEUTRAL>;
    if (options.type === VersioningType.CUSTOM) {
      const version = options.extractor(req);
      values = Array.isArray(version) ? version : [version];
    } else {
      const version = options.type === VersioningType.HEADER
        ? req.headers[options.header.toLowerCase()]
        : getMediaTypeVersion(req.headers.accept, options.key);
      values = [version ?? VERSION_NEUTRAL];
    }
    return values.some(value => versions.includes(value)) ? handler(req, res, next) : next();
  };
}
