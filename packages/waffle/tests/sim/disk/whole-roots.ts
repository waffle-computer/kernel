/** A volume keeps its root records at the front of its first two pages. */
export const ROOT_BYTES = 128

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
