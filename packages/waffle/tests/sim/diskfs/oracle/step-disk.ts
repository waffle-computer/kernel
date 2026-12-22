import { FaultingMemoryDisk } from "../../../../vfs/diskfs/disk.js"
import {
  BLOCKS_PER_EXTENT,
  decodeSuperblockSlot,
  packPbn,
  unpackPbn,
  type BlockAddress,
} from "../../../../vfs/diskfs/format.js"
import { decodeRootRecord } from "../../../../vfs/diskfs/root-record.js"
import { Errno, VfsErrnoError } from "../../../../vfs/errno.js"
import type { ReserveSize } from "../../../../vfs/diskfs/reserve-file.js"
import { BLOCK_SIZE } from "../../../../vfs/types.js"
import {
  DiskFaultKind,
  DiskStepKind,
  FAULTS_OF_STEP,
  type DiskStep,
  type DiskSteps,
} from "./disk-steps.js"
import type { SiteRoom } from "./site-room.js"

/** A root as the volume handed it to the disk, before the disk did anything with it. */
export interface PublishedRoot {
  readonly commitSequence: bigint
  /** The last mutation the root says it covers. */
  readonly mutationSeq: bigint
}

export interface UnflushedWrite {
  readonly address: BlockAddress
  readonly bytes: Uint8Array
}

/**
 * Which writes that no flush covered are on the disk after a crash. Real storage may keep any of
 * them, in any order, so whoever crashes the disk chooses.
 */
export type SurvivingWrites = (write: UnflushedWrite) => boolean

export interface StepDiskOptions {
  /** Told of every root before it takes effect, in the order the volume publishes them. */
  readonly onPublish?: (root: PublishedRoot) => void
  /** The site whose quota the volume shares. Without one there is always room. */
  readonly site?: SiteRoom
  /** Told of a root once it is durable, before the volume hears of it. */
  readonly onLanded?: (root: PublishedRoot) => void
  /** Told that a root failed. It may still be on the disk. */
  readonly onRootFailed?: () => void
  /** Told of every request that fails, before the volume hears of it. */
  readonly onFault?: (fault: DiskFaultKind) => void
  /** Told that the disk is gone for good. */
  readonly onLost?: () => void
}

type FaultOutcome = DiskFaultKind | undefined

/**
 * The shipped fault disk, with every request under the control of a `DiskSteps`. It has no
 * randomness and no timing of its own.
 */
export class StepDisk extends FaultingMemoryDisk {
  /** Why every request fails from now on. */
  loss: Error | undefined
  /** How many requests have failed on purpose. */
  injected = 0
  /** Set where the volume can hold room back. */
  readonly holdReserve?: (size?: ReserveSize) => Promise<number>
  readonly extentLengths?: (extents: readonly number[]) => Promise<readonly number[]>
  private readonly unflushed = new Map<bigint, UnflushedWrite>()

  constructor(
    private readonly steps: DiskSteps,
    private readonly options: StepDiskOptions = {},
  ) {
    super()
    const { site } = options
    if (!site) return
    this.holdReserve = async (size) => {
      let held = 0
      await this.run({ kind: DiskStepKind.RESERVE }, async () => {
        held = this.claim(() => site.holdReserve(size))
      })
      return held
    }
    this.extentLengths = async (extents) => site.lengthsOf(extents)
  }

  /** The disk goes away while nobody asks it for anything, as when a person clears the site's data. */
  lose(): void {
    if (this.loss) return
    this.loss = injected("loss of the disk")
    this.options.onLost?.()
  }

  /** Whether the disk is gone, as the shipped one tells the volume. */
  get faulted(): boolean {
    return this.loss !== undefined
  }

  /** A disk under new steps that holds exactly what `image` holds. */
  static async fromImage(
    image: FaultingMemoryDisk,
    steps: DiskSteps,
    options: StepDiskOptions = {},
  ): Promise<StepDisk> {
    const disk = new StepDisk(steps, options)
    await disk.load(image)
    return disk
  }

  /** Changes whenever a crash without surviving writes would leave a different image. */
  durableVersion = 0
  /** Changes with every write, flushed or not. */
  version = 0

  /** How many blocks a crash without surviving writes would leave. */
  get durableBlocks(): number {
    const counts = this.listDurableExtentIds().map((extent) =>
      this.durableBlockCountInExtent(extent),
    )
    return counts.reduce((sum, count) => sum + count, 0)
  }

