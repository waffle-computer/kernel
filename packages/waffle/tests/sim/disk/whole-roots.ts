/** A volume keeps its root records at the front of its first two pages. */
export const ROOT_BYTES = 128
/** A block of the volume is as long as a page of the operating system. */
export const BLOCK = 4096
/** Its first two words. Here once more on purpose, so that another format cannot pass unseen. */
const ROOT_MAGIC = [0x6666_6157, 0x5346_656c] as const

/**
 * The root record that a write brings, or nothing when it is about something else. Where the device could not read the place, the
 * store writes all of its block, with zeros behind the record. No other whole block belongs there.
 */
export function recordIn(from: Uint8Array, at: number): Uint8Array | undefined {
  if (at !== 0 && at !== BLOCK) return undefined
  if (from.length === ROOT_BYTES) return from
  if (from.length !== BLOCK) return undefined
  const record = from.slice(0, ROOT_BYTES)
  const words = new Int32Array(record.buffer)
  const isRecord = ROOT_MAGIC.every((word, index) => words[index] === word)
  return isRecord && from.subarray(ROOT_BYTES).every((byte) => byte === 0) ? record : undefined
}

/**
 * The root records that somebody has wanted to write, by their bytes. One of them is whole in the file when all of its bytes
 * are there, in however many parts they came. So this says nothing that the store itself would have to be right about.
 */
export class WholeRoots {
  private readonly wanted = new Set<string>()

  /** Whoever only blanks the place wants no record there. */
  want(record: Uint8Array): void {
    if (record.some((byte) => byte !== 0)) this.wanted.add(record.join(" "))
  }
  /** `bytes` begin where a root record has its place. */
  isWhole(bytes: Uint8Array): boolean {
    return this.wanted.has(bytes.subarray(0, ROOT_BYTES).join(" "))
  }
}
