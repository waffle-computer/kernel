import type { SlotGrant } from "./grant.js"
import { onlineCpuCount } from "../../core/control/thread-limits.js"
import type { KernelSystemInfo } from "../../core/filesystem.js"
import {
  openRequestedWasiRights,
  RIGHTS_ALL,
  RIGHTS_SET_MODE,
  type AliasRightsPair,
} from "../../core/rights.js"
import { encodeBytePath } from "../bytes.js"
import type { RetainedDirRef, VfsEngine } from "../engine.js"
import { Errno, VfsErrnoError } from "../errno.js"
import {
  type ContextKey,
  ROOT_CALLER,
  type BytePath,
  type CallerContext,
  type ExecutableCwdContext,
} from "../types.js"
import {
  CanonicalOfd,
  allocateDescriptionId,
  type AnonPipeOfdRegistry,
  type DescriptorBorrow,
  FD_RIGHT_STAT,
  MAX_OPEN_FDS_PER_PROCESS,
  ProcessFdTable,
  type ProcessFdEntry,
  openRightsForAccess,
  type LastRefDrop,
  OfdResourceKind,
} from "./ofd.js"
import { holdsInode, openedResource } from "./canonical-ofd.js"
import { installFifo } from "./fifo-install.js"
import type { StageContinuation } from "./stage-completions.js"
import type { VfsOpenFile } from "../ofd.js"
import type { FifoPipes, FifoTable } from "./fifo.js"
import { ExecReservation, type ExecSelection, type ExecSnapshot } from "./exec-successor.js"
import type { EndpointHoldHooks } from "./endpoint-holds.js"
import type { DescriptionCellBinding } from "./endpoint-resource.js"
import type { PinWordRegistry, SharedSlotTableWriter } from "./slot-table.js"
import {
  applyGuestCloseFrom,
  applyGuestDup2,
  buildStageGuestMap,
  collectStagedVfsEntries,
  deleteKfdRightsFrom,
  openInStagedNamespace,
  StageForkResourceKind,
  StageGuestFdFlag,
  type StageForkResource,
  type StageForkSlot,
  type StageGuestFdSpec,
  type StageVfsEntry,
  type StagedOpenResult,
  type StagedVirtualOfdMeta,
} from "./staged-open.js"
import {
  cloneStageFds,
  isPrivateForkStage,
  joinReleases,
  rejectStage,
  runStageForkSnapshot,
  stagedEndpointFds,
  type StageContextRequest,
  type StageContextResult,
  type StageExpectedGrant,
  type StageFileAction,
  type StagePreopenSpec,
} from "./stage-context.js"
import { OpenAccess } from "../../core/open-access.js"
import { ForkExitMode } from "./fork-exit-mode.js"
import { StageActionKind } from "./stage-action-kind.js"
import { workerClock, type KernelClock } from "./kernel-clock.js"
import {
  assertTaskBindable as checkTaskBindable,
  inheritedLineage,
  lockOwnerOf,
  NO_TASK,
  NO_TASK_BINDING,
  spawnLineage,
  type TaskBinding,
} from "./task-binding.js"
import { checkImage, resolvedImage, type ImageRecord } from "./image-record.js"
export {
  StageForkResourceKind,
  StageGuestFdFlag,
  type StageContextRequest,
  type StageContextResult,
  type StageExpectedGrant,
  type StageFileAction,
  type StageForkResource,
  type StageForkSlot,
  type StageGuestFdSpec,
  type StagePreopenSpec,
  type StageVfsEntry,
}

const KERNEL_RELEASE = "6.12.0"
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const ROOT_BYTES = new Uint8Array([0x2f])
const DOT_BYTES = new Uint8Array([0x2e])

export interface FsContext {
  rootGrant?: SlotGrant | undefined
  /** The context key: the filesystem kernel's only identity for a context. Never a pid. */
  readonly contextKey: ContextKey
  /** The owner task this context runs for (process identity and lock owner only), or `NO_TASK`. */
  taskPid: number
  readonly incarnation: bigint
  /** The program the context runs, for `/proc`; absent for a context that runs none. */
  image: ImageRecord | undefined
  /**
   * When the process this context runs for started, in kernel-clock milliseconds since boot. A
   * new process takes the clock's reading; an exec successor keeps its source's, as Linux keeps
   * a task's `start_time` across `execve`.
   */
  readonly started: number
  caller: CallerContext
  cwdRef: RetainedDirRef | undefined
  cwdGeneration: number
  readonly fds: ProcessFdTable
  readonly threadCancels: Map<number, Set<() => void>>
  alive: boolean
  /** Descriptor holds remain provisional until `publishProcess`, even after exec handover. */
  staged?: boolean
  /** The action loop continues outside its authority turn. Cleared only on collection. */
  continuation?: StageContinuation
  /** A reservation becomes a snapshot of the source once population succeeds. */
  exec?: ExecReservation | ExecOrigin
  /** Host port whose `spawnFds` created this record; cleared when a lane adopts it. */
  pendingPort?: number
}

export interface CreateProcessOptions {
  readonly rootGrant?: SlotGrant | undefined
  readonly contextKey: ContextKey
  /** Absent: the context runs for no task. */
  readonly task?: TaskBinding
  /**
   * Who owns the record's POSIX locks. An exec successor passes its source's, so the locks
   * survive the exec whether or not it runs for a task. Absent: `lockOwnerOf(context, task)`.
   */
  readonly lockOwner?: number
  /** An exec successor passes its source's start time. Absent: the kernel clock's reading now. */
  readonly started?: number
  readonly caller?: CallerContext
  readonly image?: ImageRecord
  readonly cwdRef?: RetainedDirRef
  readonly slotTable?: SharedSlotTableWriter
  readonly pinRegistry?: PinWordRegistry
  readonly onLastFdClosed?: (drop: LastRefDrop) => void
  readonly onLastRef?: (drop: LastRefDrop) => void
  readonly onFinalRelease?: (ofd: CanonicalOfd) => void
}

export interface FsContextTableOptions {
  readonly pinRegistry?: PinWordRegistry
  readonly onLastFdClosed?: (drop: LastRefDrop) => void
  readonly onLastRef?: (drop: LastRefDrop) => void
  readonly onFinalRelease?: (ofd: CanonicalOfd) => void
  readonly onCellRelease?: (cellId: string) => void
  readonly onContextInherited?: (sourceContextKey: ContextKey, childContextKey: ContextKey) => void
  readonly onContextRetired?: (contextKey: ContextKey) => void
  /** Hold the endpoints lanes hand over (`EndpointHolds`). */
  readonly endpointHolds?: EndpointHoldHooks
  /** Where FIFO pipes come from, once a page serves them. */
  readonly fifoPipes?: () => FifoPipes | undefined
  /** Read a description's shared 4-byte flags word (e.g. live TTY fdflags cell). */
  readonly readFlagsCell?: (ofd: CanonicalOfd, flags: DescriptionCellBinding) => Promise<number>
  /** What stamps a new process's start time. Absent: the kernel Worker's own clock. */
  readonly clock?: KernelClock
}

export interface EnterForkChildResult {
  readonly parentContextKey: ContextKey
  readonly childContextKey: ContextKey
  readonly childIncarnation: bigint
}

interface ForkChildRecord {
  readonly parentContextKey: ContextKey
  readonly childContextKey: ContextKey
  readonly authorityTag: number
  readonly borrowedSlotTable: SharedSlotTableWriter | undefined
}

type SuspendStage = (child: FsContext, parent: FsContext) => AbortSignal

interface StageRunState {
  readonly parent: FsContext
  readonly suspend?: SuspendStage
  readonly guestFds: Map<number, StageGuestFdSpec>
  readonly virtualOfds: Map<bigint, StagedVirtualOfdMeta>
  readonly wasiRightsByKfd: Map<number, AliasRightsPair>
  readonly hasMachineId: boolean
}

/** A context's caller names the context in `contextKey`, the lane attach key. */
function cloneCaller(caller: CallerContext, contextKey: ContextKey): CallerContext {
  return { ...caller, contextKey, groups: Array.from(caller.groups ?? []) }
}

function adjustCount(counts: Map<number, number>, key: number, delta: number): void {
  const next = (counts.get(key) ?? 0) + delta
  if (next <= 0) counts.delete(key)
  else counts.set(key, next)
}

/** Identifies the predecessor and which of its slots an explicit exec kept. */
interface ExecOrigin {
  readonly source: FsContext
  readonly explicitEntries?: ReadonlySet<ProcessFdEntry>
}

type ContextLeaving = (contextKey: ContextKey, image: Readonly<FsContext>) => void

interface ContextRetirement {
  readonly successor?: FsContext
  readonly releaseCloexecLocks?: boolean
  readonly explicitEntries?: ReadonlySet<ProcessFdEntry>
}

