import type { ContextKey } from "../../vfs/types.js"
import type {
  StageContextResult,
  StageForkSlot,
  StageExpectedGrant,
  StageFileAction,
  StageGuestFdSpec,
  StagePreopenSpec,
} from "../../vfs/kernel/process-table.js"
import {
  decodeStageContextReply,
  decodeReadyStages,
  encodeSpawnFdsFrame,
  encodeStageContextPayload,
} from "../../vfs/transport/authority-lane.js"

let forkSnapshotModule: Promise<typeof import("../../vfs/transport/fork-snapshot.js")> | undefined
function loadForkSnapshot(): Promise<typeof import("../../vfs/transport/fork-snapshot.js")> {
  return (forkSnapshotModule ??= import("../../vfs/transport/fork-snapshot.js"))
}
import type { ImageRecord } from "../../vfs/kernel/image-record.js"
import { Errno, isVfsErrnoError } from "../../vfs/errno.js"
import {
  AUTHORITY_INCARNATION_MAX,
  AUX_LEN_NONE,
  AuthorityOpcode,
  encodeContextKey,
  DoorbellState,
  ERRNO_OWNER_LOST,
  FRAME_LEN_NONE,
  GUEST_FRAME_SEQ_START,
  LANE_CONTROL_BYTES,
  LANE_CONTROL_WORDS,
  LANE_PAYLOAD_BYTES,
  LaneCancel,
  LaneState,
  SpawnFdsFlagBit,
  StageContextFlagBit,
  ReplyFlagBit,
  WORD_REPLY_FLAGS,
  WORD_ARG0_HI,
  WORD_ARG0_LO,
  WORD_ARG1_HI,
  WORD_ARG1_LO,
  WORD_ARG2_HI,
  WORD_ARG2_LO,
  WORD_AUX_LEN,
  WORD_CANCEL,
  WORD_DOORBELL_SEQ,
  WORD_DOORBELL_STATE,
  WORD_ERRNO,
  WORD_FLAGS,
  WORD_FRAME_LEN,
  WORD_GUEST_FRAME_SEQ,
  WORD_KICK_ARMED,
  WORD_OPCODE,
  WORD_OWNER_EPOCH,
  WORD_REPLY_INCARNATION,
  WORD_REPLY_KICK_ARMED,
  WORD_REQUEST_INCARNATION,
  WORD_RES_HI,
  WORD_RES_LO,
  WORD_STATE,
  WORD_WAIT_SEQ,
} from "../../vfs/transport/lane-layout.js"
import { forkExitModeToWire, ForkExitMode } from "../../vfs/kernel/fork-exit-mode.js"
import { packTaskBinding, type TaskBinding } from "../../vfs/kernel/task-binding.js"
import { posixToWasiErrno } from "../../vfs/wasi/errno-map.js"
import {
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsNotify,
  atomicsStore,
  closePort,
  Int32ArrayConstructor,
  KickFlag,
  objectFreeze,
  postPortMessage,
  PromiseConstructor,
  Uint8ArrayConstructor,
} from "../intrinsics.js"
import { ProcessErrno, ProcessError } from "../types.js"
import { SequenceWait, WakeTick } from "./wake.js"

/** Longest park on the reply sequence before a recheck: WebKit can lose a waitAsync wake. */
const REPLY_RECHECK_MS = 250
/** The fds of every reply other than a successful clone, which no caller reads. */
const NO_FDS: number[] = []
const NO_REPLY_FLAGS = 0
const NO_BYTES = new Uint8Array(0)

/** Advance the strictly serial authority-lane sequence counter in positive 31-bit ints (`1..0x7fffffff`). */
export function nextAuthorityIncarnation(current: number): number {
  return current >= AUTHORITY_INCARNATION_MAX || current < 0 ? 1 : current + 1
}

/**
 * Test barriers; production passes none. `publishing` sits between the state read and the
 * publication CAS, `waiting` before each reply park, and `held` marks an exit that waits for the
 * kernel stop.
 */
export const FORK_PART_DECODED = "fork-part-decoded"
export type KernelLaneStep = "publishing" | "waiting" | "held" | typeof FORK_PART_DECODED

/**
 * The kernel was lost under a call. `published` says the kernel may have taken the request:
 * a clone it took may own a pending record and its descriptions until the kernel stops.
 */
export class KernelLaneLost extends ProcessError {
  constructor(readonly published: boolean) {
    super(29, "filesystem kernel is lost")
  }
}

/** Spawn returns the original failure to the caller and reports a failed retirement separately. */
export class StageRollbackError extends AggregateError {
  constructor(
    failure: unknown,
    readonly cleanup: unknown,
  ) {
    super([failure, cleanup], "Stage and retirement failed", { cause: failure })
  }
}

