function encodedWidth(point: number): number {
  if (point < 0x80 || (point >= 0xdc80 && point <= 0xdcff)) return 1
  if (point < 0x800) return 2
  return point < 0x10000 ? 3 : 4
}

export function pathByteLength(path: string): number {
  let bytes = 0
  for (let at = 0; at < path.length; at++) {
    const point = path.codePointAt(at)!
    bytes += encodedWidth(point)
    if (point >= 0x10000) at++
  }
  return bytes
}

/** Write a canonical string's byte prefix, including partial UTF-8 sequences on truncation. */
export function writePathBytes(path: string, output: Uint8Array): number {
  let written = 0
  for (let at = 0; at < path.length && written < output.length; at++) {
    const point = path.codePointAt(at)!
    const width = encodedWidth(point)
    if (width === 1) {
      output[written++] = point & 0xff
      continue
    }
    const shift = (width - 1) * 6
    output[written++] = ((0xff << (8 - width)) & 0xff) | (point >> shift)
    for (let bits = shift - 6; bits >= 0 && written < output.length; bits -= 6)
      output[written++] = 0x80 | ((point >> bits) & 0x3f)
    if (width === 4) at++
  }
  return written
}
