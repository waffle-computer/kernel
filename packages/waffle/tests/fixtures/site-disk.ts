import { sizeReserve } from "../../vfs/diskfs/reserve-file.js"
import { FaultingMemoryDisk } from "../../vfs/diskfs/index.js"
import type { ExtentDisk, ExtentWriteBatchItem } from "../../vfs/diskfs/disk.js"
import type { BlockAddress } from "../../vfs/diskfs/format.js"
import { Errno, VfsErrnoError } from "../../vfs/index.js"
import { BLOCK_SIZE } from "../../vfs/types.js"

export const FULL = "storage is full"
export const noRoom = () => new VfsErrnoError(Errno.ENOSPC, FULL)

/** Whether `step` succeeded. Only a lack of room may refuse it. */
export async function accepted(step: Promise<unknown>): Promise<boolean> {
  try {
    await step
    return true
  } catch (error) {
    if (error instanceof VfsErrnoError && error.errno === Errno.ENOSPC) return false
    throw error
  }
}

/** A repeatable generator (mulberry32), so a failing seed fails again. */
export function randomFrom(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below
  }
}

/**
 * A volume's storage on a site with room for `blocks` blocks. Like OPFS, the site counts the length
 * each extent file reached, and the reserve at its full length. A batch that does not fit is refused.
 */
export class SiteDisk implements ExtentDisk {
  readonly backend = "memory"
  readonly readOnly = false
  faulted = false
  blocks = Number.POSITIVE_INFINITY
  reserved = 0
  /** Every size the reserve was given. */
  readonly held: number[] = []
  /** How often it was to grow and there was no room. */
  refused = 0
  measurements = 0
  /** Set only where the volume can hold room back. */
  readonly holdReserve: ExtentDisk["holdReserve"]
  /** Each is called before such a request, and may throw what the request then fails with. */
  onReserve: (() => void | Promise<void>) | undefined
  onReclaim: (() => void) | undefined
  onWrite: (() => void) | undefined
  onRead: (() => void) | undefined
  /** Called when a root is about to be published, which waits for the answer. */
  beforePublish: (() => Promise<void>) | undefined
  onPublished: (() => void) | undefined

  constructor(
    reserving: boolean,
    private readonly memory = new FaultingMemoryDisk(),
    private readonly lengths = new Map<number, number>(),
  ) {
    if (!reserving) return
    this.holdReserve = async (bytes) => {
      if (this.onReserve) await this.onReserve()
      return sizeReserve(this.reserved * BLOCK_SIZE, bytes, (size) =>
        this.resizeReserve(size / BLOCK_SIZE),
      )
    }
  }

  async extentLengths(extents: readonly number[]): Promise<number[]> {
    this.measurements++
    return extents.map((id) => this.lengths.get(id) ?? 0)
  }

  get used(): number {
    return Array.from(this.lengths.values()).reduce(
      (total, length) => total + length,
      this.reserved,
    )
  }

  get free(): number {
    return this.blocks - this.used
  }

  /** The same site after the program is gone, with a volume that does or does not hold room back. */
  cloneAfterCrash(reserving = this.holdReserve !== undefined): SiteDisk {
    const next = new SiteDisk(reserving, this.memory.cloneAfterCrash(), new Map(this.lengths))
    next.blocks = this.blocks
    next.reserved = reserving ? this.reserved : 0
    return next
  }

  private resizeReserve(blocks: number): void {
    if (blocks - this.reserved > Math.max(0, this.free)) {
      this.refused++
      throw noRoom()
    }
    this.reserved = blocks
    this.held.push(blocks)
  }

  async writeBatch(items: readonly ExtentWriteBatchItem[]): Promise<void> {
    this.onWrite?.()
    const reached = new Map(this.lengths)
    let added = 0
    for (const { address } of items) {
      const length = reached.get(address.extent) ?? 0
      added += Math.max(0, address.block + 1 - length)
      reached.set(address.extent, Math.max(length, address.block + 1))
    }
    if (added > this.free) throw noRoom()
    for (const [extent, length] of reached) this.lengths.set(extent, length)
    return this.memory.writeBatch(items)
  }

  write(address: BlockAddress, bytes: Uint8Array): Promise<void> {
    return this.writeBatch([{ address, bytes }])
  }

  async truncateExtent(extent: number, blocks: number): Promise<void> {
    await this.memory.truncateExtent(extent, blocks)
    this.lengths.set(extent, Math.min(blocks, this.lengths.get(extent) ?? 0))
  }

  async reclaimExtent(extent: number): Promise<void> {
    this.onReclaim?.()
    await this.memory.reclaimExtent(extent)
    this.lengths.delete(extent)
  }

  async publishRoot(...args: Parameters<ExtentDisk["publishRoot"]>): Promise<void> {
    await this.beforePublish?.()
    await this.memory.publishRoot(...args)
    this.onPublished?.()
  }

  async read(address: BlockAddress, into: Uint8Array): Promise<void> {
    this.onRead?.()
    return this.memory.read(address, into)
  }

  /** A new extent's file begins with one block. */
  async provisionExtent(extent: number): Promise<void> {
    if (!this.lengths.has(extent)) {
      if (this.free < 1) throw noRoom()
      this.lengths.set(extent, 1)
    }
    return this.memory.provisionExtent(extent)
  }

  readMeta(slot: 0 | 1, into: Uint8Array): Promise<void> {
    return this.memory.readMeta(slot, into)
  }

  close(): Promise<void> {
    return this.memory.close()
  }
}
