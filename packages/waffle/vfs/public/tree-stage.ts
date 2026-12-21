import { objectFreeze } from "../../proc/intrinsics/core.js"
import type { SealedExternalLinkRef } from "../diskfs/public-ops.js"
import { VfsEngine } from "../engine.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { VfsOpenFile } from "../ofd.js"
import type { VfsRootedFilesystem } from "../rooted.js"
import { TmpfsBudget, TmpfsDriver } from "../tmpfs.js"
import type {
  BytePath,
  DirectoryEntry,
  FilesystemDriver,
  InodeId,
  MountId,
  VolumeId,
} from "../types.js"
import type { RootedFilesystem, SealedTree, TreeStage } from "./types.js"

/**
 * Lifecycle words of the staged file, staged tree and sealed tree state machines. Each machine
 * uses its own subset; the table is frozen because guest code shares the Worker realm.
 */
export const StageState = objectFreeze({
  OPEN: "open",
  WRITING: "writing",
  FINISHED: "finished",
  SEALING: "sealing",
  SEALED: "sealed",
  CONSUMED: "consumed",
  RELEASED: "released",
  ABORTING: "aborting",
  ABORTED: "aborted",
} as const)

export type StageStateOf<K extends keyof typeof StageState> = (typeof StageState)[K]

export interface TreeStageLinkContext {
  readonly parentOwnerId: symbol
  readonly parentEngine: VfsEngine
  readonly parentMountId: MountId
  readonly parentDriver: FilesystemDriver
  readonly stagingDriver: TmpfsDriver
  readonly externalLinks: Map<InodeId, SealedExternalLinkRef>
  readonly retainedInodes: InodeId[]
  readonly openIterators: Set<AsyncIterator<readonly DirectoryEntry[]>>
  runStageOp<T>(fn: () => Promise<T>): Promise<T>
}

interface TreeStageInternals {
  readonly ownerId: symbol
  readonly mountId: MountId
  readonly volume: VolumeId
  readonly parentDriver: FilesystemDriver
  readonly stagingDriver: TmpfsDriver
  readonly stagingEngine: VfsEngine
  stagingRoot: RootedFilesystem
  readonly openFiles: Set<VfsOpenFile>
  readonly openIterators: Set<AsyncIterator<readonly DirectoryEntry[]>>
  readonly externalLinks: Map<InodeId, SealedExternalLinkRef>
  readonly retainedInodes: InodeId[]
  opChain: Promise<void>
  pinsReleased: boolean
  state: StageStateOf<"OPEN" | "SEALING" | "SEALED" | "ABORTING" | "ABORTED">
}

export interface SealedTreeInternals {
  readonly ownerId: symbol
  readonly mountId: MountId
  readonly volume: VolumeId
  readonly parentDriver: FilesystemDriver
  readonly identity: string
  readonly snapshot: TmpfsDriver
  readonly externalLinks: ReadonlyMap<InodeId, SealedExternalLinkRef>
  readonly releasePins: () => void
  inFlightPublishes: number
  releaseRequested: boolean
  state: StageStateOf<"SEALED" | "CONSUMED" | "RELEASED">
}

const TREE_STAGE_REGISTRY = new WeakMap<TreeStage, TreeStageInternals>()
const SEALED_TREE_REGISTRY = new WeakMap<SealedTree, SealedTreeInternals>()

let nextTreeIdentitySeq = 1n

export function getOwnedSealedTree(
  tree: SealedTree,
  ownerId: symbol,
  mountId: MountId,
): SealedTreeInternals {
  const sealed = SEALED_TREE_REGISTRY.get(tree)
  if (!sealed || sealed.ownerId !== ownerId || sealed.mountId !== mountId) {
    throw new VfsErrnoError(Errno.EXDEV, "SealedTree does not belong to this mount")
  }
  return sealed
}

export function finishSealedTreePublish(sealed: SealedTreeInternals): void {
  sealed.inFlightPublishes--
  if (sealed.inFlightPublishes > 0) return
  if (sealed.state !== StageState.CONSUMED && !sealed.releaseRequested) return
  if (sealed.state !== StageState.CONSUMED) sealed.state = StageState.RELEASED
  sealed.releasePins()
}

