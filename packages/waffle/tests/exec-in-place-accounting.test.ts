import { afterEach, expect, spyOn, test } from "bun:test"
import { COMPANION_TRANSFER_BYTES } from "../core/control/companion-transfer.js"
import { bootEpochNs } from "../core/control/boot-clock.js"
import { claimBootstrap } from "../core/control/bootstrap-claim.js"
import type { LifetimeArm } from "../core/lifetime.js"
import {
  WorkerLifetimeType,
  type HoldWorkerLifetime,
  type WorkerLifetimeReply,
} from "../core/worker-exit-lock.js"
import {
  createNotificationBridge,
  createNotificationBridgeWithLocks,
  NOTIFICATION_STATE_BYTES,
  type NotificationRelayControl,
} from "../browser/notification-relay.js"
import {
  createNotificationStateHold,
  InPlaceHandoffState,
} from "../browser/process-broker/exec/in-place.js"
import { registerSession } from "../browser/display/eligibility.js"
import type { RuntimeDisplay } from "../browser/display/owner.js"
import { MAIN_PRELOAD } from "../browser/worker/preload.js"
import { CommandScopes } from "../browser/process-broker/command-scopes.js"
import { installCommandGraphics } from "../browser/process-broker/graphics-launch.js"
import type { ImageHost, ImageLaunch } from "../browser/process-broker/image-records.js"
import { PipeReturns } from "../browser/process-broker/pipes/returns.js"
import { ProcessImages } from "../browser/process-broker/process-images.js"
import type { RootDirectories } from "../browser/process-broker/root-directories.js"
import type { SenderAdmission } from "../browser/process-broker/sender-admission.js"
import { TerminalOutputs } from "../browser/process-broker/terminal-outputs.js"
import { SharedMemoryHost } from "../browser/process-broker/threads/shared-memory.js"
import type { StopDrain } from "../browser/process-broker/worker-image.js"
import {
  BOUNDED_MAPPED_BYTES,
  requestMappedBytes,
} from "../browser/process-broker/workers/stop-drain.js"
import { ReadyWorkerPool } from "../browser/process-broker/worker-pool.js"
import { TERMINAL_ORDER_BYTES, TERMINAL_OUTPUT_BUFFER_BYTES } from "../browser/terminal-output.js"
import type { RuntimeWorkerRequest } from "../browser/worker/contracts.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { RuntimeService, serviceWorkerSource } from "../browser/worker/source.js"
import { CompanionModuleCache, continuationImageOf } from "../interrupt/companion-store.js"
import { compileInterruptibleOwned } from "../interrupt/loader-internal.js"
import {
  CONTROL_GRANT_BYTES,
  CONTROL_GRANT_STATE_BYTES,
  createSharedControlAllocator,
  installSharedControlAllocator,
  ProgramBufferKind,
  type SharedControlGrant,
} from "../memory/control.js"
import { HolderScope } from "../memory/charges.js"
import { ALL_PIPE_BUFFER_KINDS } from "../memory/program-buffers.js"
import { ChargeState } from "../memory/shared-guest.js"
import {
  declareModuleMemory,
  declareSharedMemoryModule,
  inspectSharedMemorySource,
} from "../memory/declarations.js"
import {
  bytes,
  declareSharedMemoryPlatform,
  GroupPlan,
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
  type CountedKinds,
} from "../memory/reservations.js"
import { PipeDirection } from "../core/slot-kind.js"
import { EXEC_COMPLETION_BYTES } from "../proc/exec.js"
import type { Runtime, RuntimeProcessContext } from "../runtime.js"
import { ENDPOINT_CELL_BYTES } from "../proc/pipe/control.js"
import { ProcessIdentityAllocator } from "../proc/identity.js"
import { claimOutcome, readOutcome, type OutcomeWord } from "../proc/outcome.js"
import {
  OWNER_BODY_INITIAL_BYTES,
  OWNER_BODY_MAX_BYTES,
  OWNER_LANE_BYTES,
} from "../proc/owner/lane.js"
import { PipePublicationRegistry } from "../proc/pipes.js"
import { ExecutableRegistry, ExecutionKind, type ResolvedModule } from "../proc/registry.js"
import { ImagePhase, ProcessTable } from "../proc/table.js"
import {
  ProcessErrno,
  ProcessExitKind,
  Signal,
  type ProcessContext,
  type ProcessExit,
} from "../proc/types.js"
import type { WorkerProcessBroker } from "../proc/worker-broker.js"
import {
  createWorkerProcessTransport,
  workerProcessState,
  type WorkerProcessTransport,
} from "../proc/worker-client.js"
import { ResourceKind } from "../proc/owner/resource-kind.js"
import { WorkerPipeBroker } from "../proc/worker-pipes.js"
import { preview1Launch, programLauncher } from "../programs/preview1.js"
import { lazyExecTarget } from "./fixtures/exec-lazy-target.js"
import { FakeLocks } from "../../../tools/waffle-sim/origin/locks.ts"
import {
  ControlledSpareWorker,
  flushMicrotasks,
  onLaterMacrotask,
  quotaExceededError,
} from "./fixtures/main-spare-harness.js"
import { eventually } from "./fixtures/relay-lanes.js"
import { manualClock } from "./fixtures/manual-clock.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"
import { guestModule, spawnImport } from "./threads-guest-module.js"
import type { ThreadWorkerPool } from "../browser/process-broker/threads/worker-pool.js"
import { createTestVfsIdentity } from "./vfs-test-fs.js"

useGlobalWorkerRestore(afterEach)

const MODULE_BYTES = await compileWat(
  "accounting-noop.wat",
  `(module
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1 2)
    (func (export "_start") (call $exit (i32.const 0))))`,
)
const MODULE = new WebAssembly.Module(MODULE_BYTES)
declareModuleMemory(MODULE, MODULE_BYTES)
const GRAPHICS_MODULE_BYTES = await compileWat(
  "accounting-graphics.wat",
  `(module
    (import "runtime_gpu" "close" (func (param i32) (result i32)))
    (memory (export "memory") 1 2)
    (func (export "_start")))`,
)
const GRAPHICS_MODULE = new WebAssembly.Module(GRAPHICS_MODULE_BYTES)
declareModuleMemory(GRAPHICS_MODULE, GRAPHICS_MODULE_BYTES)
const MOCK_LANE_BYTES = 64
const BUDGET_BYTES = 512 * 1024 * 1024

function builtinPreview1() {
  return serviceWorkerSource(RuntimeService.Preview1, undefined)
}

/** Active reserved bytes excluding proven-unmapped terminal rings held in the idle slab pool. */
function activeReservedBytes(ledger: SharedMemoryLedger): number {
  const snapshot = ledger.snapshot()
  let idleRings = 0
  for (const holder of snapshot.holders) {
    if (
      holder.label === "control" &&
      holder.state === ChargeState.Idle &&
      holder.declaredBytes === TERMINAL_OUTPUT_BUFFER_BYTES
    ) {
      idleRings += holder.declaredBytes
    }
  }
  return snapshot.reservedBytes - idleRings
}

/** Assert zero active/leaked bytes remain, and that flushing idle terminal rings drops total to 0. */
function expectSettledReserved(h: {
  readonly ledger: SharedMemoryLedger
  readonly terminalOutputs: TerminalOutputs
}): void {
  expect(activeReservedBytes(h.ledger)).toBe(0)
  h.terminalOutputs.dispose()
  expect(h.ledger.snapshot().reservedBytes).toBe(0)
}

/** Deterministic FinalizationRegistry substitute for firing early or withholding receipts. */
class FakeFinalizer {
  private readonly ids = new Set<number>()
  private receive: ((id: number) => void) | undefined

  factory = (receive: (id: number) => void) => {
    this.receive = receive
    return {
      register: (_target: object, id: number) => {
        this.ids.add(id)
      },
    }
  }

  fireAll(): number {
    const ids = Array.from(this.ids)
    this.ids.clear()
    for (const id of ids) this.receive?.(id)
    return ids.length
  }

  get pending(): number {
    return this.ids.size
  }
}

/** Controllable SharedRelay Worker for deterministic drop / terminate / physical exit tests. */
class ControlledNotificationWorker {
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: ((event: ErrorEvent) => void) | null = null
  terminateCalls = 0
  terminated = false
  exited = false
  failTerminate = false
  private readonly closeListeners = new Set<EventListener>()
  private readonly exitGate = Promise.withResolvers<void>()
  private readonly autoExitOnTerminate: boolean
  private readonly locks?: FakeLocks
  private readonly clientId: string
  private readonly reportClient: boolean
  private readonly reportGate?: Promise<void>

  constructor(
    options: {
      readonly autoExitOnTerminate?: boolean
      readonly locks?: FakeLocks
      readonly clientId?: string
      readonly reportClient?: boolean
      readonly reportGate?: Promise<void>
    } = {},
  ) {
    this.autoExitOnTerminate = options.autoExitOnTerminate ?? true
    this.locks = options.locks
    this.clientId = options.clientId ?? "notify-worker"
    this.reportClient = options.reportClient ?? true
    this.reportGate = options.reportGate
  }

  addEventListener(type: string, listener: EventListener): void {
    if (type === "close") this.closeListeners.add(listener)
  }

  removeEventListener(type: string, listener: EventListener): void {
    if (type === "close") this.closeListeners.delete(listener)
  }

  postMessage(message: NotificationRelayControl | HoldWorkerLifetime): void {
    if ("type" in message && message.type === WorkerLifetimeType.HOLD) {
      this.holdArm(message.arm)
      return
    }
    if ("drop" in message) {
      const id = message.drop
      queueMicrotask(() => {
        if (this.terminated || this.exited) return
        this.onmessage?.(new MessageEvent("message", { data: { id, type: "dropped" } }))
      })
    }
  }

  terminate(): void {
    this.terminateCalls++
    if (this.failTerminate) throw new Error("notification relay terminate refused")
    this.terminated = true
    if (this.autoExitOnTerminate) this.completePhysicalExit()
  }

  completePhysicalExit(): void {
    if (this.exited) return
    this.exited = true
    this.exitGate.resolve()
    this.locks?.exit(this.clientId)
    for (const listener of Array.from(this.closeListeners)) {
      listener({ isTrusted: true } as Event)
    }
  }

  asWorker(): Worker {
    return this as unknown as Worker
  }

  private holdArm(arm: LifetimeArm): void {
    const locks = this.locks
    if (!locks) return
    scheduleRelayLockHold({
      locks,
      clientId: this.clientId,
      arm,
      exitGate: this.exitGate.promise,
      isExited: () => this.exited,
      onGranted: () => this.emitLifetimeReport(arm.exit),
    })
  }

  private emitLifetimeReport(exitName: string): void {
    const send = () => {
      if (this.exited || this.terminated) return
      const reply: WorkerLifetimeReply = {
        type: WorkerLifetimeType.REPORT,
        name: exitName,
        ...(this.reportClient ? { client: this.clientId } : {}),
      }
      this.onmessage?.(new MessageEvent("message", { data: reply }))
    }
    if (this.reportGate) {
      void this.reportGate.then(send)
      return
    }
    queueMicrotask(send)
  }
}

function holdRelayAnchors(
  locks: FakeLocks,
  clientId: string,
  anchors: readonly string[],
  exitGate: Promise<void>,
): void {
  for (const anchor of anchors) {
    void locks.as(clientId, () => locks.request(anchor, () => exitGate))
  }
}

function scheduleRelayLockHold(input: {
  readonly locks: FakeLocks
  readonly clientId: string
  readonly arm: LifetimeArm
  readonly exitGate: Promise<void>
  readonly isExited: () => boolean
  readonly onGranted: () => void
}): void {
  const { locks, clientId, arm, exitGate, isExited, onGranted } = input
  queueMicrotask(() => {
    if (isExited()) return
    void locks.as(clientId, () =>
      locks.request(arm.exit, { ifAvailable: true }, (granted) => {
        if (!granted) return
        holdRelayAnchors(locks, clientId, arm.anchors, exitGate)
        onGranted()
        return exitGate
      }),
    )
  })
}

function completeTerminatedWorkers(workers: readonly ControlledSpareWorker[]): void {
  for (const worker of workers) {
    if (worker.terminated && !worker.exited) worker.completePhysicalExit()
  }
}

function deliverUnwindFault(
  worker: ControlledSpareWorker,
  generation: number,
  faultType: typeof WorkerMessageType.CLEANUP_ERROR | typeof WorkerMessageType.IDLE_FAILED,
): void {
  if (faultType === WorkerMessageType.CLEANUP_ERROR) {
    worker.deliverMessage({
      type: WorkerMessageType.CLEANUP_ERROR,
      replaced: true,
      code: 126,
      message: "cleanup failed",
      cleanupErrors: ["fs busy"],
      sleep: "atomics",
    })
    return
  }
  worker.deliverMessage({
    type: WorkerMessageType.IDLE_FAILED,
    launch: generation,
    message: "idle rejection",
  })
}

interface DrainEvent {
  readonly key: number
  readonly step: "drain" | "terminated"
}

interface InPlaceBrokerHarnessOptions {
  readonly successor?: WebAssembly.Module
  readonly unbounded?: boolean
  readonly counts?: CountedKinds
  readonly budgetBytes?: number
  readonly stopUnwindMs?: number
  readonly processesPrivate?: () => boolean
  readonly cleanup?: () => void | Promise<void>
  readonly failNotificationFactory?: () => boolean
  readonly failWorkerTerminate?: () => Error | undefined
  readonly failSecondPost?: () => boolean
  /** Native slots the page has. A stopped Worker keeps its slot until its exit. */
  readonly slots?: () => number
  readonly successorModule?: WebAssembly.Module
  readonly allocateGuestMemory?: () => WebAssembly.Memory
}

