import type { CommitBarrier } from "./commit/commit-root.js"
import { EXTENT_STATE_ACTIVE, type DiskInode, type ExtentStateRecord } from "./codec.js"
import { isNoSpace } from "./commit/failed-commit.js"
import { BLOCK_SIZE } from "../types.js"
import { GcMode, GcPacer, type GcPacerOptions } from "./gc-pacer.js"
import type { InodeId } from "../types.js"
import type { SpaceReserve } from "./commit/space-reserve.js"

/** How long after a commit landed the volume takes its reserve, so a first write never waits for it. */
const RESERVE_DELAY_MS = 1_000
/** The longest wait after attempts that found no more room to hold. */
const MAX_RESERVE_DELAY_MS = 30_000

/** An inode counts its blocks in 512-byte units. */
const SECTORS_PER_BLOCK = 8n

/** What the schedule needs from a writable diskfs volume. */
export interface DiskfsGcScheduleHost {
  readonly maxBlocks: bigint
  usedBlocks(): bigint
  listExtents(): readonly ExtentStateRecord[]
  /** Writes or stage appends no commit holds yet: a collection that failed would drop them. */
  hasUncommittedWork(): boolean
  /** Open and not faulted, after syncing the disk's fault latch. */
  isHealthy(): boolean
  /** Release has begun: no new collection may start ahead of its final sync. */
  isClosing(): boolean
  barrierInFlight(): boolean
  /**
   * On the commit chain: settle the barrier, drain in-flight reads, rotate the fallback slot so
   * it stops pinning the latest commit's garbage, then trace and collect.
   */
  collect(reclaimEmptyExtents: boolean): Promise<void>
  /** An inode as the last commit saved it, also one whose root is still landing. */
  savedInode(ino: InodeId): Promise<DiskInode | undefined>
  /** Start an empty commit chain turn; its tail runs `runDue()`. */
  wake(): void
}

/**
 * Runs the collections the pacer asks for (`gc-pacer.ts`) on a volume's commit chain. A
 * collection starts only at the tail of a chain turn, when nothing is uncommitted and no root
 * barrier is in flight: its commits then carry no one's unsynced work, and it never holds the
 * chain waiting on a barrier while storage flushes.
 */
export class DiskfsGcSchedule {
  private readonly host: DiskfsGcScheduleHost
  private readonly pacer: GcPacer
  /** Data blocks deletes and truncations dropped from cached inodes: a pacing hint only. */
  private droppedBlocks = 0n
  private readonly reserve: SpaceReserve
  private reserveTimer: ReturnType<typeof setTimeout> | undefined
  private reserveDue = false
  /** The volume is mounted. Until then only crash recovery commits. */
  private started = false
  private reserveDelayMs = RESERVE_DELAY_MS
  /** Saved blocks deletes and truncations dropped since the last collection, which would free them. */
  private savedBlocksDropped = 0n
  /** For files cut since the last commit: how many of their saved blocks are left. */
  private readonly savedBlocksLeft = new Map<InodeId, bigint>()

  constructor(
    host: DiskfsGcScheduleHost,
    reserve: SpaceReserve,
    options: GcPacerOptions | undefined,
  ) {
    this.host = host
    this.reserve = reserve
    this.pacer = new GcPacer(
      {
        usedBlocks: () => host.usedBlocks(),
        capacityBlocks: () => host.maxBlocks,
        liveBlocksAtLastGc: () => this.liveBlocksAtLastGc(),
        hasEmptyExtents: () => this.hasEmptyExtents(),
        droppedBlocks: () => this.droppedBlocks,
        wake: () => host.wake(),
      },
      options,
    )
  }

  start(): void {
    this.started = true
    this.pacer.start()
  }

  stop(): void {
    this.pacer.stop()
    clearTimeout(this.reserveTimer)
    this.reserveDue = false
  }

  /** Count blocks a file lost (`blocks` is in 512-byte units). Uncached inodes go uncounted. */
  async noteDroppedBlocks(previous: DiskInode | undefined, nextBlocks: bigint): Promise<void> {
    if (!previous || previous.blocks <= nextBlocks) return
    this.droppedBlocks += (previous.blocks - nextBlocks) / SECTORS_PER_BLOCK
    const { ino } = previous
    const left = this.savedBlocksLeft.get(ino) ?? (await this.host.savedInode(ino))?.blocks ?? 0n
    if (left <= nextBlocks) return
    this.savedBlocksDropped += (left - nextBlocks) / SECTORS_PER_BLOCK
    this.savedBlocksLeft.set(ino, nextBlocks)
  }

  /** A commit was written in full, and only its root is left to land. */
  noteFrozenCommit(): void {
    this.savedBlocksLeft.clear()
  }