export async function closeTrackedOpenFiles(openFiles: Set<VfsOpenFile>): Promise<void> {
  for (const fd of Array.from(openFiles)) {
    openFiles.delete(fd)
    await fd.close().catch(() => {})
  }
}

async function closeTrackedIterators(
  openIterators: Set<AsyncIterator<readonly DirectoryEntry[]>>,
): Promise<void> {
  for (const iter of Array.from(openIterators)) {
    openIterators.delete(iter)
    await iter.return?.().catch(() => {})
  }
}

function createSerializedReaddirIterator(
  runOp: <T>(fn: () => Promise<T>) => Promise<T>,
  openIterators: Set<AsyncIterator<readonly DirectoryEntry[]>>,
  inner: VfsRootedFilesystem,
  path: BytePath,
  options?: { readonly pageEntries?: number },
): AsyncIterator<readonly DirectoryEntry[]> {
  let innerIter: AsyncIterator<readonly DirectoryEntry[]> | undefined
  let closed = false
  const detachAndCloseInner = async (): Promise<void> => {
    if (!innerIter) return
    const it = innerIter
    innerIter = undefined
    openIterators.delete(it)
    await it.return?.().catch(() => {})
  }
  const pullOnePage = async (): Promise<IteratorResult<readonly DirectoryEntry[]>> => {
    if (closed) return { value: undefined, done: true }
    if (!innerIter) {
      innerIter = inner.readdir(path, options)[Symbol.asyncIterator]()
      openIterators.add(innerIter)
    }
    let step: IteratorResult<readonly DirectoryEntry[]>
    try {
      step = await innerIter.next()
    } catch (err) {
      closed = true
      await detachAndCloseInner()
      throw err
    }
    if (step.done || closed) {
      closed = true
      await detachAndCloseInner()
      return { value: undefined, done: true }
    }
    return step
  }
  const closeIter = async (): Promise<IteratorResult<readonly DirectoryEntry[]>> => {
    closed = true
    await detachAndCloseInner()
    return { value: undefined, done: true }
  }
  return {
    next(): Promise<IteratorResult<readonly DirectoryEntry[]>> {
      if (closed) return Promise.resolve({ value: undefined, done: true })
      return runOp(pullOnePage)
    },
    return: closeIter,
    async throw(err?: unknown): Promise<IteratorResult<readonly DirectoryEntry[]>> {
      await closeIter()
      throw err
    },
  }
}

export function createSerializedReaddirIterable(
  runOp: <T>(fn: () => Promise<T>) => Promise<T>,
  openIterators: Set<AsyncIterator<readonly DirectoryEntry[]>>,
  inner: VfsRootedFilesystem,
  path: BytePath,
  options?: { readonly pageEntries?: number },
): AsyncIterable<readonly DirectoryEntry[]> {
  return {
    [Symbol.asyncIterator]: () =>
      createSerializedReaddirIterator(runOp, openIterators, inner, path, options),
  }
}

