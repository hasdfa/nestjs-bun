const maxDepth = 5_000;

/** Every level needs an opening and a closing character, so shorter texts need no check. */
export const maxShallowJson = maxDepth * 2;

/** Bun can take seconds to stringify a small value with more than 10,000 levels, which replies and logs may echo. */
export function isTooDeep(json: string): boolean {
  if (json.length <= maxShallowJson) return false;
  let openers = 0;
  for (const opener of '[{') {
    for (let at = json.indexOf(opener); at !== -1 && openers <= maxDepth; at = json.indexOf(opener, at + 1)) openers++;
  }
  if (openers <= maxDepth) return false;
  let depth = 0;
  let quoted = false;
  for (let index = 0; index < json.length; index++) {
    const code = json.charCodeAt(index);
    if (quoted) {
      if (code === 0x5c) index++; // backslash
      else if (code === 0x22) quoted = false;
    } else if (code === 0x22) {
      quoted = true;
    } else if (code === 0x5b || code === 0x7b) { // [ or {
      if (++depth > maxDepth) return true;
    } else if (code === 0x5d || code === 0x7d) {
      depth--;
    }
  }
  return false;
}