export interface LaneStageContextOptions {
  readonly parentContextKey: ContextKey
  readonly childContextKey: ContextKey
  /** The task a spawned child runs for; a `sameTask` child keeps its parent's. */
  readonly task?: TaskBinding
  readonly sameTask?: boolean
  readonly dropCloexec?: boolean
  readonly actions?: readonly StageFileAction[]
  readonly preopens?: readonly StagePreopenSpec[]
  readonly sourceFds?: readonly number[]
  /** Clone only these parent fds, each one the parent holds (`StageContextFlagBit.HELD_FDS`). */
  readonly heldFds?: readonly number[]
  /** The parent fds whose held pipe ends the child keeps by slot (`StageContextRequest`). */
  readonly endpointFds?: readonly number[]
  readonly guestFds?: readonly StageGuestFdSpec[]
  readonly hasMachineId?: boolean
  readonly includeCwd?: boolean
  readonly expectedGrants?: readonly StageExpectedGrant[]
  /** Authoritative full-fork snapshot: clone committed table synchronously and return every slot. */
  readonly forkSnapshot?: boolean
  readonly forkSignal?: AbortSignal
  /** The program the child runs; absent, it keeps its parent's. */
  readonly image?: ImageRecord
}

/** How a lane call reads its reply: not at all, as integers, or as a byte frame. */
const ReplyRead = objectFreeze({ NONE: "none", INTS: "ints", BYTES: "bytes" } as const)
type ReplyReadMode = (typeof ReplyRead)[keyof typeof ReplyRead]

interface CallOptions {
  readonly flags: number
  readonly arg0: bigint
  readonly arg1: bigint
  readonly arg2: bigint
  readonly fds?: readonly number[]
  readonly payload?: Uint8Array
  readonly readReply: ReplyReadMode
}

const ReplyKind = { done: "done", lost: "lost" } as const

type Reply =
  | {
      readonly kind: typeof ReplyKind.done
      readonly errno: number
      readonly res: bigint
      readonly fds: number[]
      readonly bytes?: Uint8Array
      readonly flags?: number
    }
  | { readonly kind: typeof ReplyKind.lost; readonly published: boolean }

/**
 * The process owner's authority lane on the filesystem kernel: the guest client's framing,
 * doorbell and sequence-before-state reply wait, without a port. Calls run one at a time. The
 * lane's epoch word is a durable loss latch: the page clears it before it marks the lane lost.
 * Loss settles clones at once; an exit stays pending until `stopped`, the page's proof that the
 * kernel Worker and every record it owned are gone. `stopped` also drops the lane's view and
 * resolves once no call still holds one, so the page can then let the lane and its charge go.
 */
export class LaneKernel {
  /** The whole lane: control words, then the payload. Dropped once the kernel is stopped. */
  private ctrl: Int32Array | undefined
  private payloadBytes: Uint8Array | undefined
  /**
   * Where a call encodes its payload before `writeFrame` copies it into the lane, made on the
   * first call that sends one. Calls run one at a time and nothing keeps a view of it past its
   * call, so one buffer serves every call.
   */
  private scratch: Uint8Array | undefined
  private tail: Promise<void> = PromiseConstructor.resolve()
  private incarnation = 0
  private lost = false
  private resolveStop!: () => void
  private readonly stop = new PromiseConstructor<void>((resolve) => {
    this.resolveStop = resolve
  })
  /** The reply sequence's untimed wait; dropped with the lane's view. */
  private sequence: SequenceWait | undefined
  private readonly listeners = new Set<() => void>()
  private watching?: number
  private unwatch?: () => void
  private readonly wake = () => {
    for (const finish of this.listeners) finish()
  }
  private readonly stages = new Map<
    ContextKey,
    ReturnType<typeof PromiseConstructor.withResolvers<StageContextResult>>
  >()
  private collecting = false
  private rescan = false
  private wakeCollector?: () => void

  constructor(
    sab: SharedArrayBuffer,
    private readonly epoch: number,
    private readonly barrier?: (step: KernelLaneStep) => Promise<void> | void,
    /** The owner's shared backstop. Tests pass `null` to prove progress without it. */
    private readonly tick: WakeTick | null = new WakeTick(REPLY_RECHECK_MS),
    private readonly port?: MessagePort,
  ) {
    this.ctrl = new Int32ArrayConstructor(sab)
    this.payloadBytes = new Uint8ArrayConstructor(sab, LANE_CONTROL_BYTES, LANE_PAYLOAD_BYTES)
    this.sequence = new SequenceWait(this.ctrl, WORD_WAIT_SEQ)
    if (this.port) {
      this.port.onmessage = this.wake
    }
  }