/**
 * The filesystem kernel's contexts, by context key:
 * - multiple thread lanes share ONE `ProcessFdTable`, inode-bound `cwdRef`, and `caller`
 * - signal delivery cancels parked lanes (`EINTR`); `exitProcess` retires incarnation lanes, releases POSIX locks, `cwdRef`, and FDs
 * - `enterForkChild` snapshots shared OFDs and `cwdRef` synchronously; an exec stages a
 *   successor context without the `FD_CLOEXEC` descriptors and retires the predecessor
 */
export class FsContextTable {
  /** Every context by its key. A released record stays as a tombstone until replaced. */
  private readonly processes = new Map<ContextKey, FsContext>()
  /**
   * Contexts retired before any record existed, kept like tombstones: a successor's cleanup can
   * reach the kernel before its create-mode attach does, and that late attach must refuse.
   */
  private readonly retired = new Set<ContextKey>()
  /** Contexts permanently fenced by `retireContext`; an exited context may be created again. */
  private readonly retiredContexts = new Set<ContextKey>()
  /**
   * Exits and context retirements still dropping descriptors, by record: a repeated exit,
   * retirement, or fence joins that record's release.
   */
  private readonly exiting = new Map<FsContext, Promise<void>>()
  /** In-flight retirements indexed by monotonic `contextKey` for joinable teardown by key. */
  private readonly retiringByKey = new Map<ContextKey, Promise<void>>()
  /** Active Phase 1 fork child contexts borrowing their parent's `slotTableSab` in place (I7). */
  private readonly forkChildren = new Map<ContextKey, ForkChildRecord>()
  /** Live contexts per lock owner: releasing the last live context drops all its locks. */
  private readonly liveLockOwners = new Map<number, number>()
  private readonly signalListeners = new Set<(contextKey: ContextKey, signal: number) => void>()
  private readonly exitListeners = new Set<(contextKey: ContextKey, incarnation: bigint) => void>()
  private readonly contextReleaseListeners = new Set<(contextKey: ContextKey) => void>()
  private readonly leavingListeners = new Set<ContextLeaving>()
  private readonly pinRegistry: PinWordRegistry | undefined
  private readonly onLastFdClosed: ((drop: LastRefDrop) => void) | undefined
  private readonly onLastRef: ((drop: LastRefDrop) => void) | undefined
  private readonly anonPipes: AnonPipeOfdRegistry = {
    byKey: new Map(),
    keyByOfd: new WeakMap(),
  }
  private readonly onFinalRelease: (ofd: CanonicalOfd) => void
  private readonly onCellRelease: ((cellId: string) => void) | undefined
  private readonly onContextInherited:
    | ((sourceContextKey: ContextKey, childContextKey: ContextKey) => void)
    | undefined
  private readonly onContextRetired: ((contextKey: ContextKey) => void) | undefined
  private readonly endpointHolds: EndpointHoldHooks | undefined
  private readonly fifoPipes: (() => FifoPipes | undefined) | undefined
  private readonly readFlagsCell:
    | ((ofd: CanonicalOfd, flags: DescriptionCellBinding) => Promise<number>)
    | undefined
  private readonly clock: KernelClock
  /** Boot facts shared by the libc requests and every procfs mount. */
  readonly systemInfo: KernelSystemInfo
  /** The FIFOs open now, across every process: loaded on the first FIFO open. */
  private fifoTable: Promise<FifoTable> | undefined
  private nextIncarnation = 1n
  /** The highest task pid any context has run for; see `lastTaskPid`. */
  private highestTaskPid = NO_TASK

  constructor(
    private readonly engine: VfsEngine,
    options?: FsContextTableOptions,
  ) {
    this.pinRegistry = options?.pinRegistry
    this.onLastFdClosed = options?.onLastFdClosed
    this.onLastRef = options?.onLastRef
    this.onFinalRelease = (ofd) => {
      const pipeKey = this.anonPipes.keyByOfd.get(ofd)
      if (pipeKey !== undefined && this.anonPipes.byKey.get(pipeKey) === ofd) {
        this.anonPipes.byKey.delete(pipeKey)
      }
      options?.onFinalRelease?.(ofd)
    }
    this.onCellRelease = options?.onCellRelease
    this.endpointHolds = options?.endpointHolds
    this.fifoPipes = options?.fifoPipes
    this.readFlagsCell = options?.readFlagsCell
    this.onContextInherited = options?.onContextInherited
    this.onContextRetired = options?.onContextRetired
    this.clock = options?.clock ?? workerClock
    this.systemInfo = {
      cpus: onlineCpuCount(),
      release: KERNEL_RELEASE,
    }
  }
  /** The FIFOs open now, across every process. The table loads on the first FIFO open. */
  fifos(): Promise<FifoTable> {
    this.fifoTable ??= import("./fifo.js").then(
      ({ FifoTable }) => new FifoTable(() => this.fifoPipes?.(), allocateDescriptionId),
    )
    return this.fifoTable
  }

  onSignalDelivered(listener: (contextKey: ContextKey, signal: number) => void): () => void {
    this.signalListeners.add(listener)
    return () => {
      this.signalListeners.delete(listener)
    }
  }

  onProcessExit(listener: (contextKey: ContextKey, incarnation: bigint) => void): () => void {
    this.exitListeners.add(listener)
    return () => {
      this.exitListeners.delete(listener)
    }
  }

  /** Report the image to show as a context leaves, including its successor on committed exec. */
  onContextLeaving(listener: ContextLeaving): () => void {
    this.leavingListeners.add(listener)
    return () => {
      this.leavingListeners.delete(listener)
    }
  }

  onContextRelease(listener: (contextKey: ContextKey) => void): () => void {
    this.contextReleaseListeners.add(listener)
    return () => {
      this.contextReleaseListeners.delete(listener)
    }
  }

  createProcess(options: CreateProcessOptions, fds?: ProcessFdTable): FsContext {
    return this.commitChild(this.buildProcess(options, fds))
  }

  /** A spawn or exec successor's record: it reserves its ids but joins nothing until published. */
  private createStaged(
    options: CreateProcessOptions,
    fds?: ProcessFdTable,
    sourceContextKey?: ContextKey,
  ): FsContext {
    const proc = this.buildProcess(options, fds)
    proc.staged = true
    return this.commitChild(proc, sourceContextKey)
  }

  private buildProcess(options: CreateProcessOptions, fds?: ProcessFdTable): FsContext {
    const { contextKey } = options
    this.assertContextAvailable(contextKey)
    const task = options.task ?? NO_TASK_BINDING
    const lockOwner = options.lockOwner ?? lockOwnerOf(contextKey, task.taskPid)
    if (fds && fds.lockOwnerPid !== lockOwner) {
      throw new VfsErrnoError(
        Errno.EINVAL,
        `Supplied FD table lock owner ${fds.lockOwnerPid} disagrees with ${lockOwner}`,
      )
    }
    const caller = cloneCaller(options.caller ?? ROOT_CALLER, contextKey)
    this.highestTaskPid = Math.max(this.highestTaskPid, task.taskPid)
    const proc: FsContext = {
      contextKey,
      taskPid: task.taskPid,
      incarnation: this.nextIncarnation++,
      image: options.image,
      started: options.started ?? this.clock.sinceBoot(),
      caller,
      cwdRef: options.cwdRef,
      rootGrant: options.rootGrant ? { ...options.rootGrant } : undefined,
      cwdGeneration: 0,
      fds:
        fds ??
        new ProcessFdTable(this.engine.locks, {
          lockOwnerPid: lockOwner,
          slotTable: options.slotTable,
          pinRegistry: options.pinRegistry ?? this.pinRegistry,
          onLastFdClosed: options.onLastFdClosed ?? this.onLastFdClosed,
          onLastRef: options.onLastRef ?? this.onLastRef,
          onFinalRelease: options.onFinalRelease
            ? (ofd) => {
                this.onFinalRelease(ofd)
                options.onFinalRelease?.(ofd)
              }
            : this.onFinalRelease,
          endpointHolds: this.endpointHolds,
          anonPipes: this.anonPipes,
          onCellRelease: this.onCellRelease,
        }),
      threadCancels: new Map(),
      alive: true,
    }
    proc.fds.bindRootOwner(proc)
    return proc
  }

  /** Admit an exec without copying slots. The successor stays private until its predecessor retires. */
  async reserveExec(
    sourceContextKey: ContextKey,
    childContextKey: ContextKey,
    selection: ExecSelection,
    port: number,
    image?: ImageRecord,
  ): Promise<readonly number[]> {
    this.admitImage(image)
    const source = this.requireProcess(sourceContextKey)
    this.assertUnusedContext(childContextKey)
    this.assertContextAvailable(childContextKey)
    const exec = new ExecReservation(source, selection)
    const child = this.createStaged(
      {
        contextKey: childContextKey,
        ...inheritedLineage(source),
        caller: source.caller,
        image: image ?? source.image,
      },
      undefined,
      sourceContextKey,
    )
    child.fds.setStaged(true)
    child.exec = exec
    child.pendingPort = port
    try {
      // Relative executable lookup uses this retained directory while admission is pending.
      if (source.cwdRef) child.cwdRef = this.engine.cloneRetainedDirectory(source.cwdRef)
      await exec.reserve(child)
      if (!child.alive) throw new VfsErrnoError(Errno.ESRCH, "Exec reservation retired")
      return exec.targets
    } catch (error) {
      await this.retireContext(childContextKey)
      throw error
    }
  }