function createInPlaceBrokerHarness(opts: InPlaceBrokerHarnessOptions = {}) {
  const counts: CountedKinds = opts.counts ?? {
    fixedBuffer: true,
    sharedMemory: true,
    privateMemory: true,
  }
  const finalizer = new FakeFinalizer()
  const platform = opts.unbounded
    ? declareSharedMemoryPlatform({ kind: "unbounded" })
    : declareSharedMemoryPlatform({
        kind: "bounded",
        budgetBytes: bytes(opts.budgetBytes ?? BUDGET_BYTES),
        counts,
      })
  const ledger = new SharedMemoryLedger(
    platform,
    undefined,
    finalizer.factory,
    opts.allocateGuestMemory,
  )
  const reservations = ledger.openRuntime(platform)
  const allocControl = (length: number) =>
    reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) })
  const restoreControl = installSharedControlAllocator(allocControl)
  const withoutLedgerControl = <T>(fn: () => T): T => {
    const restore = installSharedControlAllocator((length) => new SharedArrayBuffer(length))
    try {
      return fn()
    } finally {
      restore()
    }
  }

  const locks = new FakeLocks()
  const { clock } = manualClock()
  const notifyWorkers: ControlledNotificationWorker[] = []
  const createdWorkers: ControlledSpareWorker[] = []
  let nextClient = 1
  const slotsInUse = () =>
    createdWorkers.filter((worker) => !worker.exited).length +
    notifyWorkers.filter((worker) => !worker.exited).length
  const restoreGlobalWorker = swapGlobalWorker(
    class {
      constructor(_url: string | URL, workerOptions?: WorkerOptions) {
        if (opts.slots && slotsInUse() >= opts.slots()) {
          throw quotaExceededError(`no slot for ${workerOptions?.name}`)
        }
        if (workerOptions?.name === "waffle-notify") {
          if (opts.failNotificationFactory?.()) {
            throw new Error("injected notification attach refusal")
          }
          const relay = new ControlledNotificationWorker()
          notifyWorkers.push(relay)
          return relay.asWorker()
        }
        let postIndex = 0
        const controlled = new ControlledSpareWorker({
          locks,
          clientId: `in-place-acct-${nextClient++}`,
          autoExitOnTerminate: false,
          onTerminate: () => {
            const refusal = opts.failWorkerTerminate?.()
            if (refusal) throw refusal
          },
          onPost: (message) => {
            postIndex++
            if (postIndex >= 2 && opts.failSecondPost?.()) {
              throw new Error("injected gen-2 postMessage failure")
            }
            if (typeof message === "object" && message !== null && "runtimeProcess" in message) {
              claimBootstrap(
                (message as { runtimeProcess?: WorkerProcessTransport }).runtimeProcess,
              )
            }
          },
        })
        createdWorkers.push(controlled)
        return controlled.asWorker()
      }
    },
  )

  const identities = withoutLedgerControl(() => new ProcessIdentityAllocator())
  const table = new ProcessTable(identities)
  const pipeReturns = new PipeReturns(reservations.programBuffers)
  const pipes = withoutLedgerControl(() => new WorkerPipeBroker({ returns: pipeReturns }))
  const sharedGuests = new SharedMemoryHost(reservations, () => {}, {
    set: setTimeout,
    clear: clearTimeout,
  })
  const processesPrivate = opts.processesPrivate ?? (() => true)
  const workers = new ReadyWorkerPool({
    canSpeculateMain: processesPrivate,
    mainSpareClock: clock,
    mainSpareLocks: () => locks as unknown as LockManager,
  })
  const terminalOutputs = new TerminalOutputs(
    { table, reservations, processesPrivate },
    () => false,
    () => {},
  )
  const commands = new CommandScopes()
  const transports = new Map<number, WorkerProcessTransport>()
  const successors = new Map<number, WorkerProcessTransport>()
  const transportBroker = {
    get: (pid: number) => transports.get(pid),
    execSuccessor: (pid: number) => successors.get(pid),
  } as unknown as WorkerProcessBroker
  const rootDirectories = {
    hasRoot: () => true,
    transportFor: () => undefined,
    bindPipeRegistry: () => {},
  } as unknown as RootDirectories
  const admission = {
    traceProcess: () => {},
  } as unknown as SenderAdmission

  const ownerStopSettled: number[] = []
  const ownerExecutionStopped: number[] = []
  const ownerStopped: { key: number; proven: boolean }[] = []
  const drainEvents: DrainEvent[] = []
  const ownerCharges = new Map<number, { lane: SharedArrayBuffer; body: SharedArrayBuffer }>()
  const ownerSettledHooks = new Map<number, (proven: boolean) => void>()
  let nextOwnerKey = 1
  const openPorts: MessagePort[] = []
  const signalStops: number[] = []
  const reports: unknown[] = []
  let suspended = false

  const vfsHooks = {
    endLaneGate: undefined as Promise<void> | undefined,
    endLaneError: undefined as unknown,
    retireGate: undefined as Promise<void> | undefined,
    retireError: undefined as unknown,
    retireOwnerGate: undefined as Promise<void> | undefined,
    endLaneUnmappedCount: 0,
    lanesReleased: [] as { contextKey: number; proven: boolean }[],
  }
  const vfsLaneCharges = new Map<number, SharedArrayBuffer>()
  const vfsParkHolds = new Map<number, { release(): void }>()
  let nextContextKey = 1
  const freshVfsIdentity = () => ({
    ...withoutLedgerControl(() => createTestVfsIdentity()),
    contextKey: nextContextKey++,
  })

  const filesystem = {
    connect(identity: ReturnType<typeof createTestVfsIdentity>, parkHold?: { release(): void }) {
      const ch = new MessageChannel()
      openPorts.push(ch.port1, ch.port2)
      const laneBuf = reservations.buffer("control", {
        kind: "fixed-buffer",
        length: bytes(MOCK_LANE_BYTES),
      })
      reservations.charge("control", laneBuf)?.defer()
      vfsLaneCharges.set(identity.contextKey, laneBuf)
      if (parkHold) vfsParkHolds.set(identity.contextKey, parkHold)
      return { ...identity, port: ch.port1 }
    },
    revoke() {},
    revokeLane: async () => {},
    endLane: async (identity: ReturnType<typeof createTestVfsIdentity>) => {
      if (vfsHooks.endLaneGate) await vfsHooks.endLaneGate
      if (vfsHooks.endLaneError !== undefined) throw vfsHooks.endLaneError
      const hold = vfsParkHolds.get(identity.contextKey)
      vfsParkHolds.delete(identity.contextKey)
      hold?.release()
      return () => {
        vfsHooks.endLaneUnmappedCount++
      }
    },
    retirePredecessor: async () => {
      if (vfsHooks.retireGate) await vfsHooks.retireGate
      if (vfsHooks.retireError !== undefined) throw vfsHooks.retireError
    },
    releaseLanes(identity: { contextKey: number }, proven: boolean) {
      vfsHooks.lanesReleased.push({ contextKey: identity.contextKey, proven })
      const hold = vfsParkHolds.get(identity.contextKey)
      vfsParkHolds.delete(identity.contextKey)
      if (proven) hold?.release()
      const buf = vfsLaneCharges.get(identity.contextKey)
      vfsLaneCharges.delete(identity.contextKey)
      if (!buf) return
      const charge = reservations.charge("control", buf)
      if (!charge) return
      if (proven) {
        charge.undefer()
        charge.release()
      } else {
        charge.unproven()
      }
    },
    quiesce: async () => {},
    reap: async () => {},
  }

  const host: ImageHost = {
    continuationHooks: () =>
      opts.stopUnwindMs !== undefined ? { stopUnwindMs: opts.stopUnwindMs } : undefined,
    suspended: () => suspended,
    processOwnerImage: (_transport, _filesystem, extra) => {
      const key = nextOwnerKey++
      const lane = reservations.buffer("control", {
        kind: "fixed-buffer",
        length: bytes(OWNER_LANE_BYTES),
      })
      const body = reservations.buffer("control", {
        kind: "growable-buffer",
        initial: OWNER_BODY_INITIAL_BYTES,
        maximum: bytes(OWNER_BODY_MAX_BYTES),
      })
      reservations.charge("control", lane)?.defer()
      reservations.charge("control", body)?.defer()
      ownerCharges.set(key, { lane, body })
      if (extra?.onSettled) ownerSettledHooks.set(key, extra.onSettled)
      extra?.onAccepted?.()
      const ch = new MessageChannel()
      openPorts.push(ch.port1, ch.port2)
      return {
        key,
        channel: {
          doorbell: new SharedArrayBuffer(4),
          lane,
          body,
          attachments: ch.port1,
          fault: new SharedArrayBuffer(4),
        },
      }
    },
    threadReady: () => {},
    threadFailed: () => {},
    retireProcessOwnerImage: (key) => {
      const finish = () => {
        const settled = ownerSettledHooks.get(key)
        ownerSettledHooks.delete(key)
        settled?.(true)
      }
      if (vfsHooks.retireOwnerGate) return vfsHooks.retireOwnerGate.then(finish)
      finish()
      return Promise.resolve()
    },
    processOwnerImageStopSettled: (key) => {
      ownerStopSettled.push(key)
    },
    processOwnerImageStopped: (key, proven) => {
      ownerStopped.push({ key, proven })
      const buffers = ownerCharges.get(key)
      ownerCharges.delete(key)
      if (!buffers) return
      for (const buf of [buffers.lane, buffers.body]) {
        const charge = reservations.charge("control", buf)
        if (!charge) continue
        if (proven) {
          charge.undefer()
          charge.release()
        } else {
          charge.unproven()
        }
      }
    },
    notifyExecutionStopped: (key) => {
      ownerExecutionStopped.push(key)
    },
    processOwnerImageDrain: (key): StopDrain => ({
      pending: () => true,
      drain: async () => {
        drainEvents.push({ key, step: "drain" })
      },
      terminated: () => {
        drainEvents.push({ key, step: "terminated" })
      },
    }),
    launchState: (): ImageLaunch => ({}),
    nativeReturn: () => undefined,
    takeController: () => ({ controllerQuiet: true }),
    forgetController: () => {},
    neverConstructed: () => {},
    admitGroupMember: () => {
      throw new Error("unused in unit harness")
    },
    sealExec: async () => {},
    checkGroupIntents: () => {},
    collect: () => {},
    closeObservation: () => {},
    failObservation: () => {},
    finalizeProcess: async () => {},
    retireController: () => {},
    quiesceProcess: () => {},
    signalStop: (pid) => {
      signalStops.push(pid)
    },
    watch: () => {},
    report: (error) => {
      reports.push(error)
    },
    runtimeMessage: async () => {},
    rejectRuntimeMessage: () => {},
    revokeExecAccess: () => {},
  }

  const companions = new CompanionModuleCache({ reservations })
  const images = new ProcessImages(
    {
      table,
      filesystem: filesystem as never,
      registry: new ExecutableRegistry(),
      reservations,
      preview1Worker: builtinPreview1,
      processesPrivate,
      canSpeculateMain: processesPrivate,
    },
    {
      transport: transportBroker,
      workers,
      pipes,
      pipeReturns,
      rootDirectories,
      sharedGuests,
      companions,
      terminalOutputs,
      admission,
      commands,
      signals: { registerPark: () => () => {} },
      hostIdentity: null,
      bootEpochNs: bootEpochNs(),
    },
    host,
  )

  const resolvedTarget: ResolvedModule = {
    kind: "module",
    module: opts.successor ?? opts.successorModule ?? MODULE,
    adapter: "waffle-preview1",
    execution: {
      kind: ExecutionKind.GUEST,
      preview1: true,
      launch: () => ({ terminate() {} }),
    },
    interruptible: opts.successor !== undefined,
  }

  const contextRevocations = new WeakMap<ProcessContext, Set<() => void>>()

  /** What a kill does to the process: it takes the outcome, then revokes the image. */
  function kill(context: ProcessContext) {
    claimOutcome(context.outcome, { kind: ProcessExitKind.SIGNALED, code: Signal.SIGKILL })
    for (const revoke of Array.from(contextRevocations.get(context)!)) revoke()
  }

  function makeContext(
    pid: number,
    generation: number,
    outcome: OutcomeWord,
    target = { module: MODULE, interruptible: false },
  ) {
    const revocations = new Set<() => void>()
    const context: ProcessContext = {
      pid,
      generation,
      parentPid: 1,
      rootPid: 1,
      job: 1,
      module: target.module,
      request: { executable: "/bin/prog", argv: ["/bin/prog"], env: {}, cwd: "/", fds: [] },
      interruptible: target.interruptible,
      outcome: outcome as never,
      exit: () => {},
      defaultSignal: () => {},
      startFailed: () => {},
      fail: () => {},
      registerRevocation: (fn: () => void) => {
        revocations.add(fn)
        return () => revocations.delete(fn)
      },
    } as unknown as ProcessContext
    contextRevocations.set(context, revocations)
    return { context }
  }

  /** The launcher every built-in program has, with its retries. */
  const retryingLaunch = (context: ProcessContext) =>
    programLauncher({} as Runtime)(
      context as RuntimeProcessContext,
      {
        launchWorker: (...launch: Parameters<ProcessImages["launchWorker"]>) =>
          images.launchWorker(...launch),
      } as never,
    )

  interface FirstLaunchOptions {
    readonly resources?: unknown[]
    readonly beforeLaunch?: (pid: number, transport: WorkerProcessTransport) => void
    readonly module?: WebAssembly.Module
  }

  function admitGen1(launchOpts: FirstLaunchOptions = {}) {
    const pid = identities.pid()
    const job = identities.job()
    withoutLedgerControl(() => table.createJob(0, false, job, undefined, undefined, pid))
    const transport = withoutLedgerControl(() =>
      createWorkerProcessTransport({
        pid,
        job,
        identity: identities.buffer,
      }),
    )
    if (launchOpts.resources) transport.resources.push(...launchOpts.resources)
    const outcome = workerProcessState(transport).signals.outcome
    const rootRecord = {
      pid,
      parentPid: 0,
      rootPid: pid,
      job,
      processKind: "process" as const,
      processIdentity: { pid, parentPid: 0, pgid: pid, sid: pid, uid: 0, euid: 0, gid: 0, egid: 0 },
      outcome,
      image: {
        generation: transport.generation,
        phase: ImagePhase.CURRENT,
        request: { executable: "/bin/prog", argv: ["/bin/prog"], env: {}, cwd: "/", fds: [] },
        revocations: new Set(),
      },
      revoked: false,
      jobSafe: false,
      result: null,
    }
    table.insert(rootRecord as never)
    const fs1 = freshVfsIdentity()
    transport.data = {
      filesystem: fs1,
      pipeRegistry: withoutLedgerControl(() => new PipePublicationRegistry().handle()),
    }
    transports.set(pid, transport)
    launchOpts.beforeLaunch?.(pid, transport)
    const { context } = makeContext(pid, transport.generation, outcome, {
      module: launchOpts.module ?? MODULE,
      interruptible: false,
    })
    return { pid, rootRecord, transport, fs1, context }
  }

  async function launchGen1(launchOpts: FirstLaunchOptions = {}) {
    const { pid, rootRecord, transport, fs1, context } = admitGen1(launchOpts)
    const handle = images.launchWorker(context, {
      [preview1Launch]: true,
      worker: builtinPreview1(),
      ...(opts.cleanup ? { cleanup: opts.cleanup } : {}),
      request: {
        module: context.module,
        args: ["/bin/prog"],
        env: {},
        interruptible: context.interruptible,
      },
    } as never)
    images.acceptAdapter(pid, transport.generation, handle)
    // Wait for FakeLocks to identify the Worker lifetime arm so exitProvable === true.
    await flushMicrotasks()
    await flushMicrotasks()
    return { pid, rootRecord, transport1: transport, fs1, worker1: createdWorkers[0]! }
  }

  function reserveGen2(pid: number, transport1: WorkerProcessTransport, expectInPlace = true) {
    const transport2: WorkerProcessTransport = {
      ...transport1,
      generation: transport1.generation + 1,
      data: {
        filesystem: freshVfsIdentity(),
        pipeRegistry: withoutLedgerControl(() => new PipePublicationRegistry().handle()),
      },
    }
    successors.set(pid, transport2)
    const reservation = images.execs.reserve(pid, "/bin/prog", resolvedTarget, undefined)
    expect(reservation).toBeDefined()
    if (expectInPlace) expect(reservation!.preloaded).toBeUndefined()
    return { transport2, reservation: reservation! }
  }

  function installGen2(pid: number, transport2: WorkerProcessTransport) {
    transports.set(pid, transport2)
    const record = table.get(pid)
    if (record) {
      ;(record.image as { generation: number; phase: ImagePhase }).generation =
        transport2.generation
      ;(record.image as { generation: number; phase: ImagePhase }).phase = ImagePhase.CURRENT
    }
    return makeContext(
      pid,
      transport2.generation,
      workerProcessState(transport2).signals.outcome,
      resolvedTarget,
    ).context
  }

  function launchGen2(pid: number, transport2: WorkerProcessTransport) {
    const context = installGen2(pid, transport2)
    return images.launchWorker(context, {
      [preview1Launch]: true,
      worker: builtinPreview1(),
      request: {
        module: context.module,
        args: ["/bin/prog"],
        env: {},
        interruptible: context.interruptible,
      },
    } as never)
  }

  async function dispose() {
    suspended = true
    for (const worker of createdWorkers) worker.completePhysicalExit()
    await Promise.allSettled(images.stopAll())
    workers.dispose()
    companions.dispose()
    terminalOutputs.clear()
    reservations.dispose()
    for (const port of openPorts) port.close()
    restoreGlobalWorker()
    restoreControl()
  }

  return {
    ledger,
    reservations,
    finalizer,
    table,
    workers,
    companions,
    images,
    pipeReturns,
    identities,
    withoutLedgerControl,
    freshVfsIdentity,
    makeContext,
    terminalOutputs,
    transports,
    createdWorkers,
    notifyWorkers,
    ownerStopSettled,
    ownerExecutionStopped,
    ownerStopped,
    drainEvents,
    signalStops,
    reports,
    vfsHooks,
    commands,
    admitGen1,
    launchGen1,
    reserveGen2,
    installGen2,
    launchGen2,
    retryingLaunch,
    kill,
    dispose,
  }
}