  /**
   * Clone `fds` of `sourceContextKey` into new context `childContextKey`, which runs for `task` and, when
   * `image` is given, that program; without it the child keeps the source's.
   */
  spawnFds(
    sourceContextKey: ContextKey,
    childContextKey: ContextKey,
    fds: readonly number[],
    task: TaskBinding,
    expectedIncarnations?: readonly number[],
    targets?: readonly number[],
    image?: ImageRecord,
  ): Promise<number[]> {
    return this.turn(async () => {
      const { flags, wireWords } = encodeSpawnFds(fds, expectedIncarnations, targets)
      const framed =
        image === undefined ? undefined : spawnFdsPayload(image, wireWords, this.payloadScratch())
      const reply = await this.call(AuthorityOpcode.SPAWN_FDS, {
        flags: framed === undefined ? flags : flags | SpawnFdsFlagBit.WITH_IMAGE,
        arg0: encodeContextKey(sourceContextKey),
        arg1: encodeContextKey(childContextKey),
        arg2: packTaskBinding(task),
        ...(framed === undefined ? { fds: wireWords } : { payload: framed }),
        readReply: ReplyRead.INTS,
      })
      if (reply.kind === ReplyKind.lost) throw new KernelLaneLost(reply.published)
      if (reply.errno !== 0) throw kernelError(reply.errno, "SPAWN_FDS failed")
      return reply.fds
    })
  }

  /** Stage a full successor context with ordered `posix_spawn` file actions and implicit preopens (I6). */
  stageContext(options: LaneStageContextOptions): Promise<StageContextResult> {
    return this.sendStage(options)
  }

  get hasPendingStages(): boolean {
    return this.stages.size > 0
  }

  /** Register the key in the stage turn, but never keep that turn while waiting for the peer. */
  stageSpawnContext(
    options: LaneStageContextOptions,
    pending: (key: ContextKey) => AbortSignal,
  ): Promise<StageContextResult> {
    return this.sendStage(options, pending)
  }

  private async sendStage(
    options: LaneStageContextOptions,
    pending?: (key: ContextKey) => AbortSignal,
  ): Promise<StageContextResult> {
    const { parentContextKey, childContextKey } = options
    const stage = await this.turn(async () => {
      const arg0 = encodeContextKey(parentContextKey)
      const arg1 = encodeContextKey(childContextKey)
      const flags = stageContextFlags(options)
      const payload = stageContextFrame(() => this.payloadScratch(), options)
      const reply = await this.call(AuthorityOpcode.STAGE_CONTEXT, {
        flags: pending ? flags | StageContextFlagBit.MAY_PEND : flags,
        arg0,
        arg1,
        arg2: packTaskBinding(options.task),
        payload,
        readReply: ReplyRead.BYTES,
      })
      if (reply.kind === ReplyKind.lost) throw new KernelLaneLost(reply.published)
      if (reply.errno) throw kernelError(reply.errno, "STAGE_CONTEXT failed")
      if (reply.res !== arg1)
        return { failure: kernelError(Errno.EIO, "Unexpected staged context key") }
      const forkSnapshot = (flags & StageContextFlagBit.FORK_SNAPSHOT) !== 0
      if (reply.flags === ReplyFlagBit.STAGE_PENDING) {
        if (!pending || forkSnapshot || reply.bytes?.byteLength !== FRAME_LEN_NONE)
          return { failure: kernelError(Errno.EIO, "Unexpected pending stage") }
        // The callback takes rollback ownership, including when it throws.
        return { wait: this.registerStage(childContextKey, pending(childContextKey)) }
      }
      if (forkSnapshot) {
        if (((reply.flags ?? 0) & ReplyFlagBit.FORK_SNAPSHOT) === 0 || !reply.bytes)
          return { failure: kernelError(Errno.EIO, "Invalid stage reply") }
        return { wait: this.collectFork(reply, reply.bytes, childContextKey, options.forkSignal) }
      }
      try {
        return stageResult(reply, childContextKey)
      } catch (failure) {
        return { failure }
      }
    })
    if ("failure" in stage)
      return this.rejectStage(childContextKey, stage.failure, options.forkSnapshot)
    return "wait" in stage ? stage.wait : stage
  }

  private async rejectStage(
    key: ContextKey,
    failure: unknown,
    forkSnapshot?: boolean,
  ): Promise<never> {
    try {
      await this.retireStagedContext(key)
    } catch (cleanup) {
      // A fork's allocation fence joins the failed release on the tombstone and reports it separately.
      if (!forkSnapshot) throw new StageRollbackError(failure, cleanup)
    }
    throw failure
  }

  private async readForkPart(key: bigint, start: number, signal?: AbortSignal) {
    const reply = await this.turn(() => {
      signal?.throwIfAborted()
      return this.call(AuthorityOpcode.COLLECT_FORK, {
        flags: 0,
        arg0: key,
        arg1: BigInt(start),
        arg2: 0n,
        readReply: ReplyRead.BYTES,
      })
    })
    // Even an unpublished continuation follows a successful STAGE_CONTEXT.
    if (reply.kind === ReplyKind.lost) throw new KernelLaneLost(true)
    if (reply.errno) throw kernelError(reply.errno, "COLLECT_FORK failed")
    if (reply.res !== key) throw kernelError(Errno.EIO, "Unexpected collected context key")
    if (!reply.bytes) throw kernelError(Errno.EIO, "Invalid COLLECT_FORK reply")
    return { ...reply, bytes: reply.bytes }
  }

