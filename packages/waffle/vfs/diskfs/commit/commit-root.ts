import { BLOCK_SIZE, type CommitReceipt } from "../../types.js"
import type { AllocatorSnapshot, DiskfsAllocator } from "../allocator.js"
import type { CowBTree } from "../btree.js"
import type { FreeIntervalRecord } from "../codec.js"
import type { ExtentDisk } from "../disk.js"
import type { EpochBlocks } from "./epoch-blocks.js"
import {
  EXTENT_SIZE,
  FORMAT_MAJOR_V1,
  LifecycleState,
  SUPERBLOCK_HEADER_LENGTH,
  SUPPORTED_COMPAT_FEATURES,
  SUPPORTED_INCOMPAT_FEATURES,
  SUPPORTED_RO_COMPAT_FEATURES,
  encodeSuperblockSlot,
} from "../format.js"
import { encodeRootRecordWithCrc, type DiskfsRoots } from "../root-record.js"

export interface DiskfsCommitRootInput {
  readonly uuid: Uint8Array
  readonly rootPbn: bigint
  readonly rootIncarnation: bigint
  readonly activeSlot: 0 | 1
  readonly commitSequence: bigint
  readonly nextIno: bigint
  readonly nextIncarnation: bigint
  readonly mutationSeq: bigint
  readonly ownerEpoch: bigint
  readonly allocatedBlocks: bigint
  readonly highWaterMark: bigint
  readonly roots: DiskfsRoots
  readonly borrowedBlocks: number
}

export interface DiskfsCommitRoot {
  /** Encoded RootRecord page destined for `rootPbn`. */
  readonly rootPage: Uint8Array
  /** Encoded superblock slot naming the new RootRecord. */
  readonly slotBytes: Uint8Array
  readonly targetSlot: 0 | 1
  readonly nextSequence: bigint
  readonly borrowedBlocks: number
}

/** Encode the next RootRecord and the superblock slot that publishes it into the inactive slot. */
export function encodeDiskfsCommitRoot(input: DiskfsCommitRootInput): DiskfsCommitRoot {
  const { page: rootPage, crc } = encodeRootRecordWithCrc({
    version: FORMAT_MAJOR_V1,
    incarnation: input.rootIncarnation,
    nextIno: input.nextIno,
    nextIncarnation: input.nextIncarnation,
    mutationSeq: input.mutationSeq,
    ownerEpoch: input.ownerEpoch,
    allocatedBlocks: input.allocatedBlocks,
    highWaterMark: input.highWaterMark,
    roots: input.roots,
    borrowedBlocks: input.borrowedBlocks,
  })
  const nextSequence = input.commitSequence + 1n
  const slotBytes = encodeSuperblockSlot({
    majorVersion: FORMAT_MAJOR_V1,
    headerLength: SUPERBLOCK_HEADER_LENGTH,
    uuid: input.uuid,
    commitSequence: nextSequence,
    rootRef: {
      pbn: input.rootPbn,
      incarnation: input.rootIncarnation,
      crc,
    },
    blockSize: BLOCK_SIZE,
    extentSize: EXTENT_SIZE,
    compatFeatures: SUPPORTED_COMPAT_FEATURES,
    highWaterMark: input.highWaterMark,
    roCompatFeatures: SUPPORTED_RO_COMPAT_FEATURES,
    incompatFeatures: SUPPORTED_INCOMPAT_FEATURES,
    lifecycle: LifecycleState.ACTIVE,
  })
  return {
    rootPage,
    slotBytes,
    targetSlot: input.activeSlot === 0 ? 1 : 0,
    nextSequence,
    borrowedBlocks: input.borrowedBlocks,
  }
}

/** Inputs for serializing allocator trees, encoding the next root, and writing pending blocks. */
export interface DiskfsEpochWriteInput {
  readonly uuid: Uint8Array
  readonly allocator: DiskfsAllocator
  readonly btree: CowBTree
  readonly blocks: EpochBlocks
  readonly roots: DiskfsRoots
  readonly maxBlocks: bigint
  readonly reuseFirst: boolean
  readonly activeSlot: 0 | 1
  readonly commitSequence: bigint
  readonly nextIno: bigint
  readonly allocIncarnation: () => bigint
  readonly currentNextIncarnation: () => bigint
  readonly mutationSeq: bigint
  readonly ownerEpoch: bigint
  readonly borrowedBlocks: () => number
  readonly pendingGcFree?: readonly FreeIntervalRecord[]
}