  /**
   * Off the chain, when a root lands: bookkeeping only. A collection that came due (or stayed
   * due behind the barrier) gets a chain turn.
   */
  noteLandedCommit(): void {
    this.pacer.noteCommit()
    this.scheduleReserve()
    if (this.pacer.due) this.host.wake()
  }

  private scheduleReserve(): void {
    if (this.reserveTimer !== undefined || this.host.isClosing() || !this.reserve.wanting) return
    this.reserveTimer = setTimeout(() => {
      this.reserveTimer = undefined
      this.reserveDue = true
      this.host.wake()
    }, this.reserveDelayMs)
    ;(this.reserveTimer as { unref?: () => void }).unref?.()
  }

  /** At the tail of every commit chain turn: what came due and may run now. */
  async runDue(): Promise<void> {
    await this.collectIfDue()
    if (!this.reserveDue || !this.canRun()) return
    this.reserveDue = false
    // Without all of it, the next commit that lands asks again.
    const more = await this.reserve.take().catch(() => false)
    this.reserveDelayMs = more
      ? RESERVE_DELAY_MS
      : Math.min(2 * this.reserveDelayMs, MAX_RESERVE_DELAY_MS)
  }

  /**
   * On the chain: run `commit`. If it finds no room although a saved file was deleted or cut since
   * the last collection, lend it as much of the reserve as that will free and run it again; once it
   * lands, collect and take the reserve back.
   */
  async commitWithReserve(commit: () => Promise<CommitBarrier>): Promise<CommitBarrier> {
    try {
      return await commit()
    } catch (error) {
      if (!isNoSpace(error) || !(await this.lendReserve())) throw error
    }
    try {
      const barrier = await commit()
      await barrier.epoch.outcome
      if (this.canRun()) await this.collectWithReserve().catch(() => undefined)
      return barrier
    } finally {
      if (!this.host.isClosing()) await this.reserve.take().catch(() => undefined)
    }
  }

  private async lendReserve(): Promise<boolean> {
    // Recovery only frees space, so no new data can take the room, and it has to land to mount.
    if (!this.started) return this.reserve.release().catch(() => false)
    if (this.savedBlocksDropped === 0n) return false
    return this.reserve.lend(Number(this.savedBlocksDropped) * BLOCK_SIZE).catch(() => false)
  }

  /** A collection commits too, and what waited may have taken all the room that was lent. */
  private async collectWithReserve(): Promise<void> {
    await this.reserve.release()
    await this.collect(GcMode.QUIET)
  }

  private canRun(): boolean {
    const { host } = this
    if (host.hasUncommittedWork() || !host.isHealthy()) return false
    return !host.isClosing() && !host.barrierInFlight()
  }

  /** A busy collection stays due; a quiet one is owed. */
  private async collectIfDue(): Promise<void> {
    const mode = this.pacer.due
    if (!mode) return
    if (this.host.hasUncommittedWork()) {
      this.pacer.deferQuiet()
      return
    }
    if (!this.canRun()) return
    // A failed collection leaves the committed state as it was; the next goal retries.
    await this.collect(mode).catch(() => undefined)
  }

  /**
   * In a mutation's chain turn, after it rolled back: answer an `ENOSPC` with one collection and
   * report whether to retry. Only when nothing else is uncommitted, so the collection's commits
   * never carry (or, failing, discard) anyone's unsynced work; otherwise the writer gets the
   * `ENOSPC`, and a `sync()` before retrying lets the next attempt collect. A barrier in flight
   * is awaited on the chain first (rare path: the frozen prefix's blocks become reclaimable only
   * once it lands).
   */
  async collectBeforeRetry(error: unknown): Promise<boolean> {
    if (!isNoSpace(error)) return false
    if (!this.host.isHealthy() || this.host.hasUncommittedWork()) return false
    await this.collect(GcMode.QUIET)
    return true
  }

  private async collect(mode: GcMode): Promise<void> {
    this.pacer.collectionStarted()
    try {
      await this.host.collect(mode === GcMode.QUIET)
      this.savedBlocksDropped = 0n
      this.reserveDelayMs = RESERVE_DELAY_MS
    } finally {
      this.pacer.collectionFinished(mode)
    }
  }

  /** Live blocks the last collection found, as persisted per extent. */
  private liveBlocksAtLastGc(): bigint {
    let live = 0n
    for (const ext of this.host.listExtents()) live += BigInt(ext.liveBlocks)
    return live
  }

  private hasEmptyExtents(): boolean {
    return this.host
      .listExtents()
      .some(
        (ext) =>
          ext.extentId !== 0 &&
          ext.state === EXTENT_STATE_ACTIVE &&
          ext.liveBlocks === 0 &&
          ext.allocatedBlocks > 0,
      )
  }
}