  /** Consume one reservation. Read slots, credentials and cwd together, before the first wait. */
  async populateExec(contextKey: ContextKey): Promise<ExecSnapshot | undefined> {
    const child = this.requireProcess(contextKey)
    const exec = child.exec
    if (!(exec instanceof ExecReservation) || child.pendingPort !== undefined || !exec.source.alive)
      throw new VfsErrnoError(Errno.ESRCH, "No attached exec reservation")
    const source = exec.source
    const slots = exec.populate(child.fds)
    child.fds.finishExecHolds()
    if (!slots) {
      child.exec = { source, explicitEntries: exec.explicitEntries() }
      return
    }
    child.caller = cloneCaller(source.caller, contextKey)
    const previous = child.cwdRef
    child.cwdRef = source.cwdRef ? this.engine.cloneRetainedDirectory(source.cwdRef) : undefined
    child.cwdGeneration++
    await Promise.all([
      source.fds.inheritHolds(child.fds, child.taskPid),
      this.releaseCwdSnapshot(previous),
    ])
    const stagedCwd = await this.reconstructCwd(contextKey)
    child.exec = { source }
    return { slots, stagedCwd }
  }

  /**
   * Spawn: clone the listed fds of a live source into a new staged record
   * pending under `port`, each at its `targets` entry (`0..n-1` when absent). A spawned child
   * runs for `task` with a new start time. The record runs `image`, or the source's without one.
   * Every entry is checked
   * before any is retained, so a refused request retains nothing and leaves no record. A held pipe
   * end gets the record's own ring reference (`inheritHolds`); a refused reference retires the
   * record. Resolves to the child fds, in request order.
   */
  async spawnProcess(
    sourceContextKey: ContextKey,
    childContextKey: ContextKey,
    fds: readonly number[],
    port: number,
    task?: TaskBinding,
    expectedIncarnations?: readonly number[],
    targets?: readonly number[],
    image?: ImageRecord,
  ): Promise<number[]> {
    this.admitImage(image)
    const source = this.requireProcess(sourceContextKey)
    this.assertUnusedContext(childContextKey)
    this.assertContextAvailable(childContextKey)
    const lineage = spawnLineage(childContextKey, task)
    const table = source.fds.cloneSelected(fds, {
      lockOwnerPid: lineage.lockOwner,
      ...(expectedIncarnations ? { expectedIncarnations } : {}),
      ...(targets ? { targets } : {}),
    })
    const childCwd = source.cwdRef ? this.engine.cloneRetainedDirectory(source.cwdRef) : undefined
    let child: FsContext
    try {
      child = this.createStaged(
        {
          contextKey: childContextKey,
          ...lineage,
          caller: source.caller,
          image: image ?? source.image,
          cwdRef: childCwd,
        },
        table,
        sourceContextKey,
      )
      child.pendingPort = port
    } catch (err) {
      if (childCwd) void this.engine.releaseRetainedDirectory(childCwd).catch(() => {})
      void table.closeAll().catch(() => {})
      throw err
    }
    await this.inheritHolds(source, child)
    return targets ? targets.slice() : Array.from(fds, (_fd, index) => index)
  }

  /**
   * Give new record `child` its own ring reference on each held pipe end it cloned from `source`,
   * or on those at the fds `keep` names, for its task's pid: a spawned child's own, an exec
   * successor's its source's. A refusal releases the references `child` already took, whatever its
   * pid's fate, and retires `child` before it rejects.
   */
  private async inheritHolds(
    source: FsContext,
    child: FsContext,
    keep?: readonly number[],
    fork = false,
  ): Promise<void> {
    try {
      await source.fds.inheritHolds(child.fds, child.taskPid, keep)
      if (!child.alive) {
        throw new VfsErrnoError(Errno.ESRCH, `Process ${child.contextKey} retired during staging`)
      }
    } catch (err) {
      child.fds.retireHolds()
      return rejectStage(err, this.retireContext(child.contextKey), fork)
    }
  }

  /**
   * The record a spawned lane attaches to. `adopt` takes a live pending record as it is; `create`
   * makes a staged one only when the context has no record at all, not even a tombstone. A
   * created record is a new process. An exec always adopts its reserved context.
   */
  claimSpawned(
    contextKey: ContextKey,
    mode: "adopt" | "create",
    sourceContextKey: ContextKey,
    caller: CallerContext,
    task?: TaskBinding,
    image?: ImageRecord,
  ): FsContext {
    const proc = this.processes.get(contextKey)
    if (mode === "adopt") {
      if (proc?.alive && proc.pendingPort !== undefined && !proc.continuation) return proc
      throw new VfsErrnoError(Errno.ESRCH, `No such context ${contextKey}`)
    }
    this.assertUnusedContext(contextKey)
    this.admitImage(image)
    const source = this.processes.get(sourceContextKey)
    // The child starts with its source's live mask and working directory, as a fork child does.
    const umask = source?.caller.umask ?? caller.umask
    const childCwd = source?.cwdRef ? this.engine.cloneRetainedDirectory(source.cwdRef) : undefined
    try {
      return this.createStaged(
        {
          contextKey,
          ...spawnLineage(contextKey, task),
          caller: { ...caller, umask },
          image: image ?? source?.image,
          cwdRef: childCwd,
        },
        undefined,
        sourceContextKey,
      )
    } catch (err) {
      if (childCwd) void this.engine.releaseRetainedDirectory(childCwd).catch(() => {})
      throw err
    }
  }

  /**
   * Full context staging (I5/I6): snapshot all descriptors of a live parent
   * and its `cwdRef` into a reversible `staged: true` successor context, apply
   * ordered `posix_spawn` file actions (`open`, `close`, `dup2`, `chdir`, `fchdir`, `closefrom`),
   * drop `FD_CLOEXEC` descriptors before placing implicit runtime-managed preopens in ascending
   * fd order, and leave the parent untouched on failure (zero parent POSIX lock release).
   */
  async stageContext(
    req: StageContextRequest,
    suspend?: SuspendStage,
  ): Promise<StageContextResult> {
    if (req.forkSnapshot) return this.stageForkSnapshot(req)
    this.admitImage(req.image)
    const parent = this.requireProcess(req.parentContextKey)
    this.assertUnusedContext(req.childContextKey)
    this.assertContextAvailable(req.childContextKey)
    if (req.expectedGrants && req.expectedGrants.length > 0) {
      for (let i = 0; i < req.expectedGrants.length; i++) {
        const grant = req.expectedGrants[i]!
        const entry = parent.fds.require(grant.fd)
        if (grant.slotIncarnation !== 0 && entry.slotIncarnation !== grant.slotIncarnation) {
          throw new VfsErrnoError(Errno.EBADF, `Descriptor ${grant.fd} slot incarnation mismatch`)
        }
      }
    }
    const lineage = req.sameTask
      ? inheritedLineage(parent)
      : spawnLineage(req.childContextKey, req.task)
    const fork = isPrivateForkStage(req)
    const childFds = cloneStageFds(parent.fds, req, lineage.lockOwner, fork)
    childFds.setStaged(true)
    let childCwd: RetainedDirRef | undefined
    let staged: FsContext
    try {
      childCwd = parent.cwdRef ? this.engine.cloneRetainedDirectory(parent.cwdRef) : undefined
      staged = this.createStaged(
        {
          contextKey: req.childContextKey,
          ...lineage,
          caller: parent.caller,
          image: req.image ?? parent.image,
          rootGrant: fork ? parent.rootGrant : undefined,
          cwdRef: childCwd,
        },
        childFds,
        parent.contextKey,
      )
      staged.pendingPort = req.port
    } catch (err) {
      const cleanup = joinReleases([this.releaseCwdSnapshot(childCwd), childFds.retireContext()])
      return rejectStage(err, cleanup, fork)
    }
    await this.inheritHolds(parent, staged, fork ? undefined : stagedEndpointFds(req), fork)
    const runState: StageRunState = {
      parent,
      suspend,
      guestFds: buildStageGuestMap(req.guestFds),
      virtualOfds: new Map(),
      wasiRightsByKfd: new Map(),
      hasMachineId: req.hasMachineId === true,
    }
    try {
      const actions = req.actions ?? []
      for (let i = 0; i < actions.length; i++) {
        await this.applyStageAction(staged, actions[i]!, runState)
      }
      if (req.dropCloexec !== false) {
        const cloexec = staged.fds.detachCloexec()
        for (let i = 0; i < cloexec.length; i++) {
          runState.wasiRightsByKfd.delete(cloexec[i]!.fd)
        }
        await staged.fds.releaseDetachedEntries(cloexec)
      }
      const preopenFds = await this.installStagePreopens(staged, req.preopens ?? [])
      const vfsEntries = await collectStagedVfsEntries(
        staged.fds,
        runState.virtualOfds,
        runState.wasiRightsByKfd,
      )
      const stagedCwd =
        req.includeCwd === false ? undefined : await this.reconstructStagedCwd(staged)
      if (!staged.alive) {
        throw new VfsErrnoError(
          Errno.ESRCH,
          `Staged process ${staged.contextKey} retired during staging`,
        )
      }
      if (!req.sameTask) staged.fds.setStaged(false)
      return {
        childContextKey: staged.contextKey,
        preopenFds,
        vfsEntries,
        ...(stagedCwd === undefined ? {} : { stagedCwd }),
      }
    } catch (err) {
      // A suspended action cannot join its own release. Its attachment retires it on settlement.
      if (staged.continuation) throw err
      return rejectStage(err, this.retireContext(staged.contextKey), fork)
    }
  }