  private async collectFork(
    first: Extract<Reply, { kind: typeof ReplyKind.done }>,
    firstBytes: Uint8Array,
    childContextKey: ContextKey,
    signal?: AbortSignal,
  ): Promise<StageContextResult> {
    // Leave the first turn before decoding or queueing a continuation or retirement.
    await this.tail
    const key = encodeContextKey(childContextKey)
    const forkSlots: StageForkSlot[] = []
    try {
      const { decodeForkPart } = await loadForkSnapshot()
      const { total, stagedCwd } = decodeForkPart(firstBytes, first.flags ?? 0, forkSlots)
      while (forkSlots.length < total) {
        await this.barrier?.(FORK_PART_DECODED)
        signal?.throwIfAborted()
        const reply = await this.readForkPart(key, forkSlots.length, signal)
        signal?.throwIfAborted()
        decodeForkPart(reply.bytes, reply.flags ?? 0, forkSlots, total)
      }
      signal?.throwIfAborted()
      return {
        childContextKey,
        forkSlots,
        preopenFds: [],
        vfsEntries: [],
        ...(stagedCwd === undefined ? {} : { stagedCwd }),
      }
    } catch (failure) {
      return this.rejectStage(childContextKey, failure, true)
    }
  }

  private registerStage(key: ContextKey, signal: AbortSignal): Promise<StageContextResult> {
    const stages = this.stages
    const waiter = PromiseConstructor.withResolvers<StageContextResult>()
    const cancel = () => {
      stages.delete(key)
      waiter.reject(new ProcessError(ProcessErrno.SRCH, "Spawning image retired"))
      if (!stages.size) this.wakeCollector?.()
    }
    if (signal.aborted) {
      cancel()
      return waiter.promise
    }
    stages.set(key, waiter)
    signal.addEventListener("abort", cancel, { once: true })
    this.rescan = true
    this.wakeCollector?.()
    if (!this.collecting) void this.collectStages()
    return waiter.promise.finally(() => signal.removeEventListener("abort", cancel))
  }

  /** One scanner per attachment. Only a real change after our empty reply can start another scan. */
  private async collectStages(): Promise<void> {
    const stages = this.stages
    this.collecting = true
    try {
      while (stages.size) {
        this.rescan = false
        const reply = await this.turn(() =>
          this.call(AuthorityOpcode.STAGED_READY, {
            flags: 0,
            arg0: 0n,
            arg1: 0n,
            arg2: 0n,
            readReply: ReplyRead.BYTES,
          }),
        )
        if (reply.kind === ReplyKind.lost) throw new KernelLaneLost(true)
        if (reply.errno) throw kernelError(reply.errno, "STAGED_READY failed")
        if (reply.flags !== NO_REPLY_FLAGS || !reply.bytes)
          throw kernelError(Errno.EIO, "Invalid staged readiness reply")
        const ready = decodeReadyStages(reply.bytes)
        for (const key of ready) await this.collectOne(key)
        if (!ready.length && !this.rescan && stages.size)
          await this.waitForStages(Number(reply.res) | 0)
      }
    } catch (error) {
      for (const waiter of stages.values()) waiter.reject(error)
      stages.clear()
    } finally {
      this.collecting = false
    }
  }

  private async collectOne(key: ContextKey): Promise<void> {
    const stages = this.stages
    const waiter = stages.get(key)
    if (!waiter) return
    try {
      const arg0 = encodeContextKey(key)
      const reply = await this.turn(() =>
        this.call(AuthorityOpcode.COLLECT_STAGED, {
          flags: 0,
          arg0,
          arg1: 0n,
          arg2: 0n,
          readReply: ReplyRead.BYTES,
        }),
      )
      if (reply.kind === ReplyKind.lost) throw new KernelLaneLost(true)
      if (reply.errno) throw kernelError(reply.errno, "COLLECT_STAGED failed")
      if (reply.res !== arg0) throw kernelError(Errno.EIO, "Unexpected collected context key")
      waiter.resolve(stageResult(reply, key))
    } catch (error) {
      waiter.reject(error)
    } finally {
      stages.delete(key)
    }
  }

  private async waitForStages(observed: number): Promise<void> {
    // DONE is visible just before the kernel advances WAIT_SEQ. If we got there first,
    // let that increment arrive too. A delayed port kick must not trigger an empty scan.
    const before = (observed - 1) | 0
    while (this.stages.size && !this.rescan && !this.isLost()) {
      const current = atomicsLoad(this.ctrl!, WORD_WAIT_SEQ)
      if (current !== observed && current !== before) break
      await this.waitReply(this.ctrl!, this.sequence!, current, true)
      this.wakeCollector = undefined
    }
    if (this.isLost()) throw new KernelLaneLost(true)
  }

