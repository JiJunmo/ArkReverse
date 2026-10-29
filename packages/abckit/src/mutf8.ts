/** Decode the modified UTF-8 byte representation used by Panda/ABC strings.
 * Returns undefined for malformed or non-canonical input. The result length is measured in UTF-16 code units. */
export function decodeModifiedUtf8Base64(value: string, expectedUtf16Length?: number): string | undefined {
  let bytes: Uint8Array;
  try { bytes = Buffer.from(value, "base64"); }
  catch { return undefined; }
  const units: number[] = [];
  for (let index = 0; index < bytes.length;) {
    const first = bytes[index++]!;
    if (first >= 0x01 && first <= 0x7f) { units.push(first); continue; }
    if (first >= 0xc0 && first <= 0xdf) {
      const second = bytes[index++];
      if (second === undefined || (second & 0xc0) !== 0x80) return undefined;
      const unit = ((first & 0x1f) << 6) | (second & 0x3f);
      if (unit === 0) {
        if (first !== 0xc0 || second !== 0x80) return undefined;
      } else if (unit < 0x80) return undefined;
      units.push(unit); continue;
    }
    if (first >= 0xe0 && first <= 0xef) {
      const second = bytes[index++]; const third = bytes[index++];
      if (second === undefined || third === undefined || (second & 0xc0) !== 0x80 || (third & 0xc0) !== 0x80)
        return undefined;
      const unit = ((first & 0x0f) << 12) | ((second & 0x3f) << 6) | (third & 0x3f);
      if (unit < 0x800) return undefined;
      units.push(unit); continue;
    }
    return undefined;
  }
  if (expectedUtf16Length !== undefined && units.length !== expectedUtf16Length) return undefined;
  let result = "";
  for (let index = 0; index < units.length; index += 4096)
    result += String.fromCharCode(...units.slice(index, index + 4096));
  return result;
}