  private stageForkSnapshot(req: StageContextRequest): Promise<StageContextResult> {
    return runStageForkSnapshot(
      {
        requireParent: (key) => this.requireProcess(key),
        assertUnusedAndAvailable: (key) => {
          this.assertUnusedContext(key)
          this.assertContextAvailable(key)
        },
        lockOwnerFor: (key, task) => spawnLineage(key, task).lockOwner,
        cloneCwd: (cwdRef) => (cwdRef ? this.engine.cloneRetainedDirectory(cwdRef) : undefined),
        releaseCwd: (cwdRef) => this.releaseCwdSnapshot(cwdRef),
        createStagedFork: (request, parent, childFds, childCwd) =>
          this.createStaged(
            {
              contextKey: request.childContextKey,
              ...spawnLineage(request.childContextKey, request.task),
              caller: parent.caller,
              image: parent.image,
              rootGrant: parent.rootGrant,
              cwdRef: childCwd,
            },
            childFds,
            parent.contextKey,
          ),
        inheritHolds: (parent, staged) => this.inheritHolds(parent, staged, undefined, true),
        readTtyFlags: (staged) => this.readStagedTtyFlags(staged),
        reconstructCwd: (staged) => this.reconstructStagedCwd(staged),
        retireContext: (key) => this.retireContext(key),
      },
      req,
    )
  }

  private async readStagedTtyFlags(
    staged: FsContext,
  ): Promise<ReadonlyMap<bigint, number> | undefined> {
    const readCell = this.readFlagsCell
    if (!readCell) return undefined
    let flags: Map<bigint, number> | undefined
    const entries = staged.fds.listEntries()
    for (let i = 0; i < entries.length; i++) {
      const ofd = entries[i]!.ofd
      if (ofd.resource.kind !== OfdResourceKind.TTY || !ofd.resource.flags) continue
      if (flags?.has(ofd.id)) continue
      const live = await readCell(ofd, ofd.resource.flags)
      flags ??= new Map()
      flags.set(ofd.id, live)
    }
    return flags
  }

  private async applyStageAction(
    staged: FsContext,
    action: StageFileAction,
    runState: StageRunState,
  ): Promise<void> {
    if (!staged.alive || staged.continuation?.cancel.signal.aborted) {
      throw new VfsErrnoError(Errno.ESRCH, `Staged process ${staged.contextKey} is not active`)
    }
    switch (action.kind) {
      case StageActionKind.OPEN:
        await this.applyStageOpen(staged, action, runState)
        return
      case StageActionKind.CLOSE:
        staged.fds.close(action.fd)
        runState.wasiRightsByKfd.delete(action.fd)
        return
      case StageActionKind.DUP2: {
        staged.fds.dup2ForSpawn(action.oldFd, action.newFd)
        if (action.oldFd === action.newFd) return
        const inherited = runState.wasiRightsByKfd.get(action.oldFd)
        if (inherited) runState.wasiRightsByKfd.set(action.newFd, inherited)
        else runState.wasiRightsByKfd.delete(action.newFd)
        return
      }
      case StageActionKind.CHDIR:
        this.requireStageRootAuthority(staged, action.rootFd)
        await this.chdir(staged.contextKey, action.path)
        return
      case StageActionKind.FCHDIR:
        await this.applyStageFchdir(staged, action)
        return
      case StageActionKind.CLOSEFROM:
        staged.fds.closeFrom(action.lowFd)
        deleteKfdRightsFrom(runState.wasiRightsByKfd, action.lowFd)
        return
      case StageActionKind.GUEST_CLOSE:
        runState.guestFds.delete(action.fd)
        return
      case StageActionKind.GUEST_DUP2:
        applyGuestDup2(runState.guestFds, action.oldFd, action.newFd, action.kernelFd)
        return
      case StageActionKind.GUEST_CLOSE_FROM:
        applyGuestCloseFrom(runState.guestFds, action.lowFd)
        return
    }
  }

  private requireStageRootAuthority(staged: FsContext, rootFd: number | undefined): void {
    if (rootFd === undefined) return
    const entry = staged.fds.get(rootFd)
    if (!entry || entry.ofd.isClosed || entry.ofd.resource.kind !== OfdResourceKind.VFS) {
      throw new VfsErrnoError(Errno.EACCES, `Root preopen descriptor ${rootFd} is not open`)
    }
    if ((entry.rights & FD_RIGHT_STAT) === 0n) {
      throw new VfsErrnoError(Errno.EACCES, "Root preopen lacks stat authority")
    }
    const file = entry.ofd.resource.file
    if (!this.engine.isRootDirectory(file.mountId, file.inode)) {
      throw new VfsErrnoError(Errno.EACCES, "Root preopen does not name the filesystem root")
    }
  }

  private async applyStageFchdir(
    staged: FsContext,
    action: Extract<StageFileAction, { readonly kind: "fchdir" }>,
  ): Promise<void> {
    const entry = staged.fds.get(action.fd)
    if (!entry || entry.ofd.isClosed) {
      throw new VfsErrnoError(Errno.EBADF, `Bad file descriptor ${action.fd}`)
    }
    if (!holdsInode(entry.ofd.resource)) {
      throw new VfsErrnoError(Errno.ENOTDIR, `Descriptor ${action.fd} is not a directory`)
    }
    this.requireStageRootAuthority(staged, action.rootFd)
    await this.fchdir(staged.contextKey, action.fd)
  }

  /** Reconstruct `contextKey`'s live retained cwd, or return `null` when unlinked/unreconstructible. */
  async reconstructCwd(contextKey: ContextKey): Promise<string | null> {
    const proc = this.requireProcess(contextKey)
    return (await this.reconstructStagedCwd(proc)) ?? null
  }

  private async reconstructStagedCwd(staged: FsContext): Promise<string | undefined> {
    if (!staged.cwdRef) return "/"
    try {
      const bytes = await this.withCwdRef(staged.contextKey, async (cwd) => {
        if (!cwd) return new Uint8Array(ROOT_BYTES)
        return this.engine.reconstructRetainedDirPath(cwd, staged.caller)
      })
      return utf8Decoder.decode(bytes)
    } catch (err) {
      if (err instanceof VfsErrnoError || err instanceof TypeError) return undefined
      throw err
    }
  }