  /** The kernel's nanoseconds since boot. */
  async bootClock(): Promise<bigint> {
    const reply = await this.turn(() =>
      this.call(AuthorityOpcode.READ_BOOT_CLOCK, {
        flags: 0,
        arg0: 0n,
        arg1: 0n,
        arg2: 0n,
        readReply: ReplyRead.NONE,
      }),
    )
    if (reply.kind === ReplyKind.lost) throw new KernelLaneLost(reply.published)
    if (reply.errno !== 0) throw kernelError(reply.errno, "READ_BOOT_CLOCK failed")
    return reply.res
  }

  /** Prevent a late attachment even if no record exists yet. */
  fenceContext(contextKey: ContextKey): Promise<void> {
    return this.retire(encodeContextKey(contextKey), 0n)
  }

  /** Join cleanup even after an acknowledged stage has left the live table. */
  retireStagedContext(contextKey: ContextKey): Promise<void> {
    return this.retire(0n, encodeContextKey(contextKey))
  }

  private async retire(arg0: bigint, arg1: bigint): Promise<void> {
    const reply = await this.turn(() =>
      this.call(AuthorityOpcode.RETIRE_CONTEXT, {
        flags: 0,
        arg0,
        arg1,
        arg2: 0n,
        readReply: ReplyRead.NONE,
      }),
    )
    if (reply.kind !== ReplyKind.lost) {
      if (reply.errno !== 0) throw kernelError(reply.errno, "RETIRE_CONTEXT failed")
      return
    }
    void this.barrier?.("held")
    return this.stop
  }

  /** Atomically enter Phase 1 fork child mode on `parentLaneId`, borrowing its `slotTableSab` in place (I7). */
  async forkEnterChild(
    parentLaneId: number,
    childContextKey: ContextKey,
    childTaskPid: number,
  ): Promise<ContextKey> {
    const arg1 = encodeContextKey(childContextKey)
    const reply = await this.turn(() =>
      this.call(AuthorityOpcode.FORK_ENTER_CHILD, {
        flags: 0,
        arg0: BigInt(parentLaneId),
        arg1,
        arg2: BigInt(childTaskPid),
        readReply: ReplyRead.NONE,
      }),
    )
    if (reply.kind === ReplyKind.lost) throw new KernelLaneLost(reply.published)
    if (reply.errno !== 0) throw kernelError(reply.errno, "FORK_ENTER_CHILD failed")
    if (reply.res !== arg1) {
      await this.forkExitChild(parentLaneId, childContextKey, ForkExitMode.EXIT)
      throw kernelError(Errno.EIO, "Unexpected fork child key")
    }
    return childContextKey
  }

  /** Idempotently exit Phase 1 fork child mode by `childContextKey` and restore the parent context (I7). */
  forkExitChild(
    parentLaneId: number,
    childContextKey: ContextKey,
    mode: ForkExitMode,
  ): Promise<void> {
    return this.turn(async () => {
      const reply = await this.call(AuthorityOpcode.FORK_EXIT_CHILD, {
        flags: 0,
        arg0: BigInt(parentLaneId),
        arg1: encodeContextKey(childContextKey),
        arg2: BigInt(forkExitModeToWire(mode)),
        readReply: ReplyRead.NONE,
      })
      if (reply.kind === ReplyKind.lost) throw new KernelLaneLost(reply.published)
      if (reply.errno !== 0) throw kernelError(reply.errno, "FORK_EXIT_CHILD failed")
    })
  }

  async canSleep(contextKey: ContextKey): Promise<boolean> {
    const reply = await this.turn(() =>
      this.call(AuthorityOpcode.CHECK_SLEEP_ELIGIBLE, {
        flags: 0,
        arg0: encodeContextKey(contextKey),
        arg1: 0n,
        arg2: 0n,
        readReply: ReplyRead.NONE,
      }),
    )
    return reply.kind === ReplyKind.done && reply.errno === 0
  }

  /** Resolves once the record is gone: on the kernel's reply, or after loss only on `stopped`. */
  async exitProcess(contextKey: ContextKey): Promise<void> {
    const reply = await this.turn(() =>
      this.call(AuthorityOpcode.EXIT_PROCESS, {
        flags: 0,
        arg0: encodeContextKey(contextKey),
        arg1: 0n,
        arg2: 0n,
        readReply: ReplyRead.NONE,
      }),
    )
    if (reply.kind !== ReplyKind.lost) {
      if (reply.errno !== 0) throw kernelError(reply.errno, "EXIT_PROCESS failed")
      return
    }
    void this.barrier?.("held")
    return this.stop
  }

