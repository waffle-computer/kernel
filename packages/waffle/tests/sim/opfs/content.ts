/** A file of one byte repeated, so that a whole one is told from a damaged one at a glance. */
export interface Content {
  readonly byte: number
  readonly size: number
}

/** Small enough to be kept with the file's name. */
export const TINY: Content = { byte: 9, size: 1 }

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

/** Enough for a workspace to collect what is left of it soon after it is gone. */
export const LARGE: Content = { byte: 3, size: 1_200_000 }