  private async applyStageOpen(
    staged: FsContext,
    action: Extract<StageFileAction, { readonly kind: "open" }>,
    runState: StageRunState,
  ): Promise<void> {
    if (
      !Number.isInteger(action.targetFd) ||
      action.targetFd < 0 ||
      action.targetFd >= MAX_OPEN_FDS_PER_PROCESS
    ) {
      throw new VfsErrnoError(Errno.EBADF, `Invalid target descriptor ${action.targetFd}`)
    }
    this.requireStageRootAuthority(staged, action.rootFd)
    const rootCap =
      action.rootFd === undefined
        ? RIGHTS_ALL | RIGHTS_SET_MODE
        : staged.fds.require(action.rootFd).grant.inheriting
    // Every staged open closes its kernel target before lookup. Only exact
    // actions also have a guest number to hide from aliases such as /dev/fd/N.
    if (action.guestFd !== undefined) runState.guestFds.delete(action.guestFd)
    staged.fds.closeIfCurrent(action.targetFd)
    runState.wasiRightsByKfd.delete(action.targetFd)
    const requestedRights = action.rights ?? openRightsForAccess(action.options.access)
    const allowFifo = runState.suspend !== undefined
    const defaultWasi = openRequestedWasiRights(action.options.access, RIGHTS_ALL | RIGHTS_SET_MODE)
    const wasiRightsBase = action.wasiRightsBase ?? defaultWasi.base
    const wasiRightsInheriting = action.wasiRightsInheriting ?? defaultWasi.inheriting
    let ofd: CanonicalOfd
    let rights = requestedRights
    let retain = false
    let finalWasiRights: AliasRightsPair | undefined
    if (action.options.access === OpenAccess.PATH) {
      const opened = await this.openStagePathOnly(staged, action, {
        base: wasiRightsBase,
        inheriting: wasiRightsInheriting,
      })
      ofd = opened.ofd
      rights = opened.rights
      finalWasiRights = { base: opened.wasiRightsBase, inheriting: opened.wasiRightsInheriting }
    } else if (action.rootFd !== undefined) {
      const opened = await this.withCwdRef(staged.contextKey, (cwd) =>
        openInStagedNamespace(
          {
            engine: this.engine,
            caller: staged.caller,
            cwd,
            fds: staged.fds,
            guestFds: runState.guestFds,
            virtualOfds: runState.virtualOfds,
            hasMachineId: runState.hasMachineId,
            pinRegistry: this.pinRegistry,
            onLastFdClosed: this.onLastFdClosed,
            onLastRef: this.onLastRef,
          },
          {
            path: action.path,
            options: action.options,
            nonBlock: action.nonBlock,
            rights: requestedRights,
            wasiRightsBase,
            wasiRightsInheriting,
          },
          allowFifo,
        ),
      )
      if ("fifo" in opened)
        return this.installStageFifo(staged, runState, action, opened.fifo, rootCap)
      ofd = opened.ofd
      rights = opened.rights
      retain = opened.retain
      finalWasiRights = { base: opened.wasiRightsBase, inheriting: opened.wasiRightsInheriting }
    } else {
      const file = await this.withCwdRef(staged.contextKey, (cwd) =>
        this.engine.openPath(
          encodeBytePath(action.path),
          allowFifo ? { ...action.options, fifo: true } : action.options,
          staged.caller,
          cwd,
        ),
      )
      if (file.fifo) return this.installStageFifo(staged, runState, action, file, rootCap)
      ofd = new CanonicalOfd(
        { kind: "vfs", file },
        {
          label: action.path,
          nonBlock: action.nonBlock,
          pinRegistry: this.pinRegistry,
          onLastFdClosed: this.onLastFdClosed,
          onLastRef: this.onLastRef,
        },
      )
    }
    try {
      if (!staged.alive) {
        throw new VfsErrnoError(
          Errno.ESRCH,
          `Staged process ${staged.contextKey} retired during open`,
        )
      }
      staged.fds.installAt(action.targetFd, ofd, {
        cloexec: action.cloexec,
        rights,
        retain,
      })
      if (finalWasiRights) runState.wasiRightsByKfd.set(action.targetFd, finalWasiRights)
      else runState.wasiRightsByKfd.delete(action.targetFd)
      this.bindStageGuestFd(
        runState,
        action,
        finalWasiRights ?? { base: wasiRightsBase, inheriting: 0n },
      )
    } catch (err) {
      if (!retain) await ofd.drop().catch(() => {})
      throw err
    }
  }

  /**
   * A path-only action opens what its path names, as `openat(O_PATH)` does: the engine's walk
   * from the staged root or working directory, no virtual alias of the staged namespace
   * (`/dev/null`, a descriptor name, a synthetic `/etc` file) and no driver.
   */
  private async openStagePathOnly(
    staged: FsContext,
    action: Extract<StageFileAction, { readonly kind: "open" }>,
    wasiRights: AliasRightsPair,
  ): Promise<StagedOpenResult> {
    const file = await this.withCwdRef(staged.contextKey, (cwd) =>
      this.engine.openPath(encodeBytePath(action.path), action.options, staged.caller, cwd),
    )
    const ofd = new CanonicalOfd(openedResource(file), {
      label: action.path,
      pinRegistry: this.pinRegistry,
      onLastFdClosed: this.onLastFdClosed,
      onLastRef: this.onLastRef,
    })
    const pathRights = openRightsForAccess(OpenAccess.PATH)
    return {
      ofd,
      rights: (action.rights ?? pathRights) & pathRights,
      retain: false,
      wasiRightsBase: wasiRights.base,
      wasiRightsInheriting: file.directory ? wasiRights.inheriting : 0n,
    }
  }

  private bindStageGuestFd(
    state: StageRunState,
    action: Extract<StageFileAction, { readonly kind: "open" }>,
    grant: AliasRightsPair,
  ): void {
    if (action.guestFd === undefined) return
    state.guestFds.set(action.guestFd, {
      guestFd: action.guestFd,
      flags: StageGuestFdFlag.IS_VFS,
      ref: action.targetFd,
      rightsBase: grant.base,
      rightsInheriting: grant.inheriting,
    })
  }

  private async installStageFifo(
    staged: FsContext,
    state: StageRunState,
    action: Extract<StageFileAction, { readonly kind: "open" }>,
    file: VfsOpenFile,
    rootCap: bigint,
  ): Promise<void> {
    const { parent } = state
    let signal: AbortSignal
    try {
      signal = staged.continuation?.cancel.signal ?? state.suspend!(staged, parent)
    } catch (error) {
      await file.close({ skipPosixRelease: true }).catch(() => {})
      throw error
    }
    const requested = openRequestedWasiRights(action.options.access, rootCap)
    const rights = action.rights ?? openRightsForAccess(action.options.access)
    const base = rights === 0n ? 0n : requested.base & (action.wasiRightsBase ?? requested.base)
    const fd = await installFifo(this, {
      file,
      contextKey: parent.contextKey,
      options: action.options,
      nonBlock: action.nonBlock,
      cloexec: action.cloexec,
      signal,
      authorize: () => ({ base, inheriting: 0n }),
      commit(ofd, options) {
        if (!staged.alive || !parent.alive) throw new VfsErrnoError(Errno.ESRCH)
        return staged.fds.installAt(action.targetFd, ofd, {
          ...options,
          rights: options.rights! & rights,
        })
      },
    })
    const { grant } = staged.fds.require(fd)
    state.wasiRightsByKfd.set(fd, grant)
    this.bindStageGuestFd(state, action, grant)
  }

  private async installStagePreopens(
    staged: FsContext,
    preopens: readonly StagePreopenSpec[],
  ): Promise<number[]> {
    const fds: number[] = []
    for (let i = 0; i < preopens.length; i++) {
      const spec = preopens[i]!
      const file = await this.withCwdRef(staged.contextKey, (cwd) =>
        this.engine.openPath(
          encodeBytePath(spec.path),
          { access: OpenAccess.READ, directory: true },
          staged.caller,
          cwd,
        ),
      )
      const ofd = new CanonicalOfd(
        { kind: "vfs", file },
        {
          label: spec.path,
          pinRegistry: this.pinRegistry,
          onLastFdClosed: this.onLastFdClosed,
          onLastRef: this.onLastRef,
        },
      )
      try {
        if (!staged.alive) {
          throw new VfsErrnoError(
            Errno.ESRCH,
            `Staged process ${staged.contextKey} retired during preopen install`,
          )
        }
        const fd = staged.fds.install(ofd, {
          minFd: spec.minFd ?? 3,
          cloexec: false,
          rights: spec.rights,
        })
        fds.push(fd)
      } catch (err) {
        await ofd.drop().catch(() => {})
        throw err
      }
    }
    return fds
  }

  /**
   * Enter Phase 1 fork child mode (I7/I13): snapshot `parent -> child` with a fresh `taskPid`,
   * temporarily detach `parent.fds`'s `slotTableSab` and attach it in place to `child.fds`
   * (zero extra SAB allocation), and tag `child` with `authorityTag` so owner-loss fences sweep it.
   * The child exits with its parent (`release`), so it borrows the parent's ring references on the
   * held pipe ends it shares and reserves none; only an exec successor, which may outlive the
   * forking process, takes references of its own. The borrow ends when the parent's release
   * starts: that release drops the parent's references before it exits the fork child, so the
   * dying fork child's relayed I/O fails in between.
   */
  enterForkChild(
    parentContextKey: ContextKey,
    parentIncarnation: bigint,
    childContextKey: ContextKey,
    childTaskPid: number,
    authorityTag: number,
  ): EnterForkChildResult {
    const parent = this.requireProcess(parentContextKey, parentIncarnation)
    this.assertUnusedContext(childContextKey)
    this.assertContextAvailable(childContextKey)
    const childFds = parent.fds.cloneForFork({
      lockOwnerPid: lockOwnerOf(childContextKey, childTaskPid),
      keepReservations: true,
      keepRuntimeBand: true,
      borrowHolds: true,
    })
    const childCwd = parent.cwdRef ? this.engine.cloneRetainedDirectory(parent.cwdRef) : undefined
    let child: FsContext
    try {
      child = this.createStaged(
        {
          contextKey: childContextKey,
          task: { taskPid: childTaskPid },
          caller: parent.caller,
          image: parent.image,
          rootGrant: parent.rootGrant,
          cwdRef: childCwd,
        },
        childFds,
        parentContextKey,
      )
      child.pendingPort = authorityTag
    } catch (err) {
      if (childCwd) void this.engine.releaseRetainedDirectory(childCwd).catch(() => {})
      void childFds.retireContext().catch(() => {})
      throw err
    }
    const { writer } = parent.fds.detachSlotTable()
    if (writer) {
      try {
        child.fds.attachSlotTableInPlace(writer)
      } catch (err) {
        parent.fds.reattachSlotTable(writer, new Set())
        void this.retireContext(child.contextKey).catch(() => {})
        throw err
      }
    }
    this.forkChildren.set(child.contextKey, {
      parentContextKey: parent.contextKey,
      childContextKey: child.contextKey,
      authorityTag,
      borrowedSlotTable: writer,
    })
    return {
      parentContextKey: parent.contextKey,
      childContextKey: child.contextKey,
      childIncarnation: child.incarnation,
    }
  }

