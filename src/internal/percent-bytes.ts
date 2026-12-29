function hexDigit(code: number) {
  if (code >= 48 && code <= 57) return code - 48;
  const lower = code | 32;
  return lower >= 97 && lower <= 102 ? lower - 87 : -1;
}

/** Decodes percent escapes of a Latin-1 string to bytes, for charsets other than UTF-8. */
export function percentBytes(value: string) {
  const bytes = Buffer.from(value, 'latin1');
  const first = value.indexOf('%');
  if (first === -1) return bytes;
  let write = first;
  for (let read = first; read < value.length; read++) {
    if (value.charCodeAt(read) === 37 && read + 2 < value.length) {
      const high = hexDigit(value.charCodeAt(read + 1));
      const low = hexDigit(value.charCodeAt(read + 2));
      if (high >= 0 && low >= 0) {
        bytes[write++] = high * 16 + low;
        read += 2;
        continue;
      }
    }
    bytes[write++] = bytes[read];
  }
  return bytes.subarray(0, write);
}
