/**
 * An `fsync` that answers 0 says that all of it lasts, also what an owner before has left and no flush has covered. So each
 * block that a failed flush has lost was written again by then. Only when the device does not give such a block any more
 * there is nothing to write. If the mount has found that block in the volume, the page has to hear first that saved changes may
 * be missing. For one that the mount itself has written nothing can be told, and no `fsync` may answer 0.
 */

/** A block that a failed flush has lost. */
export interface Loss {
  readonly block: number
  /** What was written there. Reads show it until the power goes. */
  readonly bytes: Uint8Array
  /** The device did not give it any more, and the page has heard that changes may be missing. Since when, in ms since 1970. */
  readonly told?: number
  /** What the mount showed that the page heard it from. */
  readonly shown?: string
  /** The power went, and took it. Nobody may have heard of that yet, when a mount goes by a commit without knowing that this is missing. */
  readonly isGone: boolean
  /** What the page had heard of it before such a mount. That one has to tell of it anew, but a power cut can bring back what was then. */
  readonly before?: Loss | undefined
}

/** What is somewhere in this block. */
type BytesOf = (block: number) => Uint8Array
const has = (bytesOf: BytesOf, { block, bytes }: Loss): boolean =>
  Buffer.compare(bytesOf(block), bytes) === 0

/**
 * One record for each of these blocks. It ends when the disk has the block for certain after all, when something else is written
 * there, and when a mount finds the block in another file or page than before, because then nobody needs any more what it had.
 * Whoever loses it after that has no excuse.
 */
export class Losses {
  private readonly records: Map<number, Loss>
  constructor(records: Iterable<readonly [number, Loss]> = []) {
    this.records = new Map(records)
  }
  copy(): Losses {
    return new Losses(this.records)
  }

  get size(): number {
    return this.records.size
  }
  get all(): readonly Loss[] {
    return Array.from(this.records.values())
  }
  of(block: number): Loss | undefined {
    return this.records.get(block)
  }

  add(block: number, shown: BytesOf): void {
    if (!this.records.has(block))
      this.records.set(block, { block, bytes: shown(block), isGone: false })
  }
  /** A power cut has taken it before any mount could find it. */
  miss(block: number, bytes: Uint8Array): void {
    const loss = this.records.get(block)
    const before = loss?.told === undefined ? loss?.before : loss
    this.records.set(block, { block, bytes, isGone: true, before })
  }
  /** The page hears of it. */
  tell(block: number, told: number, shown: string): void {
    this.records.set(block, { ...this.records.get(block)!, told, shown })
  }

  /** Something was written there. The same bytes can be lost once more. */
  wrote(blocks: Iterable<number>, shown: BytesOf): void {
    for (const block of blocks) {
      const loss = this.records.get(block)
      if (loss && !has(shown, loss)) this.records.delete(block)
    }
  }
  /** A mount finds something new there, maybe with the same bytes. Nobody has heard anything of that. */
  renewed(blocks: Iterable<number>, shown: BytesOf): void {
    for (const block of blocks) if (this.records.delete(block)) this.add(block, shown)
  }
  /** The disk has got something for certain. */
  saved(there: BytesOf): void {
    for (const loss of this.all) if (has(there, loss)) this.records.delete(loss.block)
  }
  /** The power went. A block that nobody was told of is no loss that a mount may show. */
  cut(there: BytesOf): void {
    for (const loss of this.all) {
      const heard = loss.told === undefined ? loss.before : loss
      if (heard === undefined || has(there, loss)) this.records.delete(loss.block)
      else this.records.set(loss.block, { ...heard, isGone: true })
    }
  }
}
