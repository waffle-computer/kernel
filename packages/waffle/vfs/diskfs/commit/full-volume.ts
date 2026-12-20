import { BLOCK_SIZE, MutationKind, type InodeId, type PreparedMutation } from "../../types.js"
import { Errno, VfsErrnoError } from "../../errno.js"
import type { FilesystemUsage } from "../../kernel/statfs.js"
import type { DiskfsAllocator } from "../allocator.js"
import { diskfsEffectiveBlockLimit, diskfsUsage } from "../block-budget.js"
import { publicationFault, type ExtentDisk } from "../disk.js"
import { encodeFileBlockKey } from "../keys.js"
import type { DiskInode } from "../codec.js"
import { type FailedCommit, fitsFullVolume, isNoSpace, mayGrow } from "./failed-commit.js"

/** The most room kept back from operations that add data: 1 MiB, of the 2 GiB a volume has. */
const MOST_SLACK_BLOCKS = 256n
const SLACK_DIVISOR = 64n

/** The part of the time that collections for refused operations may take, if nothing was deleted. */
const COLLECT_SHARE = 1 / 20

/** About what a file without data takes in the trees: its inode, its name and the links to both. */
const FILE_RECORD_BYTES = 256

/** An inode counts its blocks in 512-byte units. */
const SECTOR_BYTES = 512

/** Check the actual range on a sparse file. Only a failed allocation pays for these lookups. */
async function overwrites(
  tx: Extract<PreparedMutation, { kind: typeof MutationKind.WRITE }>,
  host: FullVolumeHost,
): Promise<boolean> {
  if (tx.append) return false
  const end = tx.offset + BigInt(tx.bytes.byteLength)
  const inode = await host.load(tx.inode)
  if (!inode || end > inode.size) return false
  if (inode.inlineData || inode.blocks * BigInt(SECTOR_BYTES) >= inode.size) return true
  const block = BigInt(BLOCK_SIZE)
  for (let page = tx.offset / block; page * block < end; page++) {
    if (!(await host.hasPage(encodeFileBlockKey(tx.inode, page)))) return false
  }
  return true
}

/**
 * A growth attempt still failed after collection. Another scan of every tree is expensive, and
 * metadata commits alone need not free anything. Only skip the scan, never the allocation itself.
 * The delay bounds how long an estimate can hide a chance to reclaim a block.
 */
export class RefusedGrowth {
  private readonly expiresAt: number

  /** The demand includes any headroom the operation must leave untouched. */
  constructor(
    private readonly bytes: number,
    collectMs: number,
    readonly revisionsOpen: boolean,
  ) {
    this.expiresAt = performance.now() + collectMs / COLLECT_SHARE
  }

  /** Whether a collection may satisfy this demand. */
  mayFit(bytes: number, freed: number): boolean {
    return bytes < this.bytes || freed >= BLOCK_SIZE || performance.now() > this.expiresAt
  }
}

interface FullVolumeHost {
  readonly maxBlocks: bigint
  readonly allocator: DiskfsAllocator
  readonly disk: ExtentDisk
  recoveryItems(): number
  commitTail(): Promise<void>
  /** Also latches a newly discovered disk fault and schedules its rollback. */
  faulted(): boolean
  retired(): boolean
  hasOpenRevisions(): boolean
  hasPage(key: Uint8Array): Promise<boolean>
  dirty(): boolean
  load(inode: InodeId): Promise<DiskInode | undefined>
  failure(): FailedCommit | undefined
  waiting(): number
  retryCommit(): Promise<void>
  drop(failure?: FailedCommit): Promise<number>
  collect(cause: unknown): Promise<boolean> | undefined
}

/**
 * Space accounting, admission and retries for one volume. Growth leaves room for the
 * copy-on-write pages that deletes and small updates need until the next collection. This changes
 * only the allocator ceiling. The site's quota reserve still belongs to CommitRoom.
 */
export class FullVolume {
  /** Blocks the next growth operation must leave free, even when no operation is running. */
  private readonly slackBlocks: bigint
  private growing = false
  private refused: RefusedGrowth | undefined
  private revisionDrops = 0
  /** Estimate since the last refusal. The operation savepoint restores it on rollback. */
  private freedBytes = 0

  constructor(private readonly host: FullVolumeHost) {
    const share = host.maxBlocks / SLACK_DIVISOR
    this.slackBlocks = share < MOST_SLACK_BLOCKS ? share : MOST_SLACK_BLOCKS
  }

  /** Capture the current freed-byte estimate for an operation savepoint. */
  captureFreedBytes(): number {
    return this.freedBytes
  }

  /** Restore a savepointed freed-byte estimate when an operation rolls back. */
  restoreFreedBytes(bytes: number): void {
    this.freedBytes = bytes
  }

  /** The current mutation, commit or recovery turn sets the allocator's ceiling. */
  blockLimit(inRecovery: boolean, inCommit: boolean): bigint {
    const slack = this.growing ? this.slackBlocks : 0n
    return this.effectiveLimit(slack, inRecovery, inCommit)
  }

  private effectiveLimit(slack: bigint, inRecovery = false, inCommit = false): bigint {
    const limit = diskfsEffectiveBlockLimit({
      maxBlocks: this.host.maxBlocks,
      inRecovery,
      inCommit,
      freeBlockCount: this.host.allocator.freeBlockCount,
      recoveryItems: this.host.recoveryItems(),
    })
    return limit - slack
  }