  /**
   * Idempotently exit Phase 1 fork child mode by monotonic `childContextKey` (I7/I13):
   * detaches the borrowed `slotTableSab` from `child.fds`, reattaches & re-hydrates it on
   * `parent.fds` (if alive), invokes `beforeRetire` so the dispatcher rebinds the parent lane
   * before `onProcessExit` fires, and retires or exits `child`.
   */
  exitForkChild(
    childContextKey: ContextKey,
    mode: ForkExitMode,
    beforeRetire?: () => void,
  ): Promise<void> {
    const record = this.forkChildren.get(childContextKey)
    if (!record) {
      return this.retiringByKey.get(childContextKey) ?? Promise.resolve()
    }
    this.forkChildren.delete(childContextKey)
    const child = this.getProcess(childContextKey)
    if (child) {
      const { writer, dirtySlots } = child.fds.detachSlotTable()
      const slotTable = writer ?? record.borrowedSlotTable
      const parent = this.getProcess(record.parentContextKey)
      if (slotTable && parent) {
        parent.fds.reattachSlotTable(slotTable, dirtySlots)
      } else {
        slotTable?.clearAll()
      }
    }
    beforeRetire?.()
    if (!child) {
      this.onContextRetired?.(childContextKey)
      return this.retiringByKey.get(childContextKey) ?? Promise.resolve()
    }
    if (mode === ForkExitMode.EXEC_COMMIT) {
      this.retired.add(child.contextKey)
      this.retiredContexts.add(child.contextKey)
      return this.startRelease(child, "retire", { releaseCloexecLocks: true })
    }
    return this.exitProcess(child.contextKey)
  }

  /** List active Phase 1 fork child context keys tagged with `authorityTag` (for `fenceSpawnLane`). */
  listForkChildrenByAuthority(authorityTag: number): readonly ContextKey[] {
    const keys: ContextKey[] = []
    for (const record of this.forkChildren.values()) {
      if (record.authorityTag === authorityTag) keys.push(record.childContextKey)
    }
    return keys
  }

  /** List active Phase 1 fork child context keys parented by `parentContextKey`. */
  listForkChildrenByParent(parentContextKey: ContextKey): readonly ContextKey[] {
    const keys: ContextKey[] = []
    for (const record of this.forkChildren.values()) {
      if (record.parentContextKey === parentContextKey) keys.push(record.childContextKey)
    }
    return keys
  }

  /**
   * The highest task pid any context has run for, never lower after a reap. Pids are issued in
   * order and never reused, so it is the last pid issued among the processes that reached this
   * kernel: `/proc` reports it as Linux's last pid and count of processes created.
   */
  lastTaskPid(): number {
    return this.highestTaskPid
  }

  /** Commit a staged record and its descriptor holds. A record that already exited stays gone. */
  publishProcess(contextKey: ContextKey): void {
    const proc = this.processes.get(contextKey)
    if (!proc?.alive || !proc.staged || proc.exec instanceof ExecReservation || proc.continuation)
      return
    proc.exec = undefined
    proc.staged = false
    proc.fds.commitStaged()
  }

  /**
   * Refuse an image no record may take, before anything is retained. Every request that hands a
   * record an image passes here: a spawn's clone, stage or attach, an exec successor's, and a
   * root's adoption.
   */
  admitImage(image: ImageRecord | undefined): void {
    if (image) checkImage(image)
  }

  /** Reject rebinding an existing context that belongs to another task or holds POSIX locks. */
  assertTaskBindable(proc: FsContext, task: TaskBinding): void {
    checkTaskBindable(proc, task, (pid) => this.engine.locks.hasProcessLocks(pid))
  }

  /**
   * Bind an unbound root record to its owner task on adoption commit, updating its POSIX lock
   * owner and `liveLockOwners` count atomically. Throws if the context exited/changed incarnation,
   * belongs to another task, or has active locks/pinned I/O under its old lock owner.
   */
  bindTask(contextKey: ContextKey, expectedIncarnation: bigint, task: TaskBinding): void {
    if (task.taskPid === NO_TASK) return
    const proc = this.processes.get(contextKey)
    if (!proc?.alive || proc.incarnation !== expectedIncarnation) {
      throw new VfsErrnoError(Errno.ESRCH, `Context ${contextKey} is no longer live`)
    }
    this.assertTaskBindable(proc, task)
    if (proc.taskPid === task.taskPid) return
    const oldLockOwner = proc.fds.lockOwnerPid
    const nextLockOwner = lockOwnerOf(contextKey, task.taskPid)
    proc.taskPid = task.taskPid
    if (oldLockOwner !== nextLockOwner) {
      adjustCount(this.liveLockOwners, oldLockOwner, -1)
      proc.fds.rebindLockOwner(nextLockOwner)
      adjustCount(this.liveLockOwners, nextLockOwner, 1)
    }
    this.highestTaskPid = Math.max(this.highestTaskPid, task.taskPid)
  }

  /** Replace the record: the old image may also belong to a fork child. */
  setComm(contextKey: ContextKey, comm: Uint8Array): void {
    const proc = this.requireProcess(contextKey)
    proc.image = proc.image ? { ...proc.image, comm } : { cmdline: new Uint8Array(0), comm }
  }

  /** An adopted root's record names the program its embedder runs it with; a set image stays. */
  requestImage(contextKey: ContextKey, image: ImageRecord): void {
    const proc = this.processes.get(contextKey)
    if (proc?.alive && !proc.image) proc.image = image
  }

  /**
   * The page resolved `contextKey`'s image: replace the staged record once with the argv admission
   * produced and the leased file's path. A record that exited or runs no image stays as it is.
   */
  publishImage(contextKey: ContextKey, argv: readonly string[], exePath: string | undefined): void {
    const proc = this.processes.get(contextKey)
    if (!proc?.alive || !proc.image) return
    proc.image = resolvedImage(proc.image, argv, exePath)
  }

  /**
   * Exit every record still pending under `port` and join its release, including an exit that
   * another request already started, so no caller sees the port clean while an OFD drops.
   */
  async reapPending(port: number): Promise<void> {
    // Each exit registers its release; one sweep then joins every release under the port.
    for (const proc of this.processes.values()) {
      if (proc.alive && proc.pendingPort === port) void this.exitProcess(proc.contextKey)
    }
    const releases: Promise<void>[] = []
    for (const [proc, released] of this.exiting) {
      if (proc.pendingPort === port) releases.push(released)
    }
    await Promise.all(releases)
  }

  ensureProcess(caller: CallerContext): FsContext {
    const existing = this.processes.get(caller.contextKey)
    if (!existing) this.assertUnusedContext(caller.contextKey)
    if (existing) {
      if (!existing.alive) {
        throw new VfsErrnoError(Errno.EBADF, `Process ${caller.contextKey} has already exited`)
      }
      return existing
    }
    return this.createProcess({ contextKey: caller.contextKey, caller })
  }

  getProcess(contextKey: ContextKey): FsContext | undefined {
    const proc = this.processes.get(contextKey)
    return proc?.alive ? proc : undefined
  }

  isIncarnationAlive(contextKey: ContextKey, incarnation: bigint): boolean {
    const proc = this.processes.get(contextKey)
    return proc !== undefined && proc.alive && proc.incarnation === incarnation
  }

  /** True once `contextKey` has been exited or context-retired (excludes discarded unattached records). */
  isRetired(contextKey: ContextKey): boolean {
    if (this.retired.has(contextKey) || this.retiredContexts.has(contextKey)) return true
    const proc = this.processes.get(contextKey)
    return proc !== undefined && !proc.alive
  }

  requireProcess(contextKey: ContextKey, expectedIncarnation?: bigint): FsContext {
    const proc = this.processes.get(contextKey)
    if (!proc || !proc.alive) {
      throw new VfsErrnoError(Errno.ESRCH, `Context ${contextKey} is not active`)
    }
    if (expectedIncarnation !== undefined && proc.incarnation !== expectedIncarnation) {
      throw new VfsErrnoError(Errno.ESRCH, `Context ${contextKey} incarnation expired`)
    }
    return proc
  }

  /**
   * Replace a process's credentials. The file-creation mask is process state, not a
   * credential, so it keeps the process's live value.
   */
  setCaller(contextKey: ContextKey, caller: CallerContext): void {
    const proc = this.requireProcess(contextKey)
    proc.caller = { ...cloneCaller(caller, contextKey), umask: proc.caller.umask }
  }

  /**
   * POSIX `umask`: the one live file-creation mask of a process, shared by its threads, applied
   * by every create, inherited by a spawned child and kept by exec. Returns the previous mask.
   */
  exchangeUmask(contextKey: ContextKey, mask: number): number {
    const proc = this.requireProcess(contextKey)
    const previous = proc.caller.umask
    proc.caller = { ...proc.caller, umask: mask & 0o777 }
    return previous
  }