  get unflushedCount(): number {
    return this.unflushed.size
  }

  override async provisionExtent(extent: number): Promise<void> {
    await this.run({ kind: DiskStepKind.PROVISION, extent }, async () => {
      this.claim(() => this.options.site?.reach(extent, 1))
      this.durableVersion++
      await super.provisionExtent(extent)
    })
  }

  override async read(address: BlockAddress, into: Uint8Array): Promise<void> {
    await this.run({ kind: DiskStepKind.READ, address }, () => super.read(address, into))
  }

  override async readMeta(slot: 0 | 1, into: Uint8Array): Promise<void> {
    await this.run({ kind: DiskStepKind.READ_META, slot }, () => super.readMeta(slot, into))
  }

  override async write(address: BlockAddress, bytes: Uint8Array): Promise<void> {
    await this.run({ kind: DiskStepKind.WRITE, address }, async (fault) => {
      if (fault !== DiskFaultKind.SHORT_WRITE) return this.store(address, bytes)
      const half = new Uint8Array(BLOCK_SIZE).fill(0xa5)
      half.set(bytes.subarray(0, BLOCK_SIZE / 2))
      await this.store(address, half)
      throw injected("short block write")
    })
  }

  override async publishRoot(
    expectedSequence: bigint,
    slot: 0 | 1,
    bytes: Uint8Array,
  ): Promise<void> {
    const commitSequence = expectedSequence + 1n
    const root = await this.describeRoot(bytes)
    if (root) this.options.onPublish?.(root)
    const step: DiskStep = { kind: DiskStepKind.PUBLISH, slot, commitSequence }
    const publishing = this.run(step, async (fault) => {
      this.faults.failDataFlush = fault === DiskFaultKind.DATA_FLUSH
      this.faults.failMetaWrite = fault === DiskFaultKind.META_WRITE
      this.faults.tearMetaSlotNext = fault === DiskFaultKind.TORN_SLOT
      this.faults.failMetaFlush = fault === DiskFaultKind.META_FLUSH
      this.durableVersion++
      const flushes = this.flushCount
      try {
        await super.publishRoot(expectedSequence, slot, bytes)
      } finally {
        if (this.flushCount !== flushes) this.unflushed.clear()
      }
    })
    try {
      await publishing
    } catch (error) {
      this.options.onRootFailed?.()
      throw error
    }
    if (root) this.options.onLanded?.(root)
  }

  override async truncateExtent(extent: number, blockCount: number): Promise<void> {
    await this.run({ kind: DiskStepKind.TRUNCATE, extent, blockCount }, async () => {
      this.durableVersion++
      this.forget(extent, blockCount)
      await super.truncateExtent(extent, blockCount)
      this.options.site?.truncate(extent, blockCount)
    })
  }

  override async reclaimExtent(extent: number): Promise<void> {
    await this.run({ kind: DiskStepKind.RECLAIM, extent }, async () => {
      this.durableVersion++
      this.forget(extent, 0)
      await super.reclaimExtent(extent)
      this.options.site?.remove(extent)
    })
  }

  override async close(): Promise<void> {
    await this.run({ kind: DiskStepKind.CLOSE }, () => super.close())
  }

  /**
   * What a crash now would leave, with the unflushed writes that `survives` keeps. This disk is
   * not changed, so a run can look at the image of every step and still go on.
   */
  async crashImage(survives: SurvivingWrites = () => false): Promise<FaultingMemoryDisk> {
    const image = this.cloneAfterCrash()
    const kept = Array.from(this.unflushed.values()).filter(survives)
    if (kept.length === 0) return image
    for (const { address, bytes } of kept) await image.write(address, bytes)
    await flushDataOnly(image)
    return image.cloneAfterCrash()
  }