  /**
   * Observe the current tail without extending it or holding a read epoch. A park can finish
   * ahead of us. Check its gate in the same turn as the counters and rejoin the tail on wake.
   */
  statfs(): Promise<FilesystemUsage> {
    const { host } = this
    return host.commitTail().then(() => {
      const faulted = host.faulted()
      const loss = host.disk.loss
      if (loss) throw loss
      const parked = host.disk.waitIfParked?.()
      if (faulted) throw publicationFault(host.disk)
      if (host.retired()) throw new VfsErrnoError(Errno.EIO, "Volume retired")
      if (parked) return parked.then(() => this.statfs())
      return diskfsUsage(host.allocator, host.maxBlocks, this.effectiveLimit(this.slackBlocks))
    })
  }

  /** Run `attempt`, which may add data. It undoes what it did when it fails. */
  async grow<T>(attempt: () => Promise<T>): Promise<T> {
    this.growing = true
    try {
      return await attempt()
    } finally {
      this.growing = false
    }
  }

  /** A failed commit limits growth until its waiting writes have landed. */
  async admitGrowth(failure: FailedCommit): Promise<void> {
    if (!failure.retryDueForWrite()) throw failure.cause
    await this.host.retryCommit()
  }

  private fits(tx: PreparedMutation): Promise<boolean> {
    return fitsFullVolume(tx, async (ino) => (await this.host.load(ino))?.size)
  }

  private async admitMutation(tx: PreparedMutation, failure: FailedCommit): Promise<void> {
    if (!(await this.fits(tx))) return this.admitGrowth(failure)
    // Even deletes rewrite pages. Drop the superseded blocks waiting in memory.
    if (failure.dropDue(this.host.waiting())) await this.host.drop(failure)
  }

  /** On the chain: apply `tx` with `attempt`, and make room for it if there is none. */
  async apply<T>(tx: PreparedMutation, attempt: () => Promise<T>): Promise<T> {
    const failure = this.host.failure()
    if (failure) await this.admitMutation(tx, failure)
    if (!mayGrow(tx)) return this.keep(attempt)
    try {
      return await this.grow(attempt)
    } catch (error) {
      if (!isNoSpace(error)) throw error
      if (tx.kind === MutationKind.TRUNCATE && (await this.fits(tx))) {
        return this.keep(attempt)
      }
      if (tx.kind === MutationKind.WRITE && (await overwrites(tx, this.host))) {
        return this.keep(attempt, tx.bytes.byteLength)
      }
      const bytes = tx.kind === MutationKind.WRITE ? tx.bytes.byteLength : 0
      const demand = bytes + Number(this.slackBlocks) * BLOCK_SIZE
      return this.retry(error, demand, () => this.grow(attempt))
    }
  }

  /** Overwrites can use the headroom, but still need a new copy of each touched block. */
  async keep<T>(attempt: () => Promise<T>, overwriteBytes?: number): Promise<T> {
    try {
      return await attempt()
    } catch (error) {
      if (!isNoSpace(error)) throw error
      if (overwriteBytes !== undefined) return this.retry(error, overwriteBytes, attempt)
      if (!(await this.makeRoom(error))) throw error
    }
    return attempt()
  }

  /** A delete may reuse unreachable pending blocks. It must never publish other unsaved work. */
  private async makeRoom(error: unknown): Promise<boolean> {
    const failure = this.host.failure()
    if (failure || this.host.dirty()) return (await this.host.drop(failure)) > 0
    return (await this.host.collect(error)) ?? false
  }

  /** One collection policy for growth and in-place writes, after trying their respective ceilings. */
  private async retry<T>(cause: unknown, bytes: number, attempt: () => Promise<T>): Promise<T> {
    if (this.refused && !this.refused.mayFit(bytes, this.freedBytes)) throw cause
    const drops = this.revisionDrops
    const startedAt = performance.now()
    if (!(await this.host.collect(cause))) throw cause
    const tookMs = performance.now() - startedAt
    try {
      return await attempt()
    } catch (error) {
      // A pin can disappear after the trace but before its root lands or the retry fails.
      if (isNoSpace(error) && drops === this.revisionDrops) {
        this.freedBytes = 0
        this.refused = new RefusedGrowth(bytes, tookMs, this.host.hasOpenRevisions())
      }
      throw error
    }
  }

  /** Count data, inline bytes and directory entries, including links to a surviving inode. */
  noteChanged(previous: DiskInode | undefined, next: DiskInode): void {
    if (!this.refused || !previous) return
    if (previous.nlink > next.nlink) this.freedBytes += FILE_RECORD_BYTES
    if (previous.blocks > next.blocks) {
      this.freedBytes += Number(previous.blocks - next.blocks) * SECTOR_BYTES
    }
    if (previous.inlineData && next.inlineData) {
      this.freedBytes += Math.max(0, previous.inlineData.byteLength - next.inlineData.byteLength)
    }
  }

  /** A file was deleted. Without its inode at hand, it may have been large. */
  noteDeleted(inode: DiskInode | undefined): void {
    if (!this.refused) return
    if (!inode) {
      this.freedBytes += BLOCK_SIZE
      return
    }
    this.freedBytes +=
      FILE_RECORD_BYTES + Number(inode.blocks) * SECTOR_BYTES + (inode.inlineData?.byteLength ?? 0)
  }

  noteRevisionClosed(): void {
    this.revisionDrops++
    if (this.refused?.revisionsOpen) this.refused = undefined
  }
}