  /** Pin the live `cwdRef` for a process context, staged context key, or active fork child across an async callback. */
  withCwdRefForContext<T>(
    cwdContext: ExecutableCwdContext,
    fn: (cwd: RetainedDirRef | undefined) => Promise<T>,
  ): Promise<T> {
    if ("forkParentContextKey" in cwdContext) {
      const parent = this.getProcess(cwdContext.forkParentContextKey)
      if (!parent) {
        return Promise.reject(
          new VfsErrnoError(
            Errno.ESRCH,
            `Parent context ${cwdContext.forkParentContextKey} is not active`,
          ),
        )
      }
      const child = this.activeForkChildForParent(parent.contextKey)
      if (!child) {
        return Promise.reject(
          new VfsErrnoError(
            Errno.ESRCH,
            `Context ${cwdContext.forkParentContextKey} has no active fork child`,
          ),
        )
      }
      return this.withCwdRef(child.contextKey, fn)
    }
    return this.withCwdRef(cwdContext.contextKey, fn)
  }

  /** Only the caller currently borrowing its parent's lane can name its unpublished pid. */
  activeForkCaller(
    contextKey: ContextKey,
    pid: number,
  ): { parent: FsContext; child: FsContext } | undefined {
    if (!this.forkChildren.size) return undefined
    const record = this.forkChildren.get(contextKey)
    if (!record) return undefined
    const child = this.getProcess(record.childContextKey)
    if (!child || child.taskPid !== pid) return undefined
    const parent = this.getProcess(record.parentContextKey)
    if (!parent || parent.taskPid === NO_TASK) return undefined
    return { parent, child }
  }

  /** The fork child borrowing `parentContextKey`'s lane; a parent has at most one. */
  private activeForkChildForParent(parentContextKey: ContextKey): FsContext | undefined {
    for (const record of this.forkChildren.values()) {
      if (record.parentContextKey === parentContextKey)
        return this.getProcess(record.childContextKey)
    }
    return undefined
  }

  /** Run an async VFS operation with a pinned reference to `contextKey`'s inode-bound `cwd`. */
  async withCwdRef<T>(
    contextKey: ContextKey,
    fn: (cwd: RetainedDirRef | undefined) => Promise<T>,
  ): Promise<T> {
    const proc = this.requireProcess(contextKey)
    const pinned = proc.cwdRef ? this.engine.cloneRetainedDirectory(proc.cwdRef) : undefined
    let bodyErr: unknown
    let hasBodyErr = false
    let result!: T
    try {
      result = await fn(pinned)
    } catch (err) {
      hasBodyErr = true
      bodyErr = err
    }
    if (pinned) {
      try {
        await this.engine.releaseRetainedDirectory(pinned)
      } catch (releaseErr) {
        if (!hasBodyErr) throw releaseErr
      }
    }
    if (hasBodyErr) throw bodyErr
    return result
  }

  /** Change process current working directory by retaining the verified directory `(mountId, ino)`. */
  async chdir(contextKey: ContextKey, path: BytePath, authorize?: () => void): Promise<void> {
    const { previousRef } = await this.swapCwd(contextKey, path, authorize)
    await this.releaseCwdSnapshot(previousRef)
  }

  /**
   * Atomically swap `contextKey`'s cwd to `path` after validating directory permissions via
   * `retainDirectory`, transferring ownership of the displaced `previousRef` and returning
   * `(incarnation, appliedGeneration)` with no await window after the swap.
   */
  async swapCwd(
    contextKey: ContextKey,
    path: BytePath,
    authorize?: () => void,
  ): Promise<{
    readonly incarnation: bigint
    readonly previousRef: RetainedDirRef | undefined
    readonly appliedGeneration: number
  }> {
    const proc = this.requireProcess(contextKey)
    const raw = encodeBytePath(path)
    const nextRef = await this.withCwdRef(contextKey, (cwd) =>
      this.engine.retainDirectory(raw, proc.caller, cwd),
    )
    try {
      if (!proc.alive)
        throw new VfsErrnoError(Errno.ESRCH, `Context ${contextKey} exited during chdir`)
      authorize?.()
    } catch (error) {
      await this.engine.releaseRetainedDirectory(nextRef)
      throw error
    }
    const previousRef = proc.cwdRef
    proc.cwdRef = nextRef
    const appliedGeneration = ++proc.cwdGeneration
    return { incarnation: proc.incarnation, previousRef, appliedGeneration }
  }

  /**
   * Internal root reset (bypasses directory search checks because `"/"` is the default root state),
   * transferring ownership of the displaced `previousRef` and returning `(incarnation, appliedGeneration)`.
   */
  swapCwdToRoot(contextKey: ContextKey): {
    readonly incarnation: bigint
    readonly previousRef: RetainedDirRef | undefined
    readonly appliedGeneration: number
  } {
    const proc = this.requireProcess(contextKey)
    const previousRef = proc.cwdRef
    proc.cwdRef = undefined
    const appliedGeneration = ++proc.cwdGeneration
    return { incarnation: proc.incarnation, previousRef, appliedGeneration }
  }

  /** Change process current working directory to the directory referenced by `dirFd`. */
  async fchdir(
    contextKey: ContextKey,
    dirFd: number,
    call?: DescriptorBorrow,
    authorize?: () => void,
  ): Promise<void> {
    const proc = this.requireProcess(contextKey)
    const entry = proc.fds.get(dirFd, call)
    if (!entry || entry.ofd.isClosed) {
      throw new VfsErrnoError(Errno.EBADF, `Bad file descriptor ${dirFd}`)
    }
    // A path-only directory changes directory too: `retainDirectory` checks search permission.
    if (!holdsInode(entry.ofd.resource)) {
      throw new VfsErrnoError(Errno.ENOTDIR, `Descriptor ${dirFd} is not a directory`)
    }
    const file = entry.ofd.resource.file
    entry.ofd.pinIo()
    let nextRef: RetainedDirRef
    try {
      nextRef = await this.engine.retainDirectory(DOT_BYTES, proc.caller, {
        mountId: file.mountId,
        dirIno: file.inode,
      })
    } finally {
      await entry.ofd.unpinIo()
    }
    try {
      if (!proc.alive)
        throw new VfsErrnoError(Errno.ESRCH, `Context ${contextKey} exited during fchdir`)
      authorize?.()
    } catch (error) {
      await this.engine.releaseRetainedDirectory(nextRef)
      throw error
    }
    const prevRef = proc.cwdRef
    proc.cwdRef = nextRef
    proc.cwdGeneration++
    await this.releaseCwdSnapshot(prevRef)
  }

  /** Reset process working directory back to the namespace root (`/`), releasing any retained dir. */
  async resetCwdToRoot(contextKey: ContextKey): Promise<void> {
    const { previousRef } = this.swapCwdToRoot(contextKey)
    await this.releaseCwdSnapshot(previousRef)
  }

  /** Reconstruct the current canonical absolute pathname of `contextKey`'s retained working directory. */
  async getcwd(contextKey: ContextKey): Promise<Uint8Array> {
    const proc = this.requireProcess(contextKey)
    if (!proc.cwdRef) return new Uint8Array(ROOT_BYTES)
    return this.withCwdRef(contextKey, async (cwd) => {
      if (!cwd) return new Uint8Array(ROOT_BYTES)
      return this.engine.reconstructRetainedDirPath(cwd, proc.caller)
    })
  }

  /** Register a lane/thread cancellation callback for signal-safe wait interruption (`K6`). */
  registerThreadCancel(contextKey: ContextKey, tid: number, cancel: () => void): () => void {
    const proc = this.requireProcess(contextKey)
    let set = proc.threadCancels.get(tid)
    if (!set) {
      set = new Set()
      proc.threadCancels.set(tid, set)
    }
    set.add(cancel)
    return () => {
      set.delete(cancel)
      if (set.size === 0) proc.threadCancels.delete(tid)
    }
  }

  /** Deliver a signal to `contextKey`, waking any parked blocking syscalls/locks/socket waits with `EINTR`. */
  deliverSignal(contextKey: ContextKey, signal: number): void {
    const proc = this.processes.get(contextKey)
    if (!proc || !proc.alive) throw new VfsErrnoError(Errno.ESRCH, `No such context ${contextKey}`)
    for (const listener of this.signalListeners) listener(contextKey, signal)
    for (const set of Array.from(proc.threadCancels.values())) {
      for (const cancel of Array.from(set)) cancel()
    }
  }

