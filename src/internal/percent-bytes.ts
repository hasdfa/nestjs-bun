/** Decodes percent escapes of a Latin-1 string to bytes, for charsets other than UTF-8. */
export function percentBytes(value: string) {
  return Buffer.from(value.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))), 'latin1');
}