  /** Page observed VFS owner loss; wake any parked authority reply without waiting for backstop. */
  notifyOwnerLost(): void {
    this.lost = true
    this.sequence?.disarm()
    this.wake()
  }

  /**
   * The page stopped the kernel Worker: every record is gone, so held exits resolve. Resolves once
   * every call has settled: each sees the loss at its next check and drops its view of the lane.
   */
  stopped(): Promise<void> {
    this.lost = true
    // A call parked on the reply rechecks now, sees the loss and lets its view go.
    this.sequence?.disarm()
    this.wake()
    if (this.port) {
      this.port.onmessage = null
      closePort(this.port)
    }
    this.ctrl = undefined
    this.payloadBytes = undefined
    this.scratch = undefined
    this.sequence = undefined
    this.resolveStop()
    return this.tail
  }

  /** Lane use is serial; a call that sees loss frees its turn before waiting for the stop. */
  private turn<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(work)
    this.tail = run.then(
      () => {},
      () => {},
    )
    return run
  }

  private payloadScratch(): Uint8Array {
    return (this.scratch ??= new Uint8ArrayConstructor(LANE_PAYLOAD_BYTES))
  }

  private isLost(): boolean {
    const ctrl = this.ctrl
    if (!ctrl || atomicsLoad(ctrl, WORD_OWNER_EPOCH) !== this.epoch) this.lost = true
    return this.lost
  }

  private async call(opcode: number, request: CallOptions): Promise<Reply> {
    const ctrl = this.ctrl
    const payloadBytes = this.payloadBytes
    if (!ctrl || !payloadBytes || this.isLost()) return { kind: ReplyKind.lost, published: false }
    const inc = (this.incarnation = nextAuthorityIncarnation(this.incarnation))
    writeFrame(ctrl, payloadBytes, inc, opcode, request)
    if (this.isLost()) return { kind: ReplyKind.lost, published: false }
    const state = atomicsLoad(ctrl, WORD_STATE)
    if (state !== LaneState.IDLE && state !== LaneState.DONE)
      return { kind: ReplyKind.lost, published: false }
    await this.barrier?.("publishing")
    // Never a plain store: a loss after the read above already wrote OWNER_LOST, and the CAS
    // cannot undo it.
    if (atomicsCompareExchange(ctrl, WORD_STATE, state, LaneState.REQUEST_READY) !== state)
      return { kind: ReplyKind.lost, published: false }
    if (this.isLost()) return { kind: ReplyKind.lost, published: true }
    atomicsAdd(ctrl, WORD_DOORBELL_SEQ, 1)
    if (
      atomicsCompareExchange(
        ctrl,
        WORD_DOORBELL_STATE,
        DoorbellState.IDLE,
        DoorbellState.SCHEDULED,
      ) === DoorbellState.IDLE
    ) {
      atomicsNotify(ctrl, WORD_DOORBELL_STATE, 1)
    }
    if (
      this.port &&
      atomicsCompareExchange(ctrl, WORD_KICK_ARMED, KickFlag.ARMED, KickFlag.DISARMED) ===
        KickFlag.ARMED
    ) {
      postPortMessage(this.port, 0)
    }
    return this.reply(ctrl, payloadBytes, inc, request.readReply)
  }

  /** Sequence before state, then the epoch: a reply or a loss after the read changes the sequence. */
  private async reply(
    ctrl: Int32Array,
    payloadBytes: Uint8Array,
    inc: number,
    readReply: ReplyReadMode,
  ): Promise<Reply> {
    while (true) {
      const seq = atomicsLoad(ctrl, WORD_WAIT_SEQ)
      const state = atomicsLoad(ctrl, WORD_STATE)
      if (state === LaneState.DONE && atomicsLoad(ctrl, WORD_REPLY_INCARNATION) === inc) {
        // A reply read under a cleared epoch belongs to a lost kernel.
        const errno = atomicsLoad(ctrl, WORD_ERRNO)
        if (this.isLost() || errno === ERRNO_OWNER_LOST)
          return { kind: ReplyKind.lost, published: true }
        if (errno !== 0)
          return { kind: ReplyKind.done, errno, res: 0n, fds: NO_FDS, bytes: NO_BYTES }
        const res = readU64(ctrl, WORD_RES_LO, WORD_RES_HI)
        if (readReply === ReplyRead.NONE) {
          return { kind: ReplyKind.done, errno, res, fds: NO_FDS, bytes: NO_BYTES }
        }
        const frameLen = atomicsLoad(ctrl, WORD_FRAME_LEN)
        if (readReply === ReplyRead.BYTES) {
          return {
            kind: ReplyKind.done,
            errno,
            res,
            fds: NO_FDS,
            bytes: replyBytes(payloadBytes, frameLen),
            flags: atomicsLoad(ctrl, WORD_REPLY_FLAGS),
          }
        }
        const count = ((frameLen >>> 0) / Int32ArrayConstructor.BYTES_PER_ELEMENT) | 0
        return {
          kind: ReplyKind.done,
          errno,
          res,
          fds:
            count > 0
              ? Array.from(ctrl.subarray(LANE_CONTROL_WORDS, LANE_CONTROL_WORDS + count))
              : NO_FDS,
          bytes: NO_BYTES,
        }
      }
      if (state === LaneState.OWNER_LOST || this.isLost())
        return { kind: ReplyKind.lost, published: true }
      await this.barrier?.("waiting")
      const sequence = this.sequence
      if (!sequence) return { kind: ReplyKind.lost, published: true }
      await this.waitReply(ctrl, sequence, seq)
    }
  }

  private waitReply(
    ctrl: Int32Array,
    sequence: SequenceWait,
    seq: number,
    collector = false,
  ): Promise<void> {
    if (this.watching !== undefined && this.watching !== seq) this.wake()
    const waiter = PromiseConstructor.withResolvers<void>()
    let unsubscribe: (() => void) | undefined
    const finish = () => {
      if (!this.listeners.delete(finish)) return
      if (this.listeners.size === 0) {
        this.unwatch?.()
        this.unwatch = undefined
        this.watching = undefined
        atomicsStore(ctrl, WORD_REPLY_KICK_ARMED, KickFlag.DISARMED)
      }
      unsubscribe?.()
      waiter.resolve()
    }
    this.listeners.add(finish)
    if (collector) this.wakeCollector = finish
    atomicsStore(ctrl, WORD_REPLY_KICK_ARMED, KickFlag.ARMED)
    if (this.isLost() || atomicsLoad(ctrl, WORD_WAIT_SEQ) !== seq) {
      this.wake()
      return waiter.promise
    }
    this.watching = seq
    this.unwatch ??= sequence.watch(seq, this.wake)
    if (!this.unwatch) this.wake()
    else if (!collector) unsubscribe = this.tick?.subscribe(finish)
    return waiter.promise
  }
}