export async function createTreeStageHandle(
  parent: {
    readonly ownerId: symbol
    readonly engine: VfsEngine
    readonly mountId: MountId
    readonly volume: VolumeId
    readonly driver: FilesystemDriver
  },
  createStagingRoot: (
    stagingEngine: VfsEngine,
    innerRoot: VfsRootedFilesystem,
    stagingDriver: TmpfsDriver,
    openFiles: Set<VfsOpenFile>,
    linkContext: TreeStageLinkContext,
  ) => RootedFilesystem,
): Promise<TreeStage> {
  const stagingDriver = new TmpfsDriver({
    budget: new TmpfsBudget(16 * 1024 * 1024),
    rootMode: 0o755,
  })
  const stagingEngine = new VfsEngine()
  await stagingEngine.mount({ at: "/", driver: stagingDriver })
  const innerRoot = await stagingEngine.openRoot("/")
  const openFiles = new Set<VfsOpenFile>()
  const openIterators = new Set<AsyncIterator<readonly DirectoryEntry[]>>()
  const externalLinks = new Map<InodeId, SealedExternalLinkRef>()
  const retainedInodes: InodeId[] = []
  const state: TreeStageInternals = {
    ownerId: parent.ownerId,
    mountId: parent.mountId,
    volume: parent.volume,
    parentDriver: parent.driver,
    stagingDriver,
    stagingEngine,
    stagingRoot: undefined as unknown as RootedFilesystem,
    openFiles,
    openIterators,
    externalLinks,
    retainedInodes,
    opChain: Promise.resolve(),
    pinsReleased: false,
    state: StageState.OPEN,
  }
  // Serialize ALL stage reads, mutations, seal, and abort strictly FIFO:
  // admission is checked synchronously before enqueueing so ops admitted prior to seal()/abort()
  // always run to completion before waitForStageDrain() resolves.
  const runStageOp = <T>(fn: () => Promise<T>): Promise<T> => {
    if (state.state !== StageState.OPEN) {
      return Promise.reject(new VfsErrnoError(Errno.EBADF, "TreeStage is no longer open"))
    }
    const next = state.opChain.then(fn)
    state.opChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }
  const waitForStageDrain = (): Promise<void> => state.opChain
  const releasePins = (): void => {
    if (state.pinsReleased) return
    state.pinsReleased = true
    for (const ino of state.retainedInodes) {
      state.parentDriver.releaseOpen(ino)
    }
    state.retainedInodes.length = 0
  }
  state.stagingRoot = createStagingRoot(stagingEngine, innerRoot, stagingDriver, openFiles, {
    parentOwnerId: parent.ownerId,
    parentEngine: parent.engine,
    parentMountId: parent.mountId,
    parentDriver: parent.driver,
    stagingDriver,
    externalLinks,
    retainedInodes,
    openIterators,
    runStageOp,
  })

  const treeStage: TreeStage = {
    get root(): RootedFilesystem {
      return state.stagingRoot
    },
    async seal(): Promise<SealedTree> {
      if (state.state !== StageState.OPEN) {
        throw new VfsErrnoError(Errno.EINVAL, `TreeStage cannot seal in state ${state.state}`)
      }
      state.state = StageState.SEALING
      await waitForStageDrain()
      await closeTrackedIterators(state.openIterators)
      await closeTrackedOpenFiles(state.openFiles)
      state.stagingDriver.sealAllInodes()
      await state.stagingRoot.close()
      state.state = StageState.SEALED
      const identity = `sealed-tree-${nextTreeIdentitySeq++}`
      const sealedInternals: SealedTreeInternals = {
        ownerId: state.ownerId,
        mountId: state.mountId,
        volume: state.volume,
        parentDriver: state.parentDriver,
        identity,
        snapshot: state.stagingDriver,
        externalLinks: state.externalLinks,
        releasePins,
        inFlightPublishes: 0,
        releaseRequested: false,
        state: StageState.SEALED,
      }
      const sealed: SealedTree = {
        identity,
        async release(): Promise<void> {
          if (sealedInternals.state === StageState.RELEASED) return
          sealedInternals.releaseRequested = true
          if (sealedInternals.inFlightPublishes > 0) return
          if (sealedInternals.state !== StageState.CONSUMED) {
            sealedInternals.state = StageState.RELEASED
          }
          sealedInternals.releasePins()
        },
      }
      SEALED_TREE_REGISTRY.set(sealed, sealedInternals)
      return sealed
    },
    async abort(): Promise<void> {
      if (state.state !== StageState.OPEN) return
      state.state = StageState.ABORTING
      await waitForStageDrain()
      await closeTrackedIterators(state.openIterators)
      await closeTrackedOpenFiles(state.openFiles)
      await state.stagingRoot.close()
      state.state = StageState.ABORTED
      releasePins()
    },
  }
  TREE_STAGE_REGISTRY.set(treeStage, state)
  return treeStage
}