for (const privateMemory of [true, false]) {
  test(
    `early FinalizationRegistry receipts and withheld receipts hold every prior-generation charge until physical exit (counts.privateMemory=${privateMemory})`,
    async () => {
      // Subcase A: Early FinalizationRegistry receipts fired while Worker #1 stays alive running gen-2.
      {
        const h = createInPlaceBrokerHarness({
          counts: { fixedBuffer: true, sharedMemory: true, privateMemory },
        })
        try {
          const { pid, transport1, worker1 } = await h.launchGen1()
          const { transport2, reservation } = h.reserveGen2(pid, transport1)
          const controller = new AbortController()
          const stopping = h.images.stopReplacing(pid, transport1.generation, controller.signal)
          await flushMicrotasks()
          worker1.deliverMessage({
            type: WorkerMessageType.EXEC_UNWOUND,
            generation: transport1.generation,
          })
          await stopping

          // Owner FIFO cleared before EXEC_COMMIT while processOwnerImageStopped waits for physical exit.
          expect(h.ownerStopSettled).toEqual([1])
          expect(h.ownerExecutionStopped).toEqual([1])
          expect(h.ownerStopped).toEqual([])
          expect(h.vfsHooks.endLaneUnmappedCount).toBe(0)

          // Launch gen-2 on the exact same Worker #1 (zero second non-spare Worker constructed).
          h.launchGen2(pid, transport2)
          await reservation.release()
          const nonSpareWorkers = h.createdWorkers.filter(
            (w) =>
              !w.posted.some(
                (msg) =>
                  typeof msg === "object" &&
                  msg !== null &&
                  "type" in msg &&
                  (msg as { type?: unknown }).type === MAIN_PRELOAD,
              ),
          )
          expect(nonSpareWorkers).toHaveLength(1)
          expect(worker1.posted.length).toBe(2)

          // Fire ALL early FinalizationRegistry receipts while Worker #1 is STILL ALIVE.
          const reservedBeforeEarlyReceipts = h.ledger.snapshot().reservedBytes
          expect(reservedBeforeEarlyReceipts).toBeGreaterThan(0)
          expect(h.finalizer.fireAll()).toBeGreaterThan(0)
          // Zero premature refund of claim, memory, notifications.state, terminalOutput/order, park, or owner!
          expect(h.ledger.snapshot().reservedBytes).toBe(reservedBeforeEarlyReceipts)

          // Physically stop gen-2 and prove Worker #1 exit; all gen-1 + gen-2 charges settle cleanly.
          h.transports.delete(pid)
          const finalStop = h.images.stopFor(pid)
          onLaterMacrotask(() => worker1.completePhysicalExit())
          await finalStop
          while (!worker1.exited) await Bun.sleep(2)
          h.terminalOutputs.retire(pid)
          await flushMicrotasks()
          expect(h.ownerStopped).toEqual([
            { key: 1, proven: true },
            { key: 2, proven: true },
          ])
          expect(h.vfsHooks.endLaneUnmappedCount).toBe(1)
          expect(h.ledger.snapshot().reservedBytes).toBe(0)
          expect(h.ledger.snapshot().debtBytes).toBe(0)
        } finally {
          await h.dispose()
        }
      }

      // Subcase B: Withheld FinalizationRegistry receipts (zero GC receipts ever fire).
      {
        const h = createInPlaceBrokerHarness({
          counts: { fixedBuffer: true, sharedMemory: true, privateMemory },
        })
        try {
          const { pid, transport1, worker1 } = await h.launchGen1()
          const { transport2, reservation } = h.reserveGen2(pid, transport1)
          const stopping = h.images.stopReplacing(
            pid,
            transport1.generation,
            new AbortController().signal,
          )
          await flushMicrotasks()
          worker1.deliverMessage({
            type: WorkerMessageType.EXEC_UNWOUND,
            generation: transport1.generation,
          })
          await stopping
          h.launchGen2(pid, transport2)
          await reservation.release()

          h.transports.delete(pid)
          const finalStop = h.images.stopFor(pid)
          onLaterMacrotask(() => worker1.completePhysicalExit())
          await finalStop
          while (!worker1.exited) await Bun.sleep(2)
          h.terminalOutputs.retire(pid)
          await flushMicrotasks()
          expect(h.finalizer.pending).toBeGreaterThan(0)
          expectSettledReserved(h)
          expect(h.ledger.snapshot().debtBytes).toBe(0)
        } finally {
          await h.dispose()
        }
      }

      // Subcase C: Failed physical stop after in-place reuse marks all retained charges as unproven debt.
      {
        let failTerminate = false
        const h = createInPlaceBrokerHarness({
          counts: { fixedBuffer: true, sharedMemory: true, privateMemory },
          failWorkerTerminate: () => (failTerminate ? new Error("terminate boom") : undefined),
        })
        try {
          const { pid, transport1, worker1 } = await h.launchGen1()
          const { transport2, reservation } = h.reserveGen2(pid, transport1)
          const stopping = h.images.stopReplacing(
            pid,
            transport1.generation,
            new AbortController().signal,
          )
          await flushMicrotasks()
          worker1.deliverMessage({
            type: WorkerMessageType.EXEC_UNWOUND,
            generation: transport1.generation,
          })
          await stopping
          h.launchGen2(pid, transport2)
          await reservation.release()

          failTerminate = true
          await expect(h.images.stopFor(pid)).rejects.toThrow()
          h.terminalOutputs.retire(pid)
          await flushMicrotasks()
          expect(h.ownerStopped).toContainEqual({ key: 1, proven: false })
          expect(h.ownerStopped).toContainEqual({ key: 2, proven: false })
          expect(h.ledger.snapshot().debtBytes).toBeGreaterThan(0)
          // Firing early receipts cannot erase unproven debt.
          h.finalizer.fireAll()
          expect(h.ledger.snapshot().debtBytes).toBeGreaterThan(0)
        } finally {
          failTerminate = false
          await h.dispose()
        }
      }
    },
    SUBPROCESS_TEST_MS,
  )
}