/** Preserve invalid lengths for operation-specific rollback. Only a true zero is an empty frame. */
function replyBytes(payload: Uint8Array, length: number): Uint8Array | undefined {
  if (length < FRAME_LEN_NONE || length > LANE_PAYLOAD_BYTES) return undefined
  return length === FRAME_LEN_NONE ? NO_BYTES : payload.slice(0, length)
}

function stageResult(
  reply: Extract<Reply, { kind: typeof ReplyKind.done }>,
  childContextKey: ContextKey,
): StageContextResult {
  if (reply.flags !== NO_REPLY_FLAGS || !reply.bytes)
    throw kernelError(Errno.EIO, "Invalid stage reply")
  return { childContextKey, ...decodeStageContextReply(reply.bytes) }
}

function storeU64(ctrl: Int32Array, lo: number, hi: number, value: bigint): void {
  atomicsStore(ctrl, lo, Number(value & 0xffff_ffffn) | 0)
  atomicsStore(ctrl, hi, Number((value >> 32n) & 0xffff_ffffn) | 0)
}

function readU64(ctrl: Int32Array, lo: number, hi: number): bigint {
  const loVal = BigInt(atomicsLoad(ctrl, lo) >>> 0)
  const hiVal = BigInt(atomicsLoad(ctrl, hi) >>> 0)
  return (hiVal << 32n) | loVal
}

function writeFrame(
  ctrl: Int32Array,
  payloadBytes: Uint8Array,
  inc: number,
  opcode: number,
  request: CallOptions,
): void {
  let frameLen = 0
  if (request.fds !== undefined && request.fds.length > 0) {
    ctrl.set(request.fds, LANE_CONTROL_WORDS)
    frameLen = request.fds.length * Int32ArrayConstructor.BYTES_PER_ELEMENT
  } else if (request.payload !== undefined && request.payload.byteLength > 0) {
    payloadBytes.set(request.payload, 0)
    frameLen = request.payload.byteLength
  }
  atomicsStore(ctrl, WORD_OPCODE, opcode)
  atomicsStore(ctrl, WORD_FLAGS, request.flags)
  storeU64(ctrl, WORD_ARG0_LO, WORD_ARG0_HI, request.arg0)
  storeU64(ctrl, WORD_ARG1_LO, WORD_ARG1_HI, request.arg1)
  storeU64(ctrl, WORD_ARG2_LO, WORD_ARG2_HI, request.arg2)
  atomicsStore(ctrl, WORD_FRAME_LEN, frameLen)
  atomicsStore(ctrl, WORD_AUX_LEN, AUX_LEN_NONE)
  atomicsStore(ctrl, WORD_CANCEL, LaneCancel.NONE)
  atomicsStore(ctrl, WORD_GUEST_FRAME_SEQ, GUEST_FRAME_SEQ_START)
  atomicsStore(ctrl, WORD_REQUEST_INCARNATION, inc)
}