  /**
   * Retire a superseded context (exec predecessor on commit, or staged successor on rollback):
   * fences the old identity immediately, keeps a joinable tombstone while OFDs drain, releases
   * `FD_CLOEXEC` POSIX record locks when retiring an active predecessor, and preserves its task's
   * inherited locks (I5).
   */
  retireContext(contextKey: ContextKey, successor?: ContextKey): Promise<void> {
    const next = successor === undefined ? undefined : this.requireProcess(successor)
    const exec = next?.exec
    if (
      exec instanceof ExecReservation ||
      (successor !== undefined && (!exec || exec.source !== this.processes.get(contextKey)))
    )
      throw new VfsErrnoError(Errno.ESRCH, "Mismatched exec predecessor")
    this.retired.add(contextKey)
    this.retiredContexts.add(contextKey)
    const proc = this.processes.get(contextKey)
    if (!proc) {
      this.onContextRetired?.(contextKey)
      return Promise.resolve()
    }
    return this.startRelease(proc, "retire", {
      successor: next,
      explicitEntries: exec?.explicitEntries,
    })
  }

  /** Retire an acknowledged stage or join its cleanup, including a failed release. */
  retireStagedContext(contextKey: ContextKey): Promise<void> {
    const proc = this.getProcess(contextKey)
    if (proc) return this.retireContext(proc.contextKey)
    return this.retiringByKey.get(contextKey) ?? Promise.resolve()
  }

  /** Release a retained cwd ref returned by `swapCwd`. */
  async releaseCwdSnapshot(ref: RetainedDirRef | undefined): Promise<void> {
    if (ref) await this.engine.releaseRetainedDirectory(ref).catch(() => {})
  }

  /**
   * Restore `contextKey`'s `cwdRef` to `nextRef` only if `contextKey` still names the same process incarnation
   * (`expectedIncarnation`) and its cwd generation still matches `expectedGeneration`.
   * Always releases whichever ref is not installed.
   */
  async restoreCwdRefIfMatch(
    contextKey: ContextKey,
    expectedIncarnation: bigint,
    expectedGeneration: number,
    nextRef: RetainedDirRef | undefined,
  ): Promise<boolean> {
    const proc = this.processes.get(contextKey)
    if (
      !proc ||
      !proc.alive ||
      proc.incarnation !== expectedIncarnation ||
      proc.cwdGeneration !== expectedGeneration
    ) {
      await this.releaseCwdSnapshot(nextRef)
      return false
    }
    const prevRef = proc.cwdRef
    proc.cwdRef = nextRef
    proc.cwdGeneration++
    await this.releaseCwdSnapshot(prevRef)
    return true
  }

  /**
   * Roll back a process record created speculatively (for example during `initProcessCwd` before
   * root admission committed) without tombstoning `contextKey`, guarded by `(incarnation, cwdGeneration)`
   * so context reuse or later cwd updates are never affected.
   */
  async discardUnattachedProcess(
    contextKey: ContextKey,
    expectedIncarnation: bigint,
    expectedGeneration: number,
  ): Promise<boolean> {
    const proc = this.processes.get(contextKey)
    if (
      !proc ||
      !proc.alive ||
      proc.incarnation !== expectedIncarnation ||
      proc.cwdGeneration !== expectedGeneration
    ) {
      return false
    }
    proc.alive = false
    proc.rootGrant = undefined
    this.processes.delete(contextKey)
    this.onContextRetired?.(contextKey)
    for (const listener of Array.from(this.contextReleaseListeners)) {
      listener(proc.contextKey)
    }
    adjustCount(this.liveLockOwners, proc.fds.lockOwnerPid, -1)
    const cwdRef = proc.cwdRef
    proc.cwdRef = undefined
    await this.releaseCwdSnapshot(cwdRef)
    return true
  }

  /**
   * K6 process exit: mark exited, release ALL PID-scoped POSIX locks, detach FDs,
   * and release session controlling-terminal ownership when the last
   * published session member exits — all synchronously BEFORE yielding or admitting PID/SID reuse.
   */
  exitProcess(contextKey: ContextKey): Promise<void> {
    const proc = this.processes.get(contextKey)
    if (!proc) {
      this.retired.add(contextKey)
      this.onContextRetired?.(contextKey)
      return Promise.resolve()
    }
    return this.startRelease(proc, "exit")
  }

  /** Register the teardown promise before running synchronous release hooks so listeners join it. */
  private startRelease(
    proc: FsContext,
    mode: "exit" | "retire",
    options?: ContextRetirement,
  ): Promise<void> {
    const pending = this.exiting.get(proc)
    if (pending) return pending
    if (!proc.alive) return this.retiringByKey.get(proc.contextKey) ?? Promise.resolve()
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    // A failed stage reply may be followed by rollback by key. Keep failed cleanup
    // joinable on the tombstone so the second caller cannot mistake it for success.
    const tracked = promise.finally(() => this.exiting.delete(proc))
    const forget = () => {
      if (this.retiringByKey.get(proc.contextKey) === tracked)
        this.retiringByKey.delete(proc.contextKey)
    }
    void tracked.then(forget, () => {
      if (!proc.staged) forget()
    })
    this.exiting.set(proc, tracked)
    this.retiringByKey.set(proc.contextKey, tracked)
    void this.release(proc, mode, options).then(resolve, reject)
    return tracked
  }

  private async release(
    proc: FsContext,
    mode: "exit" | "retire",
    options?: ContextRetirement,
  ): Promise<void> {
    const { contextKey } = proc
    for (const listener of Array.from(this.leavingListeners))
      listener(contextKey, options?.successor ?? proc)
    proc.alive = false
    proc.rootGrant = undefined
    if (proc.continuation) {
      proc.continuation.cancel.abort()
      await proc.continuation.task.catch(() => {})
      proc.continuation = undefined
    }
    proc.exec = undefined
    for (const listener of Array.from(this.contextReleaseListeners)) {
      listener(proc.contextKey)
    }
    adjustCount(this.liveLockOwners, proc.fds.lockOwnerPid, -1)
    const isLastLiveForTask = !this.liveLockOwners.has(proc.fds.lockOwnerPid)
    const releaseCloexecLocks = options?.releaseCloexecLocks ?? !proc.staged
    // A record that never ran keeps no pid of its own to revoke: an exec successor's lives on in
    // its source, so the ring references it inherited go back here.
    const detachedFds =
      mode === "exit" || isLastLiveForTask
        ? proc.fds.detachAllForExit({
            releaseTaskLocks: isLastLiveForTask,
            retireHolds: proc.staged === true,
          })
        : proc.fds.detachAllForContextRetire({
            releaseCloexecLocks,
            explicitEntries: options?.explicitEntries,
          })
    this.onContextRetired?.(contextKey)
    for (const listener of Array.from(this.exitListeners)) {
      listener(contextKey, proc.incarnation)
    }
    for (const set of Array.from(proc.threadCancels.values())) {
      for (const cancel of Array.from(set)) cancel()
    }
    proc.threadCancels.clear()
    const cwdRef = proc.cwdRef
    proc.cwdRef = undefined
    if (cwdRef) await this.engine.releaseRetainedDirectory(cwdRef).catch(() => {})
    for (const entry of detachedFds) {
      await entry.ofd.drop()
    }
    // Descriptors closed before the release still reclaim their descriptions; the tombstone
    // resolves only after those finish, and their failures fail the release.
    let reclaimFailure: { readonly error: unknown } | undefined
    await proc.fds.reclaimed().catch((error: unknown) => {
      reclaimFailure = { error }
    })
    const orphanForkChildren = this.listForkChildrenByParent(proc.contextKey)
    for (let i = 0; i < orphanForkChildren.length; i++) {
      await this.exitForkChild(orphanForkChildren[i]!, ForkExitMode.EXIT).catch(() => {})
    }
    if (reclaimFailure) throw reclaimFailure.error
  }

  async exitAll(): Promise<void> {
    const exits = Array.from(this.processes.keys(), (contextKey) => this.exitProcess(contextKey))
    await joinReleases(exits.concat(Array.from(this.exiting.values())))
  }

  /** Return the raw `memfd_create` name bytes if `file` names an anonymous memfd inode. */
  getMemfdName(file: VfsOpenFile): Uint8Array | undefined {
    return this.engine.getMemfdName(file)
  }

  /** Publish a fully built record: shared by create, fork and spawn. */
  private commitChild(proc: FsContext, sourceContextKey?: ContextKey): FsContext {
    this.processes.set(proc.contextKey, proc)
    adjustCount(this.liveLockOwners, proc.fds.lockOwnerPid, 1)
    if (sourceContextKey !== undefined) this.onContextInherited?.(sourceContextKey, proc.contextKey)
    return proc
  }

  /** A successor context is fresh: never retired, and no record for it, not even a tombstone. */
  private assertUnusedContext(contextKey: ContextKey): void {
    if (this.retired.has(contextKey) || this.processes.has(contextKey))
      throw new VfsErrnoError(Errno.EEXIST, `Context ${contextKey} already exists`)
  }

  /** A context key is never live twice and never reused once retired. */
  private assertContextAvailable(contextKey: ContextKey): void {
    if (this.retiredContexts.has(contextKey)) {
      throw new VfsErrnoError(Errno.EEXIST, `Context ${contextKey} has been retired`)
    }
    const existing = this.processes.get(contextKey)
    if (existing?.alive) {
      throw new VfsErrnoError(Errno.EEXIST, `Context ${contextKey} already exists`)
    }
  }
}