/** Serialize allocator trees, encode the next RootRecord, and write the epoch's pending blocks. */
export async function writeDiskfsCommitEpoch(
  input: DiskfsEpochWriteInput,
): Promise<DiskfsCommitRoot> {
  const rootInc = input.allocIncarnation()
  const serialized = await input.allocator.prepareAndSerializeCommit({
    btree: input.btree,
    existingExtentsRoot: input.roots.extents,
    existingFreeRoot: input.roots.freeIntervals,
    excludeExtents: input.blocks.excludedExtents,
    reuseFirst: input.reuseFirst,
    maxBlocks: input.maxBlocks,
    pendingGcFree: input.pendingGcFree,
  })
  input.roots.extents = serialized.extents
  input.roots.freeIntervals = serialized.freeIntervals
  input.roots.reservedIntervals = serialized.reservedIntervals
  const root = encodeDiskfsCommitRoot({
    uuid: input.uuid,
    rootPbn: serialized.rootPbn,
    rootIncarnation: rootInc,
    activeSlot: input.activeSlot,
    commitSequence: input.commitSequence,
    nextIno: input.nextIno,
    nextIncarnation: input.currentNextIncarnation(),
    mutationSeq: input.mutationSeq,
    ownerEpoch: input.ownerEpoch,
    allocatedBlocks: input.allocator.currentAllocatedBlocks,
    highWaterMark: input.allocator.currentHighWaterMark,
    roots: input.roots,
    borrowedBlocks: input.borrowedBlocks(),
  })
  input.blocks.place(serialized.rootPbn, root.rootPage)
  await input.blocks.write()
  return root
}

/**
 * The root barrier. Once called, the disk may observe the new root, so any failure must fault the
 * volume until it is reopened and recovered.
 */
export function publishDiskfsCommitRootBarrier(
  disk: ExtentDisk,
  commitSequence: bigint,
  root: DiskfsCommitRoot,
): Promise<void> {
  return disk.publishRoot(commitSequence, root.targetSlot, root.slotBytes)
}

/**
 * One working epoch: the mutations applied between two freezes. Its outcome settles once, with the
 * receipt of the root that contains it, or with an error when it rolls back or its barrier fails.
 */
export interface Epoch {
  readonly outcome: Promise<CommitReceipt>
  readonly resolve: (receipt: CommitReceipt) => void
  readonly reject: (error: unknown) => void
  /** Resolves when the epoch stops being the working epoch: frozen or discarded. */
  readonly retired: Promise<void>
  readonly retire: () => void
}

export function openEpoch(): Epoch {
  let resolve!: (receipt: CommitReceipt) => void
  let reject!: (error: unknown) => void
  let retire!: () => void
  const outcome = new Promise<CommitReceipt>((res, rej) => {
    resolve = res
    reject = rej
  })
  const retired = new Promise<void>((res) => {
    retire = res
  })
  // A rolled-back epoch nobody synced is not an unhandled failure.
  outcome.catch(() => undefined)
  return { outcome, resolve, reject, retired, retire }
}

/** A frozen epoch whose root barrier is in flight. Mutations keep running while it waits. */
export interface CommitBarrier {
  readonly epoch: Epoch
  readonly receipt: CommitReceipt
}

export interface CommittedSnapshot {
  readonly activeSlot: 0 | 1
  readonly commitSequence: bigint
  readonly nextIno: bigint
  readonly nextIncarnation: bigint
  readonly mutationSeq: bigint
  readonly ownerEpoch: bigint
  readonly allocator: AllocatorSnapshot
  readonly roots: DiskfsRoots
  readonly openOrphanCount: number
  readonly persistedStageCount: number
}

const SyncStepKind = {
  DONE: "done",
  JOIN: "join",
  WAIT: "wait",
  SKIP: "skip",
} as const

type SyncStep =
  | { readonly kind: typeof SyncStepKind.DONE; readonly receipt: CommitReceipt }
  | { readonly kind: typeof SyncStepKind.JOIN; readonly epoch: Epoch }
  | {
      readonly kind: typeof SyncStepKind.WAIT
      readonly barrier: CommitBarrier
      readonly target: Epoch
    }
  | { readonly kind: typeof SyncStepKind.SKIP }