/** ESRCH maps to SRCH: a source record that is gone means the spawning process is gone. */
function kernelError(errno: number, message: string): ProcessError {
  return new ProcessError(posixToWasiErrno(errno), message)
}

/** The `STAGE_CONTEXT` flags a request sets. */
function stageContextFlags(options: LaneStageContextOptions): number {
  let flags = 0
  if (options.sameTask) flags |= StageContextFlagBit.SAME_TASK
  if (options.dropCloexec !== false) flags |= StageContextFlagBit.DROP_CLOEXEC
  if ((options.sourceFds ?? options.heldFds) !== undefined) {
    flags |= StageContextFlagBit.SELECTED_FDS
  }
  if (options.heldFds !== undefined) flags |= StageContextFlagBit.HELD_FDS
  if (options.hasMachineId) flags |= StageContextFlagBit.HAS_MACHINE_ID
  if (options.guestFds !== undefined) flags |= StageContextFlagBit.HAS_GUEST_FDS
  if (options.includeCwd !== false) flags |= StageContextFlagBit.INCLUDE_CWD
  if ((options.expectedGrants?.length ?? 0) > 0) flags |= StageContextFlagBit.WITH_EXPECTED_GRANTS
  if (options.image !== undefined) flags |= StageContextFlagBit.WITH_IMAGE
  if (options.endpointFds !== undefined) flags |= StageContextFlagBit.WITH_ENDPOINT_FDS
  if (options.forkSnapshot) flags |= StageContextFlagBit.FORK_SNAPSHOT
  return flags
}

/**
 * A request's `STAGE_CONTEXT` payload in the lane's scratch, in the sections its flags announce
 * (`stageContextFlags`); none when it carries no action, preopen or section.
 */
function stageContextFrame(
  scratch: () => Uint8Array,
  options: LaneStageContextOptions,
): Uint8Array | undefined {
  const actions = options.actions ?? []
  const preopens = options.preopens ?? []
  const selectedFds = options.sourceFds ?? options.heldFds
  const expectedGrants = options.expectedGrants ?? []
  if (
    actions.length === 0 &&
    preopens.length === 0 &&
    selectedFds === undefined &&
    options.guestFds === undefined &&
    expectedGrants.length === 0 &&
    options.endpointFds === undefined &&
    options.image === undefined
  ) {
    return undefined
  }
  return stageContextPayload(scratch(), actions, preopens, {
    ...(selectedFds !== undefined ? { sourceFds: selectedFds } : {}),
    ...(options.guestFds !== undefined ? { guestFds: options.guestFds } : {}),
    ...(expectedGrants.length > 0 ? { expectedGrants } : {}),
    ...(options.endpointFds === undefined ? {} : { endpointFds: options.endpointFds }),
    ...(options.image === undefined ? {} : { image: options.image }),
  })
}

/**
 * A `STAGE_CONTEXT` payload in `scratch`, sized to what it holds. A request too large for the lane
 * fails as the kernel's own replies do, so `posix_spawn` reports `E2BIG` as on Linux rather than an
 * I/O error.
 */
function stageContextPayload(
  scratch: Uint8Array,
  actions: readonly StageFileAction[],
  preopens: readonly StagePreopenSpec[],
  extra: Parameters<typeof encodeStageContextPayload>[3],
): Uint8Array {
  try {
    return scratch.subarray(0, encodeStageContextPayload(actions, preopens, scratch, extra))
  } catch (error) {
    if (!isVfsErrnoError(error)) throw error
    throw kernelError(error.errno, error.message)
  }
}

/** A `SPAWN_FDS` payload in `scratch` that opens with `image`, sized to what it holds. */
function spawnFdsPayload(
  image: ImageRecord,
  wireWords: readonly number[],
  scratch: Uint8Array,
): Uint8Array {
  return scratch.subarray(0, encodeSpawnFdsFrame(image, wireWords, scratch))
}

/** `SPAWN_FDS` words: each fd, then its expected incarnation and child target when carried. */
function encodeSpawnFds(
  fds: readonly number[],
  expectedIncarnations: readonly number[] | undefined,
  targets: readonly number[] | undefined,
): { readonly flags: number; readonly wireWords: readonly number[] } {
  const withIncarnations =
    expectedIncarnations !== undefined && expectedIncarnations.some((inc) => inc !== 0)
  if (!withIncarnations && targets === undefined) return { flags: 0, wireWords: fds }
  let flags = 0
  if (withIncarnations) flags |= SpawnFdsFlagBit.WITH_INCARNATIONS
  if (targets !== undefined) flags |= SpawnFdsFlagBit.WITH_TARGETS
  const wireWords = fds.flatMap((fd, index) => {
    const words = [fd]
    if (withIncarnations) words.push((expectedIncarnations[index] ?? 0) | 0)
    if (targets !== undefined) words.push(targets[index]!)
    return words
  })
  return { flags, wireWords }
}
