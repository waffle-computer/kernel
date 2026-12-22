/** A file of one byte repeated, so that a whole one is told from a damaged one at a glance. */
export interface Content {
  readonly byte: number
  readonly size: number
}

export function bytesOf({ byte, size }: Content): Uint8Array {
  return new Uint8Array(size).fill(byte)
}

export function nameOf({ byte, size }: Content): string {
  return `${size} of ${byte}`
}

/** What `nameOf` calls a file with these bytes. */
export function describe(bytes: Uint8Array): string {
  const byte = bytes[0] ?? 0
  const odd = bytes.findIndex((each) => each !== byte)
  const name = nameOf({ byte, size: bytes.length })
  return odd < 0 ? name : `${name}, but ${bytes[odd]} at ${odd}`
}