export interface DiskfsSyncHost {
  readonly readOnlyDriver: boolean
  readonly working: () => Epoch
  readonly barrier: () => CommitBarrier | undefined
  readonly dirty: () => boolean
  readonly isHolding: () => boolean
  readonly faultRollbackPending: () => boolean
  assertSyncable(): void
  durableReceipt(): CommitReceipt
  /** On the chain: if the volume faulted, return to the last root that landed. */
  settleFault(): Promise<void>
  /** Freeze the working epoch and start its barrier; a failure leaves the epoch uncommitted. */
  startCommit(): Promise<CommitBarrier>
  runSerializedCommit<T>(fn: () => Promise<T>): Promise<T>
}

/**
 * Single commit coordinator. Freezes the dirty epoch on the commit chain, then waits for its
 * root barrier off the chain, so mutations keep running while storage flushes. A concrete write
 * waits for its own epoch. A whole-volume sync picks its target when it reaches the chain.
 */
export async function runDiskfsSync(
  host: DiskfsSyncHost,
  writeWatermark?: Promise<CommitReceipt>,
): Promise<CommitReceipt> {
  if (writeWatermark && writeWatermark !== host.working().outcome) {
    return awaitEpochOutcome(host, writeWatermark)
  }
  if (!writeWatermark) host.assertSyncable()
  if (host.readOnlyDriver) return host.durableReceipt()
  const receipt = await runSyncLoop(host, writeWatermark && host.working(), false)
  return receipt ?? host.durableReceipt()
}

/**
 * Best-effort whole-volume sync for background kernel callers. Skips starting a commit while the
 * disk gate is holding (e.g. during or after storage park) so queued wakes never wedge the commit
 * chain at a closed gate; leaves dirty state intact for reattach.
 */
export async function runDiskfsBackgroundSync(
  host: DiskfsSyncHost,
): Promise<CommitReceipt | undefined> {
  host.assertSyncable()
  if (host.isHolding()) return undefined
  if (host.readOnlyDriver) return host.durableReceipt()
  return runSyncLoop(host, undefined, true)
}

async function runSyncLoop(
  host: DiskfsSyncHost,
  initialTarget: Epoch | undefined,
  skipIfHolding: boolean,
): Promise<CommitReceipt | undefined> {
  let target = initialTarget
  for (;;) {
    if (skipIfHolding) {
      host.assertSyncable()
      if (host.isHolding()) return undefined
    }
    const pending = target
    const turn = host.runSerializedCommit(() => executeSyncStep(host, pending, skipIfHolding))
    const step = await unlessEpochRetired(turn, pending)
    if (step.kind === SyncStepKind.SKIP) return undefined
    if (step.kind === SyncStepKind.DONE) return step.receipt
    if (step.kind === SyncStepKind.JOIN) return awaitEpochOutcome(host, step.epoch.outcome)
    target = step.target
    // Wake when the barrier ahead settles, or as soon as another turn freezes the target.
    await Promise.race([step.barrier.epoch.outcome.catch(() => undefined), step.target.retired])
  }
}

function unlessEpochRetired(turn: Promise<SyncStep>, target: Epoch | undefined): Promise<SyncStep> {
  if (!target) return turn
  const join: SyncStep = { kind: SyncStepKind.JOIN, epoch: target }
  return Promise.race([turn, target.retired.then(() => join)])
}

async function executeSyncStep(
  host: DiskfsSyncHost,
  pending: Epoch | undefined,
  skipIfHolding: boolean,
): Promise<SyncStep> {
  const working = host.working()
  if (pending && pending !== working) return { kind: SyncStepKind.JOIN, epoch: pending }
  // A fault, such as lost storage, answers before the rollback it caused.
  host.assertSyncable()
  if (skipIfHolding && host.isHolding()) return { kind: SyncStepKind.SKIP }
  const barrier = host.barrier()
  const target = pending ?? (host.dirty() ? working : barrier?.epoch)
  if (!target) return { kind: SyncStepKind.DONE, receipt: host.durableReceipt() }
  if (target !== working) return { kind: SyncStepKind.JOIN, epoch: target }
  if (barrier) return { kind: SyncStepKind.WAIT, barrier, target }
  return { kind: SyncStepKind.JOIN, epoch: (await host.startCommit()).epoch }
}

export async function awaitEpochOutcome(
  host: DiskfsSyncHost,
  outcome: Promise<CommitReceipt>,
): Promise<CommitReceipt> {
  try {
    return await outcome
  } catch (err) {
    if (host.faultRollbackPending()) {
      await host.runSerializedCommit(() => host.settleFault())
    }
    throw err
  }
}