test(
  "NotificationStateHold (12 B) tracks BOTH guest physical exit AND SharedRelay termination across all 3 orderings",
  async () => {
    const counts: CountedKinds = {
      fixedBuffer: true,
      sharedMemory: true,
      privateMemory: true,
    }
    const finalizer = new FakeFinalizer()
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(1024 * 1024),
      counts,
    })
    const ledger = new SharedMemoryLedger(platform, undefined, finalizer.factory)
    const reservations = ledger.openRuntime(platform)
    const restoreControl = installSharedControlAllocator((length) =>
      reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
    )
    try {
      // Ordering 1: Drop (non-last), terminate() return (last, exited === false), and physical exit
      // are all independent under Bun trusted close.
      {
        const relay = new ControlledNotificationWorker({ autoExitOnTerminate: false })
        const source = () => relay.asWorker()
        const bridge1 = createNotificationBridge(source)
        const bridge2 = createNotificationBridge(source)
        const charge1 = reservations.charge(
          "control",
          bridge1.connection.state.buffer as SharedArrayBuffer,
        )
        const hold1 = createNotificationStateHold(charge1, bridge1.relayStopped)
        const charge2 = reservations.charge(
          "control",
          bridge2.connection.state.buffer as SharedArrayBuffer,
        )
        const hold2 = createNotificationStateHold(charge2, bridge2.relayStopped)

        // Drop bridge1 (individual "dropped" ack arrives, but relay Worker stays alive for bridge2).
        await bridge1.dispose()
        expect(relay.terminated).toBe(false)
        expect(relay.exited).toBe(false)
        hold1.settleGuest(true)
        finalizer.fireAll()
        await flushMicrotasks()
        expect(ledger.snapshot().reservedBytes).toBe(2 * NOTIFICATION_STATE_BYTES)

        // Drop bridge2 (last member -> terminate() returns, but relay exited === false!).
        await bridge2.dispose()
        expect(relay.terminated).toBe(true)
        expect(relay.exited).toBe(false)
        hold2.settleGuest(true)
        finalizer.fireAll()
        await flushMicrotasks()
        // Both 12-byte state charges MUST remain reserved until actual physical exit!
        expect(ledger.snapshot().reservedBytes).toBe(2 * NOTIFICATION_STATE_BYTES)
        expect(ledger.snapshot().debtBytes).toBe(0)

        // Actual physical exit settles both charges cleanly.
        relay.completePhysicalExit()
        await flushMicrotasks()
        expect(ledger.snapshot().reservedBytes).toBe(0)
        expect(ledger.snapshot().debtBytes).toBe(0)
      }

      // Ordering 2: SharedRelay physically exits BEFORE guest exits (early receipt fired while guest runs).
      {
        const relay = new ControlledNotificationWorker({ autoExitOnTerminate: true })
        const bridge = createNotificationBridge(() => relay.asWorker())
        const charge = reservations.charge(
          "control",
          bridge.connection.state.buffer as SharedArrayBuffer,
        )
        const hold = createNotificationStateHold(charge, bridge.relayStopped)

        await bridge.dispose()
        expect(relay.terminated).toBe(true)
        expect(relay.exited).toBe(true)
        await flushMicrotasks()
        finalizer.fireAll()
        expect(ledger.snapshot().reservedBytes).toBe(NOTIFICATION_STATE_BYTES)

        hold.settleGuest(true)
        await flushMicrotasks()
        expect(ledger.snapshot().reservedBytes).toBe(0)
      }

      // Ordering 3: SharedRelay terminate() throws -> relayStopped resolves false -> permanent debt.
      {
        const relay = new ControlledNotificationWorker({ autoExitOnTerminate: false })
        relay.failTerminate = true
        const bridge = createNotificationBridge(() => relay.asWorker())
        const charge = reservations.charge(
          "control",
          bridge.connection.state.buffer as SharedArrayBuffer,
        )
        const hold = createNotificationStateHold(charge, bridge.relayStopped)

        await expect(bridge.dispose()).rejects.toThrow("notification relay terminate refused")
        hold.settleGuest(true)
        await flushMicrotasks()
        finalizer.fireAll()
        expect(ledger.snapshot().debtBytes).toBe(NOTIFICATION_STATE_BYTES)
      }

      // Ordering 4: Web Locks (LifetimeAnchors) physical exit witness via createNotificationBridgeWithLocks.
      {
        const locks = new FakeLocks()
        const relay = new ControlledNotificationWorker({
          autoExitOnTerminate: false,
          locks,
          clientId: "relay-locks-1",
        })
        const source = () => relay.asWorker()
        const bridge1 = createNotificationBridgeWithLocks(source, locks as unknown as LockManager)
        const bridge2 = createNotificationBridgeWithLocks(source, locks as unknown as LockManager)
        await flushMicrotasks()
        const charge1 = reservations.charge(
          "control",
          bridge1.connection.state.buffer as SharedArrayBuffer,
        )
        const charge2 = reservations.charge(
          "control",
          bridge2.connection.state.buffer as SharedArrayBuffer,
        )
        const hold1 = createNotificationStateHold(charge1, bridge1.relayStopped)
        const hold2 = createNotificationStateHold(charge2, bridge2.relayStopped)

        await bridge1.dispose()
        hold1.settleGuest(true)
        await bridge2.dispose()
        hold2.settleGuest(true)
        await flushMicrotasks()
        // terminate() returned, but Web Locks anchors are still held by relay-locks-1!
        expect(relay.terminated).toBe(true)
        expect(relay.exited).toBe(false)
        expect(ledger.snapshot().reservedBytes).toBe(3 * NOTIFICATION_STATE_BYTES)

        relay.completePhysicalExit()
        await flushMicrotasks()
        expect(ledger.snapshot().reservedBytes).toBe(NOTIFICATION_STATE_BYTES)
        expect(ledger.snapshot().debtBytes).toBe(NOTIFICATION_STATE_BYTES)
      }

      // Ordering 5: Exposed NotificationStateHold undefers on both proofs without releasing directly
      // (both early pre-proof receipt and late post-proof receipt).
      for (const earlyReceipt of [true, false]) {
        const relay = new ControlledNotificationWorker({ autoExitOnTerminate: false })
        const bridge = createNotificationBridge(() => relay.asWorker())
        const charge = reservations.charge(
          "control",
          bridge.connection.state.buffer as SharedArrayBuffer,
        )
        const hold = createNotificationStateHold(charge, bridge.relayStopped, true)
        const base = ledger.snapshot().reservedBytes
        if (earlyReceipt) finalizer.fireAll()
        expect(ledger.snapshot().reservedBytes).toBe(base)

        await bridge.dispose()
        hold.settleGuest(true)
        relay.completePhysicalExit()
        await flushMicrotasks()

        const expectedAfterProof = earlyReceipt ? base - NOTIFICATION_STATE_BYTES : base
        expect(ledger.snapshot().reservedBytes).toBe(expectedAfterProof)
        if (!earlyReceipt) finalizer.fireAll()
        expect(ledger.snapshot().reservedBytes).toBe(base - NOTIFICATION_STATE_BYTES)
        expect(ledger.snapshot().debtBytes).toBe(NOTIFICATION_STATE_BYTES)
      }

      // Ordering 6: Non-builtin SharedRelay stopped BEFORE its WorkerLifetimeType.REPORT arrives
      // awaits the report before terminating, proving exit with zero new debt.
      {
        const locks = new FakeLocks()
        const reportGate = Promise.withResolvers<void>()
        const relay = new ControlledNotificationWorker({
          autoExitOnTerminate: false,
          locks,
          clientId: "relay-slow-start-1",
          reportGate: reportGate.promise,
        })
        const debtBefore = ledger.snapshot().debtBytes
        const bridge = createNotificationBridgeWithLocks(
          () => relay.asWorker(),
          locks as unknown as LockManager,
        )
        const charge = reservations.charge(
          "control",
          bridge.connection.state.buffer as SharedArrayBuffer,
        )
        const hold = createNotificationStateHold(charge, bridge.relayStopped)

        const disposing = bridge.dispose()
        await flushMicrotasks()
        expect(relay.terminated).toBe(false)

        reportGate.resolve()
        await disposing
        expect(relay.terminated).toBe(true)
        expect(relay.exited).toBe(false)

        hold.settleGuest(true)
        relay.completePhysicalExit()
        await flushMicrotasks()
        expect(await bridge.relayStopped).toBe(true)
        expect(ledger.snapshot().debtBytes).toBe(debtBefore)
      }
    } finally {
      reservations.dispose()
      restoreControl()
    }
  },
  SUBPROCESS_TEST_MS,
)

for (const phase of ["endLane", "retirePredecessor"] as const) {
  test(
    `cancellation during ${phase} closes EMPTY -> CLOSED, runs stopIdle once with combined drain + terminated(), and preserves winning terminating signal`,
    async () => {
      const h = createInPlaceBrokerHarness()
      try {
        const { pid, transport1, worker1 } = await h.launchGen1()
        const { reservation } = h.reserveGen2(pid, transport1)
        const gate = Promise.withResolvers<void>()
        if (phase === "endLane") h.vfsHooks.endLaneGate = gate.promise
        else h.vfsHooks.retireGate = gate.promise

        const controller = new AbortController()
        const stopping = h.images.stopReplacing(pid, transport1.generation, controller.signal)
        await flushMicrotasks()
        worker1.deliverMessage({
          type: WorkerMessageType.EXEC_UNWOUND,
          generation: transport1.generation,
        })
        await flushMicrotasks()
        await flushMicrotasks()

        // Cancel with a winning SIGTERM while suspended inside endLane / retirePredecessor.
        const outcome = workerProcessState(transport1).signals.outcome
        const sigterm: ProcessExit = {
          kind: ProcessExitKind.SIGNALED,
          code: Signal.SIGTERM,
          status: 128 + Signal.SIGTERM,
        }
        claimOutcome(outcome, sigterm)
        controller.abort()
        await reservation.release()
        gate.resolve()

        h.transports.delete(pid)
        await stopping
        expect(worker1.exited).toBe(false)
        worker1.completePhysicalExit()
        h.terminalOutputs.retire(pid)
        await flushMicrotasks()

        expect(worker1.terminateCalls).toBe(1)
        expect(h.drainEvents).toEqual([
          { key: 1, step: "drain" },
          { key: 1, step: "terminated" },
        ])
        expect(readOutcome(outcome)).toMatchObject({
          kind: ProcessExitKind.SIGNALED,
          code: Signal.SIGTERM,
        })
        expectSettledReserved(h)
        expect(h.ledger.snapshot().debtBytes).toBe(0)
      } finally {
        await h.dispose()
      }
    },
    SUBPROCESS_TEST_MS,
  )

  test(
    `rejected ${phase} runs stopIdle once inside stopReplacing, settles charges, and propagates error`,
    async () => {
      const h = createInPlaceBrokerHarness()
      try {
        const { pid, transport1, worker1 } = await h.launchGen1()
        const { reservation } = h.reserveGen2(pid, transport1)
        const failure = new Error(`${phase} failed`)
        if (phase === "endLane") h.vfsHooks.endLaneError = failure
        else h.vfsHooks.retireError = failure

        const stopping = h.images.stopReplacing(
          pid,
          transport1.generation,
          new AbortController().signal,
        )
        await flushMicrotasks()
        worker1.deliverMessage({
          type: WorkerMessageType.EXEC_UNWOUND,
          generation: transport1.generation,
        })
        h.transports.delete(pid)
        onLaterMacrotask(() => worker1.completePhysicalExit())
        await expect(stopping).rejects.toThrow(`${phase} failed`)
        await reservation.release()
        h.terminalOutputs.retire(pid)
        await flushMicrotasks()

        expect(worker1.terminateCalls).toBe(1)
        expectSettledReserved(h)
      } finally {
        await h.dispose()
      }
    },
    SUBPROCESS_TEST_MS,
  )
}

