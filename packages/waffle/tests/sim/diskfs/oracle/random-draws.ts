import type { InodeId } from "../../../../vfs/types.js"
import { nameOf } from "./harness.js"

/** Answers a number below its argument. */
export type Choose = (below: number) => number

export const ROOT_INODE: InodeId = 1n
/** Older files are mostly gone, and asking for them is refused. */
const RECENT_FILES = 8
const FILE_NAMES = ["a", "b", "c", "d", "e"]
/** One byte for the plainest choice, then around the inline limit, a block edge and a few blocks. */
export const SIZES = [1, 0, 200, 256, 257, 4095, 4096, 4097, 9000, 20_000]

/** The arguments of random work, drawn from `choose` alone. */
export class RandomDraws {
  /** Everything a volume was given so far. Some of it is gone again. */
  readonly directories: InodeId[] = [ROOT_INODE]
  readonly files: InodeId[] = []
  private opCount = 0

  constructor(readonly choose: Choose) {}

  one<T>(values: readonly T[]): T {
    return values[this.choose(values.length)]!
  }

  /** The files the volume was given last. */
  recentFiles(): readonly InodeId[] {
    return this.files.slice(-RECENT_FILES)
  }

  file(): InodeId {
    return this.one(this.recentFiles())
  }

  parent(): InodeId {
    return this.one(this.directories)
  }

  name(): Uint8Array {
    return nameOf(this.one(FILE_NAMES))
  }

  names(): readonly string[] {
    return FILE_NAMES
  }

  bytes(): Uint8Array {
    return new Uint8Array(this.one(SIZES)).fill(1 + this.choose(250))
  }

  durable(): boolean {
    return this.choose(2) === 0
  }

  /** An operation number, sometimes one that was used before. */
  opId(): { readonly opId?: string } {
    if (this.choose(2) === 0) return {}
    if (this.choose(4) > 0) this.opCount++
    return { opId: `op-${this.opCount}` }
  }

  newOpId(prefix: string): string {
    return `${prefix}-${this.opCount++}`
  }
}