  /** Ask before the effect, apply it, and ask again before the caller hears of it. */
  private async run(step: DiskStep, effect: (fault: FaultOutcome) => Promise<void>): Promise<void> {
    if (this.loss) throw this.loss
    const fault = await this.steps.before(step)
    if (this.loss) throw this.loss
    if (fault !== undefined) this.injected++
    if (fault === DiskFaultKind.LOST) {
      this.lose()
      throw this.loss
    }
    if (fault !== undefined && !FAULTS_OF_STEP[step.kind].includes(fault)) {
      throw new Error(`A ${step.kind} request cannot fail with ${fault}`)
    }
    try {
      if (fault === DiskFaultKind.REFUSED) throw injected(`${step.kind} failure`)
      if (fault === DiskFaultKind.QUOTA) {
        throw new VfsErrnoError(Errno.ENOSPC, "Injected quota exhaustion")
      }
      await effect(fault)
    } finally {
      await this.steps.reply(step)
      if (fault !== undefined) this.options.onFault?.(fault)
    }
    if (fault === DiskFaultKind.REPLY_LOST) throw injected(`${step.kind} reply loss`)
  }

  private async store(address: BlockAddress, bytes: Uint8Array): Promise<void> {
    this.claim(() => this.options.site?.reach(address.extent, address.block + 1))
    this.version++
    await super.write(address, bytes)
    this.unflushed.set(packPbn(address), { address, bytes: new Uint8Array(bytes) })
  }

  /** What the site has no room for, this disk has no room for. */
  private claim<T>(room: () => T): T {
    try {
      return room()
    } catch (error) {
      this.options.onFault?.(DiskFaultKind.QUOTA)
      throw error
    }
  }

  private forget(extent: number, fromBlock: number): void {
    for (const [pbn, { address }] of this.unflushed) {
      if (address.extent === extent && address.block >= fromBlock) this.unflushed.delete(pbn)
    }
  }

  /** The root record a slot names. A slot or record that does not decode describes nothing. */
  private async describeRoot(slot: Uint8Array): Promise<PublishedRoot | undefined> {
    const superblock = decodeSuperblockSlot(slot)
    if (!superblock) return undefined
    const page = new Uint8Array(BLOCK_SIZE)
    try {
      await super.read(unpackPbn(superblock.rootRef.pbn), page)
      const { mutationSeq } = decodeRootRecord(page, superblock.rootRef)
      return { commitSequence: superblock.commitSequence, mutationSeq }
    } catch {
      return undefined
    }
  }

  private async load(image: FaultingMemoryDisk): Promise<void> {
    for (const extent of image.listDurableExtentIds()) {
      await super.provisionExtent(extent)
      for (const { address, bytes } of await readDurableBlocks(image, extent)) {
        await super.write(address, bytes)
      }
    }
    // The meta file is still empty, so this only makes the blocks durable.
    await super.publishRoot(0n, 0, new Uint8Array(BLOCK_SIZE))
    for (const slot of [0, 1] as const) {
      const bytes = new Uint8Array(BLOCK_SIZE)
      await image.readMeta(slot, bytes)
      this.overwriteDurableMeta(slot, bytes)
    }
    this.readCount = 0
    this.writeCount = 0
    this.flushCount = 0
    this.publishCount = 0
  }
}

function injected(what: string): VfsErrnoError {
  return new VfsErrnoError(Errno.EIO, `Injected ${what}`)
}

/** Make the pending blocks of `disk` durable and leave its roots as they are. */
async function flushDataOnly(disk: FaultingMemoryDisk): Promise<void> {
  let newest = 0n
  for (const slot of [0, 1] as const) {
    const bytes = new Uint8Array(BLOCK_SIZE)
    await disk.readMeta(slot, bytes)
    const sequence = decodeSuperblockSlot(bytes)?.commitSequence ?? 0n
    if (sequence > newest) newest = sequence
  }
  disk.faults.failMetaWrite = true
  await disk.publishRoot(newest, 0, new Uint8Array(BLOCK_SIZE)).catch(() => undefined)
}

/** Every block of one extent. Blocks are handed out from the start, so the scan ends early. */
async function readDurableBlocks(
  image: FaultingMemoryDisk,
  extent: number,
): Promise<UnflushedWrite[]> {
  const blocks: UnflushedWrite[] = []
  const count = image.durableBlockCountInExtent(extent)
  for (let block = 0; block < BLOCKS_PER_EXTENT && blocks.length < count; block++) {
    const bytes = new Uint8Array(BLOCK_SIZE)
    const address = { extent, block }
    const present = await image.read(address, bytes).then(
      () => true,
      () => false,
    )
    if (present) blocks.push({ address, bytes })
  }
  return blocks
}