test(
  "hung unwind timeout (stopUnwindMs) and CLEANUP_ERROR / IDLE_FAILED abort fallback cleanly to runStopPhysical once",
  async () => {
    // 1. Hung unwind timeout fallback.
    {
      const h = createInPlaceBrokerHarness({ stopUnwindMs: 25 })
      try {
        const { pid, transport1, worker1 } = await h.launchGen1()
        const { reservation } = h.reserveGen2(pid, transport1)
        const stopping = h.images
          .stopReplacing(pid, transport1.generation, new AbortController().signal)
          .then(
            () => undefined,
            (error: unknown) => error,
          )
        await Bun.sleep(40)
        h.transports.delete(pid)
        onLaterMacrotask(() => worker1.completePhysicalExit())
        const failure = await stopping
        expect(failure).toBeInstanceOf(Error)
        expect((failure as Error).message).toContain("in-place exec unwind failed")
        await reservation.release()
        while (!worker1.exited) await Bun.sleep(2)
        h.terminalOutputs.retire(pid)
        await flushMicrotasks()
        expect(worker1.terminateCalls).toBe(1)
        expectSettledReserved(h)
      } finally {
        await h.dispose()
      }
    }

    // 2. CLEANUP_ERROR and IDLE_FAILED abort immediately without waiting for stopUnwindMs.
    for (const faultType of [
      WorkerMessageType.CLEANUP_ERROR,
      WorkerMessageType.IDLE_FAILED,
    ] as const) {
      const h = createInPlaceBrokerHarness({ stopUnwindMs: 5_000 })
      try {
        const { pid, transport1, worker1 } = await h.launchGen1()
        const { reservation } = h.reserveGen2(pid, transport1)
        const stopping = h.images.stopReplacing(
          pid,
          transport1.generation,
          new AbortController().signal,
        )
        await flushMicrotasks()
        deliverUnwindFault(worker1, transport1.generation, faultType)
        h.transports.delete(pid)
        onLaterMacrotask(() => worker1.completePhysicalExit())
        await expect(stopping).rejects.toThrow(
          faultType === WorkerMessageType.CLEANUP_ERROR
            ? "Worker replacement cleanup: cleanup failed"
            : "idle exec Worker failed: idle rejection",
        )
        await reservation.release()
        while (!worker1.exited) await Bun.sleep(2)
        h.terminalOutputs.retire(pid)
        await flushMicrotasks()
        expect(worker1.terminateCalls).toBe(1)
        expectSettledReserved(h)
      } finally {
        await h.dispose()
      }
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "IDLE_FAILED delivered after EXEC_UNWOUND while owner retirement or cleanup is gated aborts reuse with one joined stop and zero successor posts",
  async () => {
    // 1. Owner retirement gated: EXEC_UNWOUND arrives first, then IDLE_FAILED on a later turn.
    {
      const h = createInPlaceBrokerHarness()
      try {
        const { pid, transport1, worker1 } = await h.launchGen1()
        const { reservation } = h.reserveGen2(pid, transport1)
        const retireGate = Promise.withResolvers<void>()
        h.vfsHooks.retireOwnerGate = retireGate.promise

        const stopping = h.images.stopReplacing(
          pid,
          transport1.generation,
          new AbortController().signal,
        )
        await flushMicrotasks()
        worker1.deliverMessage({
          type: WorkerMessageType.EXEC_UNWOUND,
          generation: transport1.generation,
        })
        await flushMicrotasks()
        worker1.deliverMessage({
          type: WorkerMessageType.IDLE_FAILED,
          launch: transport1.generation,
          message: "late idle boom",
        })
        await flushMicrotasks()
        retireGate.resolve()

        h.transports.delete(pid)
        onLaterMacrotask(() => worker1.completePhysicalExit())
        await expect(stopping).rejects.toThrow("idle exec Worker failed: late idle boom")
        await reservation.release()
        while (!worker1.exited) await Bun.sleep(2)
        h.terminalOutputs.retire(pid)
        await flushMicrotasks()
        expect(worker1.terminateCalls).toBe(1)
        expect(worker1.posted).toHaveLength(1)
        expectSettledReserved(h)
        expect(h.ledger.snapshot().debtBytes).toBe(0)
      } finally {
        await h.dispose()
      }
    }

    // 2. Post-unwind cleanup gated: EXEC_UNWOUND finishes owner retirement, then IDLE_FAILED fires during child.cleanup().
    {
      const cleanupGate = Promise.withResolvers<void>()
      const h = createInPlaceBrokerHarness({ cleanup: () => cleanupGate.promise })
      try {
        const { pid, transport1, worker1 } = await h.launchGen1()
        const { reservation } = h.reserveGen2(pid, transport1)
        const stopping = h.images.stopReplacing(
          pid,
          transport1.generation,
          new AbortController().signal,
        )
        await flushMicrotasks()
        worker1.deliverMessage({
          type: WorkerMessageType.EXEC_UNWOUND,
          generation: transport1.generation,
        })
        await flushMicrotasks()
        worker1.deliverMessage({
          type: WorkerMessageType.IDLE_FAILED,
          launch: transport1.generation,
          message: "cleanup idle boom",
        })
        cleanupGate.resolve()

        h.transports.delete(pid)
        onLaterMacrotask(() => worker1.completePhysicalExit())
        await expect(stopping).rejects.toThrow("idle exec Worker failed: cleanup idle boom")
        await reservation.release()
        while (!worker1.exited) await Bun.sleep(2)
        h.terminalOutputs.retire(pid)
        await flushMicrotasks()
        expect(worker1.terminateCalls).toBe(1)
        expect(worker1.posted).toHaveLength(1)
        expectSettledReserved(h)
        expect(h.ledger.snapshot().debtBytes).toBe(0)
      } finally {
        cleanupGate.resolve()
        await h.dispose()
      }
    }
  },
  SUBPROCESS_TEST_MS,
)

function isMainPreloadMessage(msg: unknown): boolean {
  return (
    typeof msg === "object" &&
    msg !== null &&
    "type" in msg &&
    (msg as { type?: unknown }).type === MAIN_PRELOAD
  )
}

function isBootstrapMessage(msg: unknown): boolean {
  return typeof msg === "object" && msg !== null && "runtimeProcess" in msg
}

function nonSpareWorkersOf(
  workers: readonly ControlledSpareWorker[],
): readonly ControlledSpareWorker[] {
  return workers.filter((w) => !w.posted.some(isMainPreloadMessage))
}

test(
  "transport handOut() disables in-place reservation and late exposure before stopReplacing falls back to a fresh Worker",
  async () => {
    // 1. Transport exposure via handOut(pid) disables in-place planning.
    {
      const h = createInPlaceBrokerHarness()
      try {
        const { pid, transport1 } = await h.launchGen1()
        expect(h.images.handOut(pid)).toBe(transport1)
        const { reservation } = h.reserveGen2(pid, transport1, false)
        expect(reservation.preloaded).toBeDefined()
        await reservation.release()
        await reservation.preloaded?.stop()
      } finally {
        await h.dispose()
      }
    }

    // 2. Late runtime exposure after reserveGen2 bypasses in-place handoff cleanly at stopReplacing.
    {
      let privateRuntime = true
      const h = createInPlaceBrokerHarness({ processesPrivate: () => privateRuntime })
      try {
        const { pid, transport1, worker1 } = await h.launchGen1()
        const { transport2, reservation } = h.reserveGen2(pid, transport1)
        privateRuntime = false
        h.images.exposeAllThreadParks()
        h.workers.disableMainSpare()
        onLaterMacrotask(() => completeTerminatedWorkers(h.createdWorkers))
        await h.workers.settleMainSpare()

        const stopping = h.images.stopReplacing(
          pid,
          transport1.generation,
          new AbortController().signal,
        )
        onLaterMacrotask(() => worker1.completePhysicalExit())
        await stopping
        expect(worker1.terminateCalls).toBe(1)
        expect(worker1.exited).toBe(true)

        // Gen-2 launches cleanly on a fresh Worker #2 instead of failing on the closed handoff.
        h.launchGen2(pid, transport2)
        await reservation.release()
        expect(worker1.posted).toHaveLength(1)
        expect(nonSpareWorkersOf(h.createdWorkers)).toHaveLength(2)
      } finally {
        await h.dispose()
      }
    }
  },
  SUBPROCESS_TEST_MS,
)

async function holdInPlaceWorker(h: ReturnType<typeof createInPlaceBrokerHarness>) {
  const { pid, transport1, worker1 } = await h.launchGen1()
  return holdSuccessor(h, pid, transport1, worker1)
}

async function holdSuccessor(
  h: ReturnType<typeof createInPlaceBrokerHarness>,
  pid: number,
  transport1: WorkerProcessTransport,
  worker1: ControlledSpareWorker,
) {
  const { transport2, reservation } = h.reserveGen2(pid, transport1)
  const stopping = h.images.stopReplacing(pid, transport1.generation, new AbortController().signal)
  await flushMicrotasks()
  worker1.deliverMessage({
    type: WorkerMessageType.EXEC_UNWOUND,
    generation: transport1.generation,
  })
  await stopping
  expect(worker1.terminateCalls).toBe(0)
  return { pid, transport1, transport2, worker1, reservation }
}

async function assertHeldFallbackToFreshWorker(
  h: ReturnType<typeof createInPlaceBrokerHarness>,
  pid: number,
  transport2: WorkerProcessTransport,
  worker1: ControlledSpareWorker,
  reservation: { release(): Promise<void> | void },
): Promise<void> {
  const launching = h.retryingLaunch(h.installGen2(pid, transport2))
  onLaterMacrotask(() => worker1.completePhysicalExit())
  await launching
  await reservation.release()
  expect(worker1.terminateCalls).toBe(1)
  expect(worker1.exited).toBe(true)
  expect(worker1.posted).toHaveLength(1)
  const gen2Workers = h.createdWorkers.filter(
    (w) => w !== worker1 && w.posted.some(isBootstrapMessage),
  )
  expect(gen2Workers).toHaveLength(1)
  expect(h.ledger.snapshot().debtBytes).toBe(0)
}

test(
  "exposure during asynchronous retirement or while HELD retires Worker #1 once and launches generation 2 on a fresh Worker",
  async () => {
    // 1. Exposure while owner retirement is gated after EXEC_UNWOUND: stops Worker #1 once at
    //    transfer and launches generation 2 on a fresh Worker #2.
    {
      let privateRuntime = true
      const h = createInPlaceBrokerHarness({ processesPrivate: () => privateRuntime })
      try {
        const { pid, transport1, worker1 } = await h.launchGen1()
        const { transport2, reservation } = h.reserveGen2(pid, transport1)
        const retireGate = Promise.withResolvers<void>()
        h.vfsHooks.retireOwnerGate = retireGate.promise

        const stopping = h.images.stopReplacing(
          pid,
          transport1.generation,
          new AbortController().signal,
        )
        await flushMicrotasks()
        worker1.deliverMessage({
          type: WorkerMessageType.EXEC_UNWOUND,
          generation: transport1.generation,
        })
        await flushMicrotasks()

        privateRuntime = false
        h.images.exposeAllThreadParks()
        h.workers.disableMainSpare()
        onLaterMacrotask(() => completeTerminatedWorkers(h.createdWorkers))
        await h.workers.settleMainSpare()

        retireGate.resolve()
        onLaterMacrotask(() => worker1.completePhysicalExit())
        await stopping
        expect(worker1.terminateCalls).toBe(1)
        expect(worker1.exited).toBe(true)

        h.launchGen2(pid, transport2)
        await reservation.release()
        expect(worker1.posted).toHaveLength(1)
        const nonSpares = nonSpareWorkersOf(h.createdWorkers)
        expect(nonSpares).toHaveLength(2)
        expect(nonSpares[1]!.posted).toHaveLength(1)
        expect(h.ledger.snapshot().debtBytes).toBe(0)
      } finally {
        await h.dispose()
      }
    }

    // 2. Exposure while already HELD via exposeAllThreadParks(): evicts held Worker #1 once and
    //    routes generation 2 to a fresh Worker #2.
    {
      let privateRuntime = true
      const h = createInPlaceBrokerHarness({ processesPrivate: () => privateRuntime })
      try {
        const { pid, transport2, worker1, reservation } = await holdInPlaceWorker(h)
        privateRuntime = false
        h.images.exposeAllThreadParks()
        h.workers.disableMainSpare()
        await flushMicrotasks()
        expect(worker1.terminateCalls).toBe(1)
        onLaterMacrotask(() => completeTerminatedWorkers(h.createdWorkers))
        await h.workers.settleMainSpare()
        await assertHeldFallbackToFreshWorker(h, pid, transport2, worker1, reservation)
      } finally {
        await h.dispose()
      }
    }

    // 3. Exposure while HELD via disableMainSpare() alone (exercising the claim-time eligibility
    //    gate without exposeAllThreadParks()): retires Worker #1 once and launches fresh Worker #2.
    {
      const h = createInPlaceBrokerHarness()
      try {
        const { pid, transport2, worker1, reservation } = await holdInPlaceWorker(h)
        h.workers.disableMainSpare()
        onLaterMacrotask(() => completeTerminatedWorkers(h.createdWorkers))
        await h.workers.settleMainSpare()
        expect(worker1.terminateCalls).toBe(0)
        await assertHeldFallbackToFreshWorker(h, pid, transport2, worker1, reservation)
        expect(nonSpareWorkersOf(h.createdWorkers)).toHaveLength(2)
      } finally {
        await h.dispose()
      }
    }

    // 4. Transport handOut(pid) while HELD evicts Worker #1 once and launches gen-2 on another Worker.
    {
      const h = createInPlaceBrokerHarness()
      try {
        const { pid, transport1, transport2, worker1, reservation } = await holdInPlaceWorker(h)
        expect(h.images.handOut(pid)).toBe(transport1)
        await flushMicrotasks()
        expect(worker1.terminateCalls).toBe(1)
        await assertHeldFallbackToFreshWorker(h, pid, transport2, worker1, reservation)
      } finally {
        await h.dispose()
      }
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "between-image failures: pending signal / failed install, failed attach after WeakMap delete, failed publish after CLAIMED, idle Worker error in HELD, and stopAll()",
  async () => {
    // 1. Pending terminating signal at commitExec / failed install() -> reservation.release() stops HELD Worker once.
    {
      const h = createInPlaceBrokerHarness()
      try {
        const { pid, transport1, worker1 } = await h.launchGen1()
        const { reservation } = h.reserveGen2(pid, transport1)
        const stopping = h.images.stopReplacing(
          pid,
          transport1.generation,
          new AbortController().signal,
        )
        await flushMicrotasks()
        worker1.deliverMessage({
          type: WorkerMessageType.EXEC_UNWOUND,
          generation: transport1.generation,
        })
        await stopping
        expect(worker1.terminateCalls).toBe(0)

        const outcome = workerProcessState(transport1).signals.outcome
        claimOutcome(outcome, {
          kind: ProcessExitKind.SIGNALED,
          code: Signal.SIGINT,
        })
        h.transports.delete(pid)
        await reservation.release()
        // Calling release() a second time is idempotent and does not double-stop.
        await reservation.release()
        // The release waits for no exit, and the memory comes back with it.
        worker1.completePhysicalExit()
        h.terminalOutputs.retire(pid)
        await flushMicrotasks()

        expect(worker1.terminateCalls).toBe(1)
        expect(readOutcome(outcome)).toMatchObject({
          kind: ProcessExitKind.SIGNALED,
          code: Signal.SIGINT,
        })
        expectSettledReserved(h)
      } finally {
        await h.dispose()
      }
    }

    // 2. Failed successor attach() AFTER WorkerAdmissions.forLaunch deleted WeakMap entry.
    {
      let failNotify = false
      const h = createInPlaceBrokerHarness({ failNotificationFactory: () => failNotify })
      try {
        const { pid, transport1, worker1 } = await h.launchGen1()
        const { transport2, reservation } = h.reserveGen2(pid, transport1)
        const stopping = h.images.stopReplacing(
          pid,
          transport1.generation,
          new AbortController().signal,
        )
        await flushMicrotasks()
        worker1.deliverMessage({
          type: WorkerMessageType.EXEC_UNWOUND,
          generation: transport1.generation,
        })
        await stopping

        failNotify = true
        expect(() => h.launchGen2(pid, transport2)).toThrow("injected notification attach refusal")
        // Reservation closure STILL owns the HELD slot even after WeakMap entry was deleted in forLaunch()!
        h.transports.delete(pid)
        await reservation.release()
        worker1.completePhysicalExit()
        h.terminalOutputs.retire(pid)
        await flushMicrotasks()
        expect(worker1.terminateCalls).toBe(1)
        expectSettledReserved(h)
      } finally {
        failNotify = false
        await h.dispose()
      }
    }

    // 3. Failed publish() AFTER claimIdle() moved slot HELD -> CLAIMED.
    {
      let failPost = false
      const h = createInPlaceBrokerHarness({ failSecondPost: () => failPost })
      try {
        const { pid, transport1, worker1 } = await h.launchGen1()
        await unwindAndFailGen2Post(h, pid, transport1, worker1, () => {
          failPost = true
        })
        expect(worker1.terminateCalls).toBe(0)

        h.transports.delete(pid)
        h.images.transportChanged(pid)
        const stop = h.images.stopFor(pid)
        onLaterMacrotask(() => worker1.completePhysicalExit())
        await stop
        while (!worker1.exited) await Bun.sleep(2)
        h.terminalOutputs.retire(pid)
        await flushMicrotasks()
        expect(worker1.terminateCalls).toBe(1)
        expect(h.drainEvents).toContainEqual({ key: 1, step: "drain" })
        expect(h.drainEvents).toContainEqual({ key: 1, step: "terminated" })
        expectSettledReserved(h)
      } finally {
        failPost = false
        await h.dispose()
      }
    }

    // 4. Idle Worker error (onerror) while HELD fails slot, starts stopIdle, and stopAll() joins it.
    {
      const h = createInPlaceBrokerHarness()
      try {
        const { pid, transport1, worker1 } = await h.launchGen1()
        const { transport2, reservation } = h.reserveGen2(pid, transport1)
        const stopping = h.images.stopReplacing(
          pid,
          transport1.generation,
          new AbortController().signal,
        )
        await flushMicrotasks()
        worker1.deliverMessage({
          type: WorkerMessageType.EXEC_UNWOUND,
          generation: transport1.generation,
        })
        await stopping

        h.transports.delete(pid)
        worker1.onerror?.(new ErrorEvent("error", { message: "idle boom" }))
        await flushMicrotasks()
        expect(worker1.terminateCalls).toBe(1)
        expect(() => h.launchGen2(pid, transport2)).toThrow()
        h.transports.delete(pid)
        h.images.transportChanged(pid)

        await Promise.all(h.images.stopAll())
        worker1.completePhysicalExit()
        await reservation.release()
        h.terminalOutputs.retire(pid)
        await flushMicrotasks()
        expect(worker1.terminateCalls).toBe(1)
        expectSettledReserved(h)
      } finally {
        await h.dispose()
      }
    }

    // 5. Mid-exec stopAll() while HELD terminates Worker #1 cleanly.
    {
      const h = createInPlaceBrokerHarness()
      try {
        const { pid, transport1, worker1 } = await h.launchGen1()
        const { reservation } = h.reserveGen2(pid, transport1)
        const stopping = h.images.stopReplacing(
          pid,
          transport1.generation,
          new AbortController().signal,
        )
        await flushMicrotasks()
        worker1.deliverMessage({
          type: WorkerMessageType.EXEC_UNWOUND,
          generation: transport1.generation,
        })
        await stopping

        h.transports.delete(pid)
        await Promise.all(h.images.stopAll())
        worker1.completePhysicalExit()
        await reservation.release()
        h.terminalOutputs.retire(pid)
        await flushMicrotasks()
        expect(worker1.terminateCalls).toBe(1)
        expectSettledReserved(h)
      } finally {
        await h.dispose()
      }
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "TerminalOutputs.holdBudget keeps silent sole-writer budget across exec and openTracked defers order-word charge across early receipts",
  async () => {
    const finalizer = new FakeFinalizer()
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(1024 * 1024),
      counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
    })
    const ledger = new SharedMemoryLedger(platform, undefined, finalizer.factory)
    const reservations = ledger.openRuntime(platform)
    const restoreControl = installSharedControlAllocator((length) =>
      reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
    )
    const outputs = new TerminalOutputs(
      {
        table: new ProcessTable(new ProcessIdentityAllocator()),
        reservations,
        processesPrivate: () => true,
      },
      () => false,
      () => {},
    )
    try {
      expect(InPlaceHandoffState.EMPTY).toBe("empty")
      expect(outputs.hasBudget(1)).toBe(false)

      const gen1 = outputs.openTracked(1)
      expect(outputs.hasBudget(1)).toBe(true)
      const orderBefore = gen1.reader.connection.order
      const reservedWithGen1 = ledger.snapshot().reservedBytes

      // Hold budget across silent sole-writer replacement so retiring gen-1 does NOT prune budget.
      const releaseHold = outputs.holdBudget(1)
      gen1.reader.retire()
      outputs.service(1)
      expect(outputs.hasBudget(1)).toBe(true)

      // Open gen-2: reuses the exact same 4-byte order SAB (0 new order bytes!).
      const gen2 = outputs.openTracked(1)
      releaseHold()
      const buf2 = gen2.reader.connection.buffer
      expect(gen2.reader.connection.order).toBe(orderBefore)
      const expectedGen2OrderDelta = ledger.snapshot().reservedBytes - reservedWithGen1
      // Only gen-2's output ring buffer was allocated; 0 bytes for order word!
      expect(expectedGen2OrderDelta).toBe(buf2.byteLength)

      // Retire both readers & clear budget, then fire EARLY receipt while gen-1/gen-2 Workers live.
      gen2.reader.retire()
      outputs.service(1)
      expect(outputs.hasBudget(1)).toBe(false)
      finalizer.fireAll()
      // Rings and order word (4 B) MUST stay reserved until BOTH gen-1 and gen-2 mappers settle!
      expect(ledger.snapshot().reservedBytes).toBeGreaterThanOrEqual(TERMINAL_ORDER_BYTES)

      gen1.settle(true)
      expect(ledger.snapshot().reservedBytes).toBeGreaterThanOrEqual(TERMINAL_ORDER_BYTES)
      gen2.settle(true)

      // Both readers were already retired, so settling both Workers releases both rings and order word to 0.
      expect(ledger.snapshot().reservedBytes).toBe(0)
      expect(ledger.snapshot().debtBytes).toBe(0)
    } finally {
      outputs.clear()
      reservations.dispose()
      restoreControl()
    }
  },
  SUBPROCESS_TEST_MS,
)

async function ordinaryExecBudget(): Promise<number> {
  const probe = createInPlaceBrokerHarness()
  try {
    const { pid, transport2, reservation } = await holdInPlaceWorker(probe)
    probe.launchGen2(pid, transport2)
    await reservation.release()
    return probe.ledger.snapshot().reservedBytes
  } finally {
    await probe.dispose()
  }
}

async function lazySuccessor() {
  const module = await compileInterruptibleOwned(lazyExecTarget.bytes, undefined, {
    prepared: lazyExecTarget.prepared,
  })
  expect(continuationImageOf(module)!.lazyOrdinals.length).toBeGreaterThan(0)
  return module
}

async function checkExactBudget(budgetBytes: number, successor?: WebAssembly.Module, warm = false) {
  const h = createInPlaceBrokerHarness({ budgetBytes, successor })
  try {
    const cached = warm && successor ? await h.companions.ensureWholeModule(successor) : undefined
    const { pid, transport2, worker1, reservation } = await holdInPlaceWorker(h)
    // The mock VFS connects after reservation. Production already staged this lane.
    expect(h.ledger.snapshot().availableBytes).toBe(MOCK_LANE_BYTES)
    h.companions.evict()
    h.launchGen2(pid, transport2)
    await reservation.release()
    expect(worker1.posted).toHaveLength(2)
    const { continuation } = worker1.posted[1] as RuntimeWorkerRequest
    expect(continuation?.wholeCompanionModule).toBe(cached)
    expect(continuation?.companionTransfer?.byteLength).toBe(
      successor && !cached ? COMPANION_TRANSFER_BYTES : undefined,
    )
    expect(h.ledger.snapshot().availableBytes).toBe(0)
    h.transports.delete(pid)
    const exited = Promise.withResolvers<void>()
    worker1.setPhysicalExitHook(exited.resolve)
    const finalStop = h.images.stopFor(pid)
    onLaterMacrotask(() => worker1.completePhysicalExit())
    await finalStop
    await exited.promise
    h.terminalOutputs.retire(pid)
    await flushMicrotasks()
    expectSettledReserved(h)
  } finally {
    await h.dispose()
  }
}

async function checkShortBudget(exact: number, successor?: WebAssembly.Module) {
  const h = createInPlaceBrokerHarness({ budgetBytes: exact - MOCK_LANE_BYTES - 1, successor })
  try {
    const { pid, transport1, worker1 } = await h.launchGen1()
    const before = h.ledger.snapshot()
    expect(() => h.reserveGen2(pid, transport1)).toThrow(SharedMemoryAdmissionError)
    expect(h.ledger.snapshot().holders).toEqual(before.holders)
    expect(h.ledger.snapshot().reservedBytes).toBe(before.reservedBytes)
    expect(worker1.terminateCalls).toBe(0)
    expect(h.ownerExecutionStopped).toEqual([])
    expect(h.transports.get(pid)).toBe(transport1)
  } finally {
    await h.dispose()
  }
}

test(
  "isolated bounded ledger: in-place exec fits exactly and rolls back one byte short",
  async () => {
    const ordinary = await ordinaryExecBudget()
    await checkExactBudget(ordinary)
    await checkShortBudget(ordinary)
    // Both targets declare two pages maximum. Only the cold lazy target needs a transfer.
    const successor = await lazySuccessor()
    const cold = ordinary + COMPANION_TRANSFER_BYTES
    await checkShortBudget(cold, successor)
    await checkExactBudget(cold, successor)
  },
  SUBPROCESS_TEST_MS,
)

test(
  "a warm companion survives cache eviction between in-place reservation and publication",
  async () => {
    await checkExactBudget(await ordinaryExecBudget(), await lazySuccessor(), true)
  },
  SUBPROCESS_TEST_MS,
)

test(
  "withdrawing a reserved cold exec returns the transfer with the unposted park",
  async () => {
    const h = createInPlaceBrokerHarness({ successor: await lazySuccessor() })
    try {
      const { pid, transport1, worker1 } = await h.launchGen1()
      const before = h.ledger.snapshot()
      const { reservation } = h.reserveGen2(pid, transport1)
      await reservation.release()
      expect(h.ledger.snapshot().holders).toEqual(before.holders)
      expect(worker1.terminateCalls).toBe(0)
    } finally {
      await h.dispose()
    }
  },
  SUBPROCESS_TEST_MS,
)

// Six warm images with a small control allocation each leave room for one more
// warm launch, but the cold transfer would cross the physical Worker's reuse limit.
async function fillReusedWorker(h: ReturnType<typeof createInPlaceBrokerHarness>) {
  const { pid, worker1, transport1 } = await h.launchGen1()
  const controlBytes = 24 * 1024
  const generationBytes = requestMappedBytes(worker1.posted[0] as RuntimeWorkerRequest)
  let current = transport1
  for (let generation = 1; generation <= 6; generation++) {
    const request = worker1.posted.at(-1) as RuntimeWorkerRequest
    expect(requestMappedBytes(request)).toBe(generationBytes)
    const allocate = createSharedControlAllocator(request.controlGrant, (buffer) =>
      worker1.deliverMessage({ type: WorkerMessageType.SHARED_CONTROL_ALLOCATION, buffer }),
    )
    allocate(controlBytes)
    if (generation === 6) break
    const { transport2, reservation } = await holdSuccessor(h, pid, current, worker1)
    const handle = h.launchGen2(pid, transport2)
    h.images.acceptAdapter(pid, transport2.generation, handle)
    await reservation.release()
    current = transport2
  }
  const remaining = BOUNDED_MAPPED_BYTES - worker1.posted.length * (generationBytes + controlBytes)
  expect(remaining).toBeGreaterThanOrEqual(generationBytes + controlBytes)
  expect(remaining).toBeLessThan(generationBytes + COMPANION_TRANSFER_BYTES)
  return { pid, current }
}

test(
  "bounded in-place reuse rotates the Worker when only a warm companion would fit",
  async () => {
    const successor = await lazySuccessor()
    const h = createInPlaceBrokerHarness({ successor })
    try {
      await h.companions.ensureWholeModule(successor)
      const { pid, current } = await fillReusedWorker(h)
      const warm = h.reserveGen2(pid, current)
      await warm.reservation.release()
      h.companions.evict()
      const cold = h.reserveGen2(pid, current, false)
      expect(cold.reservation.preloaded).toBeDefined()
      await cold.reservation.release()
      onLaterMacrotask(() => completeTerminatedWorkers(h.createdWorkers))
      await cold.reservation.preloaded?.stop()
    } finally {
      await h.dispose()
    }
  },
  SUBPROCESS_TEST_MS,
)

const TEST_PIPE_RING_BYTES = 251_720
const TEST_PIPE_SHARED_BYTES = TEST_PIPE_RING_BYTES + 2 * ENDPOINT_CELL_BYTES
const TEST_PIPE_ALL_BYTES = TEST_PIPE_RING_BYTES + 4 * ENDPOINT_CELL_BYTES

function emitGuestPipeBuffers(worker: ControlledSpareWorker, allocationId: string) {
  const launchMsg = worker.posted[0] as { readonly controlGrant: SharedControlGrant }
  const alloc = createSharedControlAllocator(launchMsg.controlGrant, (buffer, meta) => {
    worker.deliverMessage({ type: WorkerMessageType.SHARED_CONTROL_ALLOCATION, buffer, meta })
  })
  const ring = alloc(TEST_PIPE_RING_BYTES, { kind: ProgramBufferKind.PIPE_RING, allocationId })
  const readLifetime = alloc(ENDPOINT_CELL_BYTES, {
    kind: ProgramBufferKind.PIPE_READ_LIFETIME,
    allocationId,
  })
  const writeLifetime = alloc(ENDPOINT_CELL_BYTES, {
    kind: ProgramBufferKind.PIPE_WRITE_LIFETIME,
    allocationId,
  })
  const readFlags = alloc(ENDPOINT_CELL_BYTES, {
    kind: ProgramBufferKind.PIPE_READ_FLAGS,
    allocationId,
  })
  const writeFlags = alloc(ENDPOINT_CELL_BYTES, {
    kind: ProgramBufferKind.PIPE_WRITE_FLAGS,
    allocationId,
  })
  return { ring, readLifetime, writeLifetime, readFlags, writeFlags }
}

function makePipeToken(
  allocationId: string,
  buffers: { readonly ring: SharedArrayBuffer; readonly readFlags: SharedArrayBuffer },
) {
  return {
    kind: ResourceKind.PIPE,
    endpoint: {
      id: `pipe-${allocationId}`,
      allocationId,
      buffer: buffers.ring,
      capacity: 65_536,
      maxWriters: 16,
      maxReaders: 16,
      wake: new Int32Array(new SharedArrayBuffer(4)),
      pid: 1,
      mode: PipeDirection.READ,
      slot: 0,
      incarnation: 1,
      lifetime: new SharedArrayBuffer(ENDPOINT_CELL_BYTES),
      fdflags: buffers.readFlags,
      registry: {
        buffer: new SharedArrayBuffer(64),
        processCapacity: 0,
        cellsPerProcess: 4,
        wake: new Int32Array(new SharedArrayBuffer(4)),
      },
      use: 1,
    },
  }
}

function programBufferHolders(ledger: SharedMemoryLedger) {
  return ledger.snapshot().holders.filter((holder) => holder.scope === HolderScope.PROGRAM_BUFFER)
}

function allocateExternalRecipientPipe(
  h: ReturnType<typeof createInPlaceBrokerHarness>,
  allocationId: string,
) {
  const otherCreator = {}
  const ticket = h.reservations.admit({
    pid: 900,
    executable: "/bin/other",
    guest: { kind: "declared", memories: [] },
    group: GroupPlan.NONE,
    connection: true,
    controls: true,
  })
  const launched = ticket.launched()
  const alloc = createSharedControlAllocator(ticket.control, (buffer, meta) => {
    launched.controlAllocated(buffer, meta)
    if (meta) h.pipeReturns.allocationCreated(meta.allocationId, otherCreator, 1)
  })
  const ring = alloc(TEST_PIPE_RING_BYTES, { kind: ProgramBufferKind.PIPE_RING, allocationId })
  for (const kind of ALL_PIPE_BUFFER_KINDS) {
    if (kind === ProgramBufferKind.PIPE_RING) continue
    alloc(ENDPOINT_CELL_BYTES, { kind, allocationId })
  }
  const readFlags = new SharedArrayBuffer(ENDPOINT_CELL_BYTES)
  return { otherCreator, launched, token: makePipeToken(allocationId, { ring, readFlags }) }
}

async function finishGen2ProvenStop(
  h: ReturnType<typeof createInPlaceBrokerHarness>,
  pid: number,
  worker1: ControlledSpareWorker,
  unbounded: boolean,
): Promise<void> {
  const stop = h.images.stopFor(pid)
  onLaterMacrotask(() => worker1.completePhysicalExit())
  await stop
  while (!worker1.exited) await Bun.sleep(2)
  h.terminalOutputs.retire(pid)
  await flushMicrotasks()
  expect(worker1.terminateCalls).toBe(1)
  expect(h.pipeReturns.allocationRecordCount).toBe(0)
  expect(h.ledger.snapshot().debtBytes).toBe(0)
  // alloc-recipient's 3 holders had an early receipt while Worker #1 lived, so they cleared on exit;
  // in bounded mode alloc-creator's 5 newly split holders await their own receipt (cleared below).
  expect(programBufferHolders(h.ledger)).toHaveLength(unbounded ? 0 : 5)
  h.finalizer.fireAll()
  expect(programBufferHolders(h.ledger)).toHaveLength(0)
}

async function finishGen2UnprovenStop(
  h: ReturnType<typeof createInPlaceBrokerHarness>,
  pid: number,
  unbounded: boolean,
): Promise<void> {
  await expect(h.images.stopFor(pid)).rejects.toThrow()
  h.terminalOutputs.retire(pid)
  await flushMicrotasks()
  h.finalizer.fireAll()
  expect(h.pipeReturns.allocationRecordCount).toBe(0)
  const progHolders = programBufferHolders(h.ledger)
  const debtProgHolders = progHolders.filter((holder) => holder.state === ChargeState.Debt)
  const debtProgBytes = debtProgHolders.reduce((sum, holder) => sum + holder.declaredBytes, 0)
  if (unbounded) {
    expect(debtProgHolders).toHaveLength(8)
    expect(debtProgBytes).toBe(TEST_PIPE_ALL_BYTES + TEST_PIPE_SHARED_BYTES)
    return
  }
  expect(debtProgHolders).toHaveLength(3)
  expect(debtProgBytes).toBe(TEST_PIPE_SHARED_BYTES)
  const debtHolders = h.ledger
    .snapshot()
    .holders.filter((holder) => holder.state === ChargeState.Debt)
  expect(
    debtHolders.some(
      (holder) => holder.label === "guest-control" && holder.declaredBytes === CONTROL_GRANT_BYTES,
    ),
  ).toBe(true)
  expect(
    debtHolders.some(
      (holder) => holder.label === "control" && holder.declaredBytes === CONTROL_GRANT_STATE_BYTES,
    ),
  ).toBe(true)
}

async function unwindAndFailGen2Post(
  h: ReturnType<typeof createInPlaceBrokerHarness>,
  pid: number,
  transport1: WorkerProcessTransport,
  worker1: ControlledSpareWorker,
  enablePostFailure: () => void,
): Promise<void> {
  const { transport2, reservation } = h.reserveGen2(pid, transport1)
  const stopping = h.images.stopReplacing(pid, transport1.generation, new AbortController().signal)
  await flushMicrotasks()
  worker1.deliverMessage({
    type: WorkerMessageType.EXEC_UNWOUND,
    generation: transport1.generation,
  })
  await stopping
  enablePostFailure()
  expect(() => h.launchGen2(pid, transport2)).toThrow("injected gen-2 postMessage failure")
  // Slot is CLAIMED, so reservation.release() does not double-stop; stopFor(pid) stops Worker #1 once.
  await reservation.release()
}

async function runGen2PostFailurePipeCase(unbounded: boolean, provenStop: boolean): Promise<void> {
  let failPost = false
  let failTerm = false
  const h = createInPlaceBrokerHarness({
    unbounded,
    failSecondPost: () => failPost,
    failWorkerTerminate: () => (failTerm ? new Error("terminate refused") : undefined),
  })
  try {
    const recipient = allocateExternalRecipientPipe(h, "alloc-recipient")
    const { pid, transport1, worker1 } = await h.launchGen1({ resources: [recipient.token] })
    // External creator exits cleanly; gen-1 Worker #1 is now the sole physical mapper of alloc-recipient.
    h.pipeReturns.workerExited(recipient.otherCreator, true)
    recipient.launched.stopped(true)

    emitGuestPipeBuffers(worker1, "alloc-creator")
    expect(h.pipeReturns.allocationRecordCount).toBe(2)

    await unwindAndFailGen2Post(h, pid, transport1, worker1, () => {
      failPost = true
    })

    // Worker #1 is STILL alive -> neither gen-1's own pipe nor its recipient pipe may settle!
    expect(worker1.terminateCalls).toBe(0)
    expect(worker1.exited).toBe(false)
    expect(h.pipeReturns.allocationRecordCount).toBe(2)
    h.finalizer.fireAll()
    if (unbounded) expect(programBufferHolders(h.ledger)).toHaveLength(8)
    else expect(h.ledger.snapshot().debtBytes).toBe(TEST_PIPE_SHARED_BYTES)

    h.transports.delete(pid)
    h.images.transportChanged(pid)
    if (provenStop) {
      await finishGen2ProvenStop(h, pid, worker1, unbounded)
      return
    }
    failTerm = true
    await finishGen2UnprovenStop(h, pid, unbounded)
  } finally {
    failPost = false
    failTerm = false
    await h.dispose()
  }
}

async function runHandOutPipeCase(unbounded: boolean): Promise<void> {
  const h = createInPlaceBrokerHarness({ unbounded })
  try {
    const { pid, worker1 } = await h.launchGen1()
    const pipe = emitGuestPipeBuffers(worker1, "alloc-handout")
    const childPid = h.identities.pid()
    const childJob = h.identities.job()
    const childTransport = h.withoutLedgerControl(() =>
      createWorkerProcessTransport({
        pid: childPid,
        job: childJob,
        identity: h.identities.buffer,
      }),
    )
    childTransport.resources.push(makePipeToken("alloc-handout", pipe))
    h.transports.set(childPid, childTransport)
    expect(h.images.handOut(childPid)).toBe(childTransport)

    h.transports.delete(pid)
    h.images.transportChanged(pid)
    const stop = h.images.stopFor(pid)
    onLaterMacrotask(() => worker1.completePhysicalExit())
    await stop
    while (!worker1.exited) await Bun.sleep(2)
    h.terminalOutputs.retire(pid)
    await flushMicrotasks()

    // 0 GC receipts fired: exposed ring + read/write fdflags MUST stay held even across dispose!
    expect(programBufferHolders(h.ledger)).toHaveLength(unbounded ? 3 : 5)
    h.reservations.dispose()
    const remaining = programBufferHolders(h.ledger)
    expect(remaining).toHaveLength(3)
    expect(remaining.some((holder) => holder.declaredBytes === TEST_PIPE_RING_BYTES)).toBe(true)
    expect(h.ledger.snapshot().debtBytes).toBe(0)

    h.finalizer.fireAll()
    expect(programBufferHolders(h.ledger)).toHaveLength(0)
  } finally {
    await h.dispose()
  }
}

async function runPrePublishHandOutControlsCase(): Promise<void> {
  const h = createInPlaceBrokerHarness()
  try {
    // Call handOut(pid) BEFORE launchWorker (this.children.get(pid) is still undefined).
    const { pid, worker1: worker } = await h.launchGen1({
      beforeLaunch: (admittedPid, transport) => {
        expect(h.images.has(admittedPid)).toBe(false)
        expect(h.images.handOut(admittedPid)).toBe(transport)
      },
    })

    h.transports.delete(pid)
    h.images.transportChanged(pid)
    const stop = h.images.stopFor(pid)
    onLaterMacrotask(() => worker.completePhysicalExit())
    await stop
    while (!worker.exited) await Bun.sleep(2)
    h.terminalOutputs.retire(pid)
    await flushMicrotasks()

    // With GC withheld, imageControls (execCompletion 4,108 B, memory 8 B, claim 4 B) stay held!
    const controlHolders = h.ledger
      .snapshot()
      .holders.filter((holder) => holder.label === "control")
    expect(controlHolders.some((holder) => holder.declaredBytes === EXEC_COMPLETION_BYTES)).toBe(
      true,
    )
    expect(controlHolders.some((holder) => holder.declaredBytes === 8)).toBe(true)
    expect(controlHolders.some((holder) => holder.declaredBytes === 4)).toBe(true)
    expect(h.ledger.snapshot().debtBytes).toBe(0)

    h.finalizer.fireAll()
    expect(
      h.ledger
        .snapshot()
        .holders.filter(
          (holder) => holder.label === "control" && holder.declaredBytes === EXEC_COMPLETION_BYTES,
        ),
    ).toHaveLength(0)
  } finally {
    await h.dispose()
  }
}

test(
  "in-place execve gen-2 postMessage failure keeps gen-1 creator and recipient pipes held until physical exit or unproven Debt",
  async () => {
    await runGen2PostFailurePipeCase(true, true)
    await runGen2PostFailurePipeCase(true, false)
    await runGen2PostFailurePipeCase(false, true)
    await runGen2PostFailurePipeCase(false, false)
  },
  SUBPROCESS_TEST_MS,
)

test(
  "ProcessImages.handOut(pid) exposes transport.resources pipe SABs and pre-publish handOut exposes imageControls with GC withheld",
  async () => {
    await runHandOutPipeCase(true)
    await runHandOutPipeCase(false)
    await runPrePublishHandOutControlsCase()
  },
  SUBPROCESS_TEST_MS,
)

test(
  "ProcessImages rejects malformed ProgramBufferMeta on SHARED_CONTROL_ALLOCATION without inserting into PipeReturns",
  async () => {
    const h = createInPlaceBrokerHarness({ unbounded: true })
    try {
      const { worker1 } = await h.launchGen1()
      const growable = Reflect.construct(SharedArrayBuffer, [64, { maxByteLength: 128 }])
      const invalidCases: readonly {
        readonly buffer: SharedArrayBuffer
        readonly meta: unknown
      }[] = [
        {
          buffer: new SharedArrayBuffer(64),
          meta: { kind: ProgramBufferKind.PIPE_RING, allocationId: "" },
        },
        {
          buffer: new SharedArrayBuffer(64),
          meta: { kind: ProgramBufferKind.PIPE_RING, allocationId: "a".repeat(129) },
        },
        {
          buffer: new SharedArrayBuffer(64),
          meta: { kind: "not-a-kind", allocationId: "alloc-bad-kind" },
        },
        {
          buffer: new SharedArrayBuffer(16),
          meta: { kind: ProgramBufferKind.PIPE_READ_FLAGS, allocationId: "alloc-bad-cell-size" },
        },
        {
          buffer: growable,
          meta: { kind: ProgramBufferKind.PIPE_RING, allocationId: "alloc-growable" },
        },
      ]
      for (const entry of invalidCases) {
        worker1.deliverMessage({
          type: WorkerMessageType.SHARED_CONTROL_ALLOCATION,
          buffer: entry.buffer,
          meta: entry.meta as never,
        })
      }
      expect(h.pipeReturns.allocationRecordCount).toBe(0)
      expect(programBufferHolders(h.ledger)).toHaveLength(0)
    } finally {
      await h.dispose()
    }
  },
  SUBPROCESS_TEST_MS,
)

/** Embedder code can now reach the processes, so the exec gives up the Worker it was keeping. */
async function exposeHeldWorker(
  h: ReturnType<typeof createInPlaceBrokerHarness>,
  worker1: ControlledSpareWorker,
): Promise<void> {
  h.images.exposeAllThreadParks()
  h.workers.disableMainSpare()
  for (const worker of h.createdWorkers) {
    if (worker !== worker1) worker.completePhysicalExit()
  }
  await h.workers.settleMainSpare()
  expect(worker1.terminateCalls).toBe(1)
  expect(worker1.exited).toBe(false)
}

test(
  "an exec exposed while HELD waits for the old Worker's slot, then starts one successor",
  async () => {
    let privateRuntime = true
    let slots = Number.POSITIVE_INFINITY
    const h = createInPlaceBrokerHarness({
      processesPrivate: () => privateRuntime,
      slots: () => slots,
    })
    try {
      const { pid, transport2, worker1, reservation } = await holdInPlaceWorker(h)
      privateRuntime = false
      await exposeHeldWorker(h, worker1)
      // The old Worker still has one of the two slots that the new program and its relay need.
      slots = 2
      const made = h.createdWorkers.length
      const launching = h.retryingLaunch(h.installGen2(pid, transport2))
      await flushMicrotasks()
      expect(h.createdWorkers).toHaveLength(made)
      worker1.completePhysicalExit()
      await launching
      await reservation.release()

      expect(
        h.createdWorkers.slice(made).filter(({ posted }) => posted.some(isBootstrapMessage)),
      ).toHaveLength(1)
      expect(h.notifyWorkers).toHaveLength(2)
      expect(h.notifyWorkers.map((relay) => relay.terminated)).toEqual([true, false])
      expect(worker1.terminateCalls).toBe(1)
      expect(h.ledger.snapshot().debtBytes).toBe(0)
    } finally {
      slots = Number.POSITIVE_INFINITY
      await h.dispose()
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "a killed exec stops waiting for a Worker that never leaves, whose memory stays charged until it does",
  async () => {
    const h = createInPlaceBrokerHarness()
    try {
      const { pid, transport2, worker1, reservation } = await holdInPlaceWorker(h)
      h.workers.disableMainSpare()
      for (const worker of nonFirst(h.createdWorkers)) worker.completePhysicalExit()
      await h.workers.settleMainSpare()
      const made = h.createdWorkers.length
      const context = h.installGen2(pid, transport2)
      const launching = Promise.resolve(h.retryingLaunch(context))
      await flushMicrotasks()
      expect(worker1.terminated).toBe(true)
      expect(h.workers.holdsFills).toBe(true)

      h.kill(context)
      await expect(launching).rejects.toMatchObject({ errno: ProcessErrno.SRCH })
      await reservation.release()
      await Promise.all(h.images.stopAll())
      expect(worker1.exited).toBe(false)
      expect(h.workers.holdsFills).toBe(false)
      expect(h.createdWorkers).toHaveLength(made)
      expect(h.reports).toEqual([])

      const charged = h.ledger.snapshot().reservedBytes
      worker1.completePhysicalExit()
      await flushMicrotasks()
      expect(h.ledger.snapshot().reservedBytes).toBeLessThan(charged)
      expect(h.ledger.snapshot().debtBytes).toBe(0)
    } finally {
      await h.dispose()
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "an exec cancelled after it stops its old Worker does not wait for that Worker to leave",
  async () => {
    let privateRuntime = true
    const h = createInPlaceBrokerHarness({ processesPrivate: () => privateRuntime })
    try {
      const { pid, transport1, worker1 } = await h.launchGen1()
      const { reservation } = h.reserveGen2(pid, transport1)
      const retiring = Promise.withResolvers<void>()
      h.vfsHooks.retireGate = retiring.promise
      const controller = new AbortController()
      const stopping = h.images.stopReplacing(pid, transport1.generation, controller.signal)
      await flushMicrotasks()
      worker1.deliverMessage({
        type: WorkerMessageType.EXEC_UNWOUND,
        generation: transport1.generation,
      })
      await flushMicrotasks()
      privateRuntime = false
      h.images.exposeAllThreadParks()
      retiring.resolve()
      await eventually(() => worker1.terminateCalls, 1)
      controller.abort()
      await stopping
      expect(worker1.exited).toBe(false)

      const charged = h.ledger.snapshot().reservedBytes
      await reservation.release()
      const { reservedBytes } = h.ledger.snapshot()
      worker1.completePhysicalExit()
      await flushMicrotasks()
      expect(reservedBytes).toBeLessThanOrEqual(charged)
      expect(h.ledger.snapshot().reservedBytes).toBeLessThan(reservedBytes)
      expect(h.ledger.snapshot().debtBytes).toBe(0)
    } finally {
      await h.dispose()
    }
  },
  SUBPROCESS_TEST_MS,
)

/** What a collected process's outcome cell holds: its next owner still runs, so a read throws. */
const RECYCLED_OUTCOME = new BigInt64Array([8n])

for (const killed of [false, true]) {
  test(
    `an exec whose old Worker cannot be stopped starts nothing and tells the page once${killed ? ", also when killed first" : ""}`,
    async () => {
      const refusal = new Error("terminate refused")
      const h = createInPlaceBrokerHarness()
      try {
        const { pid, transport2, worker1, reservation } = await holdInPlaceWorker(h)
        const stop = Promise.withResolvers<void>()
        spyOn(worker1, "terminate").mockReturnValue(stop.promise as never)
        h.workers.disableMainSpare()
        for (const worker of nonFirst(h.createdWorkers)) worker.completePhysicalExit()
        await h.workers.settleMainSpare()
        const made = h.createdWorkers.length
        const context = h.installGen2(pid, transport2)
        const launching = Promise.resolve(h.retryingLaunch(context))
        await flushMicrotasks()
        if (killed) {
          h.kill(context)
          await expect(launching).rejects.toMatchObject({ errno: ProcessErrno.SRCH })
          // The process is collected before the browser refuses, so its cell says nothing now.
          expect(() => readOutcome(RECYCLED_OUTCOME)).toThrow("outcome incarnation changed")
          ;(context as { outcome: OutcomeWord }).outcome = RECYCLED_OUTCOME
        }
        stop.reject(refusal)
        if (!killed) await expect(launching).rejects.toBe(refusal)
        await expect(Promise.resolve(reservation.release())).rejects.toBe(refusal)
        // The supervisor reports the failed launch of a process that still lives.
        expect(h.reports).toEqual(killed ? [refusal] : [])
        expect(h.createdWorkers).toHaveLength(made)
        expect(h.workers.holdsFills).toBe(false)
        expect(h.ledger.snapshot().debtBytes).toBeGreaterThan(0)
      } finally {
        await h.dispose()
      }
    },
    SUBPROCESS_TEST_MS,
  )
}

for (const [ending, refusal] of [
  ["the program is killed", undefined],
  ["the spare cannot be stopped", new Error("terminate refused")],
] as const) {
  test(
    `a threaded launch that waits for a spare's slot starts nothing when ${ending}`,
    async () => {
      const h = createInPlaceBrokerHarness({ unbounded: true, failWorkerTerminate: () => refusal })
      try {
        await h.launchGen1()
        const [spare] = nonFirst(h.createdWorkers)
        const { context } = h.admitGen1({ module: SHARED_MODULE })
        const made = h.createdWorkers.length
        const launching = Promise.resolve().then(() => h.retryingLaunch(context))
        await flushMicrotasks()
        if (!refusal) h.kill(context)
        if (refusal) await expect(launching).rejects.toBe(refusal)
        else await expect(launching).rejects.toMatchObject({ errno: ProcessErrno.SRCH })
        expect(spare!.exited).toBe(false)
        expect(h.createdWorkers).toHaveLength(made)
        expect(h.workers.holdsFills).toBe(false)
      } finally {
        await h.dispose()
      }
    },
    SUBPROCESS_TEST_MS,
  )
}

test(
  "an exec into a graphics program exposed while HELD takes its one grant after the old Worker left",
  async () => {
    let privateRuntime = true
    const h = createInPlaceBrokerHarness({
      processesPrivate: () => privateRuntime,
      successorModule: GRAPHICS_MODULE,
    })
    const oldWorkerLeft: boolean[] = []
    const noGrant = new Error("this test has no display")
    const rootFor = spyOn(h.commands, "rootFor")
    try {
      const { pid, transport1, transport2, worker1, reservation } = await holdInPlaceWorker(h)
      const display = {}
      const session = registerSession(display, new AbortController().signal, () => {
        oldWorkerLeft.push(worker1.exited)
        throw noGrant
      })
      const { id } = installCommandGraphics(transport1, session, display as RuntimeDisplay)
      rootFor.mockReturnValue(transport1)
      h.table.get(pid)!.commandGraphics = { id, active: () => true }
      privateRuntime = false
      await exposeHeldWorker(h, worker1)

      const context = h.installGen2(pid, transport2)
      const launching = Promise.resolve().then(() => h.retryingLaunch(context))
      onLaterMacrotask(() => worker1.completePhysicalExit())
      await expect(launching).rejects.toBe(noGrant)
      expect(oldWorkerLeft).toEqual([true])
      await reservation.release()
    } finally {
      rootFor.mockRestore()
      await h.dispose()
    }
  },
  SUBPROCESS_TEST_MS,
)

const SHARED_BYTES = guestModule({ imports: [spawnImport], initial: [] })
const SHARED_MODULE = new WebAssembly.Module(SHARED_BYTES)
declareModuleMemory(SHARED_MODULE, SHARED_BYTES)
declareSharedMemoryModule(SHARED_MODULE, inspectSharedMemorySource(SHARED_BYTES)!)

for (const [engine, refusal] of [
  ["a RangeError", () => new RangeError("could not allocate memory")],
  ["Firefox's plain string", () => "out of memory"],
] as const) {
  test(
    `a threaded launch refused memory with ${engine} starts once the idle thread Workers are gone`,
    async () => {
      let memoryHeld = false
      let evictions = 0
      const h = createInPlaceBrokerHarness({
        unbounded: true,
        allocateGuestMemory: () => {
          if (memoryHeld) throw refusal()
          return new WebAssembly.Memory({ initial: 2, maximum: 512, shared: true })
        },
      })
      const threads = {
        evictAll: () => {
          if (!memoryHeld) return undefined
          evictions++
          return Bun.sleep(1).then(() => {
            memoryHeld = false
          })
        },
        evictAndSettleSpare: () => undefined,
        dispose() {},
        settled: async () => {},
      }
      try {
        await h.launchGen1()
        h.workers.threads = threads as unknown as ThreadWorkerPool
        memoryHeld = true
        onLaterMacrotask(() => completeTerminatedWorkers(h.createdWorkers))
        const { context } = h.admitGen1({ module: SHARED_MODULE })
        await Promise.resolve().then(() => h.retryingLaunch(context))
        expect(evictions).toBe(1)
      } finally {
        await h.dispose()
      }
    },
    SUBPROCESS_TEST_MS,
  )
}

test(
  "a threaded launch starts although ordinary launches keep refilling the spare it waits for",
  async () => {
    const h = createInPlaceBrokerHarness({ unbounded: true })
    const ordinary: Promise<unknown>[] = []
    const evict = h.workers.evictAndSettleMainSpareRoom.bind(h.workers)
    const evicted = spyOn(h.workers, "evictAndSettleMainSpareRoom")
    try {
      await h.launchGen1()
      expect(h.workers.hasMainSpare()).toBe(true)
      // Behind each stop the threaded launch waits for, an ordinary launch runs first.
      evicted.mockImplementation(() => {
        const room = evict()
        if (ordinary.length < 2) {
          ordinary.push(h.workers.settleMainSpare().then(() => h.launchGen1()))
        }
        return room
      })
      const { context } = h.admitGen1({ module: SHARED_MODULE })
      let settled = false
      const launching = Promise.resolve(h.retryingLaunch(context)).finally(() => (settled = true))
      while (!settled) {
        completeTerminatedWorkers(h.createdWorkers)
        await Bun.sleep(0)
      }
      await launching
      await Promise.all(ordinary)
      // It waited once, and the refill it held back has started since.
      expect(evicted).toHaveBeenCalledTimes(1)
      expect(h.workers.hasMainSpare()).toBe(true)
    } finally {
      evicted.mockRestore()
      onLaterMacrotask(() => completeTerminatedWorkers(h.createdWorkers))
      await h.dispose()
    }
  },
  SUBPROCESS_TEST_MS,
)

/** What a page does to an exec's Worker, and when. */
const LOST_WORKER = {
  BEFORE_STOP: "before the old program stops",
  RETIRING: "while the old program retires",
  HELD: "while its Worker is held",
} as const

for (const phase of Object.values(LOST_WORKER)) {
  test(
    `an exec that loses its Worker ${phase} keeps the memory it was promised`,
    async () => {
      let privateRuntime = true
      const h = createInPlaceBrokerHarness({ processesPrivate: () => privateRuntime })
      const expose = async () => {
        privateRuntime = false
        h.images.exposeAllThreadParks()
        h.workers.disableMainSpare()
        for (const worker of nonFirst(h.createdWorkers)) worker.completePhysicalExit()
        await h.workers.settleMainSpare()
      }
      // Another program asks for everything that is free the moment the old Worker is gone. The mock
      // VFS connects at the launch. Production already staged this lane.
      const takeRest = () => {
        const free = h.ledger.snapshot().availableBytes! - MOCK_LANE_BYTES
        return h.reservations.reserveBuffers([{ kind: "fixed-buffer", length: bytes(free) }])
      }
      let rest: ReturnType<typeof takeRest> | undefined
      const { workerExited } = h.pipeReturns
      const exited = spyOn(h.pipeReturns, "workerExited")
      try {
        const { pid, transport1, worker1 } = await h.launchGen1()
        const { transport2, reservation } = h.reserveGen2(pid, transport1)
        const retireGate = Promise.withResolvers<void>()
        if (phase === LOST_WORKER.RETIRING) h.vfsHooks.retireOwnerGate = retireGate.promise
        if (phase === LOST_WORKER.BEFORE_STOP) await expose()
        const stopping = h.images.stopReplacing(
          pid,
          transport1.generation,
          new AbortController().signal,
        )
        await flushMicrotasks()
        if (phase !== LOST_WORKER.BEFORE_STOP) {
          worker1.deliverMessage({
            type: WorkerMessageType.EXEC_UNWOUND,
            generation: transport1.generation,
          })
        }
        await flushMicrotasks()
        if (phase === LOST_WORKER.RETIRING) {
          await expose()
          retireGate.resolve()
        }
        if (phase !== LOST_WORKER.HELD) onLaterMacrotask(() => worker1.completePhysicalExit())
        await stopping
        if (phase === LOST_WORKER.HELD) await expose()
        else rest = takeRest()

        const launching = h.retryingLaunch(h.installGen2(pid, transport2))
        if (phase === LOST_WORKER.HELD) {
          exited.mockImplementation((...args) => {
            workerExited.apply(h.pipeReturns, args)
            rest ??= takeRest()
          })
          worker1.completePhysicalExit()
        }
        await launching
        await reservation.release()
        expect(rest).toBeDefined()
        expect(
          h.createdWorkers.filter((w) => w !== worker1 && w.posted.some(isBootstrapMessage)),
        ).toHaveLength(1)
        // The launch used up what was kept for it. Only the other program holds a promise now.
        expect(
          h.ledger.snapshot().holders.filter(({ label }) => label === "headroom"),
        ).toHaveLength(1)
      } finally {
        rest?.release()
        exited.mockRestore()
        await h.dispose()
      }
    },
    SUBPROCESS_TEST_MS,
  )
}

function nonFirst(workers: readonly ControlledSpareWorker[]): readonly ControlledSpareWorker[] {
  return workers.slice(1)
}
