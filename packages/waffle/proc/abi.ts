import { ArbiterState, readArbiter } from "./directory/arbiter.js"
import { reopenDescriptor } from "../core/fd-reopen.js"
import { createNullDevice } from "../core/devices.js"
import { FIRST_PREOPEN_FD } from "../core/fd-numbering.js"
import {
  atomicsAdd,
  atomicsLoad,
  atomicsNotify,
  BigIntConstructor,
  ErrorConstructor,
  Int32ArrayConstructor,
  isSharedArrayBuffer,
  DataViewConstructor,
  Uint8ArrayConstructor,
  dataViewSetBigInt64,
  dataViewSetInt32,
  dataViewSetUint32,
  objectFreeze,
  typedArrayBuffer,
  typedArrayByteLength,
  typedArrayByteOffset,
  typedArrayLength,
  typedArraySet,
  reflectApply,
  SetConstructor,
} from "./intrinsics.ts"
import {
  executeProcessPollAttempt,
  parsePollSubscriptions,
  registerPollWakes,
  releasePollWakes,
  sameWord,
  sharedPollSource,
  validPollKind,
  type PollCapabilities,
  type PollSubscription,
  type PollWakeContext,
  type PollWakeRegistration,
  type Subscription,
} from "./abi/poll.js"
export type { PollSubscription, PollWakeRegistration }
import { EINTR } from "../core/control/errno.js"
import { MAIN_IMAGE, ParkLaneWord } from "../core/control/park-lane.js"
import { PID_MAX } from "./identity.js"
import { ExecutionUnwind } from "../core/unwind.js"
import { readExecCompletion, waitForExecAccess } from "./exec.js"
import { type ControlCells, controlLoad, controlWait } from "./control.js"
import {
  describeResource,
  type Descriptor,
  type DescriptorTable,
  type Readiness,
  type Stream,
} from "../core/descriptors.js"
import {
  openedDescriptor,
  withDescriptor,
  type OpenedDescriptor,
} from "../core/wasi/descriptor-call.js"
import { transferDirect, transferSelected, type TransferHost } from "./abi/transfer.js"
import { parseSpawnRequestJson } from "./owner/spawn-action-parse.js"
import type { FileSystem } from "../core/filesystem.js"
import { PipeDirection } from "../core/slot-kind.js"
import { PipeController, type PipeEndpoint } from "./pipes.js"
import type { TtyEndpoint } from "./tty/endpoint.js"
import { FORK_LANDING_PENDING } from "./abi/temporary-mask.js"
import { runTtyIoctl, runTtyOpenPeer, runTtyOpenpt, type TtyAbiHost } from "./abi/tty.js"
import {
  installEventFdMaterializers,
  runEventfd,
  runSignalfd,
  runTimerfdCreate,
  runTimerfdGettime,
  runTimerfdSettime,
  type EventAbiHost,
  type EventStreamHost,
} from "./abi/event-streams.js"
import { runEpollCreate1, runEpollCtl, runEpollPwait, type EpollAbiHost } from "./abi/epoll.js"
import { hostErrorErrno } from "./abi/host-error.js"
export { installEventFdMaterializers }
import {
  runGetpgidImport,
  runGetsidImport,
  runKillImport,
  runKillJobImport,
  runRebootImport,
  runSigqueueImport,
  type ProcessControlHost,
} from "./abi/process-control.js"
import {
  runClockNanosleep,
  runItimerGet,
  runItimerSet,
  runTimerCreate,
  runTimerDelete,
  runTimerGetoverrun,
  runTimerGettime,
  runTimerSettime,
  type TimerAbiHost,
  type TimerService,
} from "./abi/timers.js"
import { runPrlimit, type LimitService, type PrlimitHost } from "./abi/prlimit.js"
import type { ClaimedSignalInfo } from "./owner/timer-codec.js"
import type { ThreadSignalWaitClaim } from "./owner/thread-codec.ts"
import { readOutcome } from "./outcome.js"
import { WasiExit } from "../core/wasi.js"
import { microsToNs } from "../core/control/clock-ticks.js"
import type { CpuClock } from "../core/control/cpu-clock.js"
import type { SupportedClock } from "../core/wasi/constants.js"

const UNREGISTERED_JOB_WAIT_MS = 10
/** `children_cpu_time` writes nanoseconds as a u64. */
const CPU_TIME_BYTES = 8
/** The `flags` argument of the job wait import: block, return EAGAIN when empty, or clean up. */
/** How long an exec that was already withdrawn lets a handler wait; it doubles every time. */
const EXEC_PATIENCE_MS = objectFreeze({ FIRST: 10, LAST: 1000 } as const)
const JobWait = objectFreeze({ BLOCK: 0, POLL: 1, CLEANUP: 2 } as const)
import { forgetHandlerError, leftHandler } from "../core/control/handler-error.js"
import { spawnError, startFailureErrno } from "./start-failure.js"
import { describeStartError, diagnosticBytes, errorInstance } from "./start-diagnostic.ts"
import {
  createManagedSignalBackend,
  createSignalHandlers,
  type SignalHandlerBackend,
} from "./abi/signal-handlers.js"
import type { SignalDispatcher } from "./abi/signal-dispatcher.js"
import {
  RestartClass,
  RestartError,
  runInterruptibleImport,
  SignalDispatchKind,
  signalsEndDownload,
} from "../core/control/signal-restart.js"
import {
  claimedSignalPending,
  endRequestPending,
  SignalClaim,
  type SignalTransport,
  type SignalView,
} from "./signals.js"
import {
  ProcessExitKind,
  ProcessWaitStateKind,
  ProcessErrno,
  ProcessError,
  WaitIdOptions,
  checkedKillSignal,
  snapshotLogicalProcessIdentity,
  type LogicalProcessIdentity,
  type ProcessExit,
  type ProcessWaitResult,
  type SpawnRequest,
  type ExecRequest,
  type WaitIdResult,
} from "./types.js"
import { runWaitIdImport } from "./abi/waitid.js"

/** One outstanding owner spawn. */
export interface OwnerSpawnTicket {
  /** The child pid once the owner answered; throws its refusal, or EIO once the owner faulted. */
  poll(): number | undefined
  /** Withdraw a request the owner has not claimed; returns true when cancellation won. */
  cancel(): boolean
}

/** Synchronous control plane. Implementations reserve/retain before returning from spawn;
 * module loading and guest startup happen elsewhere, never on this import's stack. */
export interface ExecAccessTicket {
  /** Returns the signed WASI result once `DONE`, or `undefined` while still pending. */
  poll(): number | undefined
  /**
   * Atomically cancels a pending query and detaches its unsettled cell.
   * If a result already raced to `DONE`, returns that result instead.
   */
  cancel(): number | undefined
}

export interface ProcessService extends TimerService, LimitService {
  /** Directory services notify signals and cleanup-confirmed child/job readiness here. */
  readonly wake?: Int32Array
  cwd(pid: number): string
  /**
   * A spawn served by the process owner, the only spawn path: publish the request and return its
   * ticket. The caller waits on its process wake, so a fatal signal stops the wait at once.
   * `ProcessABIOptions.requestSpawn` overrides it. With neither, the guest's spawn returns ENOSYS.
   */
  requestSpawn?(parentPid: number, request: SpawnRequest): OwnerSpawnTicket
  /**
   * Publish an exec. `threadCpuMicros` is the calling thread's time, which the new program's main
   * thread inherits only if this exec wins the process.
   */
  exec?(pid: number, request: ExecRequest, threadCpuMicros: number): SharedArrayBuffer
  /**
   * Withdraw an exec the page has not claimed. True if it did: its completion still follows, and the
   * page keeps its download until the next exec or `abandonExec`.
   */
  withdrawExec?(completion: SharedArrayBuffer): boolean
  abandonExec?(): void
  /** Consume one safely exited child (or, with flags, a pending stop/continue event); null if pending. */
  wait?(parentPid: number, pid: number): ProcessExit | null
  wait?(parentPid: number, pid: number, flags: number): ProcessWaitResult | null
  /** Canonical POSIX `waitid` selector/options query; returns null when blocking caller should park. */
  waitid(parentPid: number, idtype: number, id: number, options: number): WaitIdResult | null
  /** Release an owner-tracked `observeStart: true` startup receipt; idempotent if absent. */
  releaseStartStatus?(parentPid: number, pid: number): number
  registerWaitWake?(parentPid: number, wake: Int32Array): () => void
  /** Observe child readiness without consuming its status or capacity. */
  childExited(parentPid: number, pid: number): boolean
  childStopped?(parentPid: number, pid: number): boolean
  childContinued?(parentPid: number, pid: number): boolean
  /** Disposition writes return zero. A member query returns the representable leader class. */
  signalDisposition?(pid: number, signal: number, mode: number): number
  signalMask?(pid: number, how: number, set?: bigint): bigint
  /**
   * Owner-serialized claim of a queued signal's siginfo; on a secondary, of the signal its hint
   * names, from its own set or from the process.
   */
  claimQueuedSignal?(pid: number, signo: number, allowBlocked?: boolean): ClaimedSignalInfo | null
  /** Owner-serialized `signalfd` claim dequeuing ordinary + POSIX timer signals for `ofdId`. */
  claimSignalfd?(ofdId: bigint, maxRecords: number): Uint8Array
  startStatus(parentPid: number, pid: number): number
  spawnDiagnostic?(parentPid: number, pid: number): string | null
  registerChildStartWake?(parentPid: number, pid: number, wake: Int32Array): () => void
  waitJob(callerPid: number, job: number): ProcessExit | null
  jobEmpty(callerPid: number, job: number): boolean
  jobCleanupReady(callerPid: number, job: number): boolean
  registerJobWake?(callerPid: number, job: number, wake: Int32Array): () => void
  registerJobCleanupWake?(callerPid: number, job: number, wake: Int32Array): () => void
  kill(pid: number, signal: number): void
  /** `kill` with a value the process owner queues beside the pending signal (`SI_QUEUE`). */
  sigqueue?(pid: number, signal: number, value: number): void
  killJob(job: number, signal: number): void
  jobOf(pid: number): number
  /**
   * The caller image's public task ID for local thread `selector` in its current thread set, or
   * a negated errno. Without it, `thread_id_of` returns ENOSYS.
   */
  threadIdOf?(selector: number): number
  /**
   * `thread_kill`: send `signal` to local thread `selector` of the caller's process (`tgkill`),
   * returning 0 or a negated errno. Without it, `thread_kill` returns ENOSYS.
   */
  threadKill?(selector: number, signal: number): number
  /**
   * `thread_exit`: the calling secondary announces its exit before libc wakes a joiner, returning
   * 0 or a negated errno. Without it, `thread_exit` returns ENOSYS.
   */
  threadExit?(): number
  /** A secondary's `signal_pending`: (its set ∪ the process's pending) ∩ its mask. */
  threadSignalPending?(): bigint
  /** A secondary's `sigtimedwait` claim: the lowest of `set` pending on it, then on the process. */
  threadSignalWait?(set: bigint): ThreadSignalWaitClaim | undefined
  defaultSignal(pid: number, signal: number): void
  /** Live logical parent PID read directly from the directory row (reflects orphan reparenting). */
  parentProcessId?(): number
  /** True when the caller is running in a booted OS process tree (`BOOT_REAPER_PID !== 0`). */
  isBooted?(): boolean
  /** OS power action (`runtime_proc.reboot`); returns 0 or negated WASI errno. */
  reboot?(cmd: number): number
  /** Privileged local services check guest authority; broker clients are already caller-bound. */
  canSignal?(callerPid: number, targetPid: number): boolean
  canProbe?(callerPid: number, targetPid: number): boolean
  canSignalJob?(callerPid: number, job: number): boolean
  canProbeJob?(callerPid: number, job: number): boolean
  canSignalProcess?(callerPid: number, processId: number): boolean
  /** POSIX groups and sessions; mutations are serialized on the process owner. */
  setpgid?(callerPid: number, pid: number, pgid: number): number
  setsid?(callerPid: number): number
  getpgid?(callerPid: number, pid: number): number
  getsid?(callerPid: number, pid: number): number
  killGroup?(callerPid: number, pgid: number, signal: number): number
  /** Owner-backed TTY open operations. */
  ttyOpenpt?(callerPid: number, flags: number): TtyEndpoint
  ttyOpenPeer?(callerPid: number, masterEndpointId: number, flags: number): TtyEndpoint
  /** Worker-transport synchronous executable admission query. */
  requestExecAccess?(pid: number, path: string, cwd: string): ExecAccessTicket
  /** In-process synchronous executable admission query (non-VFS standalone registries). */
  execAccessSync?(pid: number, path: string, cwd: string): number
  filesystemReady?(pid: number, request: number): boolean
  registerRevocation?(pid: number, hook: () => void): () => void
}

interface NonblockingFileSystem extends FileSystem {
  readonly signal?: Int32Array
  readonly directDisabled?: boolean
  tryRead?(handle: number, chunks: readonly Uint8Array[], offset?: number): number
  tryWrite?(handle: number, chunks: readonly Uint8Array[], offset?: number): number
  tryAppend?(
    handle: number,
    chunks: readonly Uint8Array[],
  ): { written: number; offset: number } | number
  ioReadiness?(handle: number, writing: boolean): Readiness
  ioPending?(handle: number, writing: boolean): boolean
  readiness?(request: number): { ready: boolean } | undefined
}
/** Publishes one spawn on the caller's process owner and returns its ticket. */
export type OwnerSpawnRequester = (parentPid: number, request: SpawnRequest) => OwnerSpawnTicket
/** The service's own process owner, or none when the service has no `requestSpawn`. */
function serviceSpawnRequester(service: ProcessService): OwnerSpawnRequester | undefined {
  if (!service.requestSpawn) return undefined
  return (parentPid, request) => service.requestSpawn!(parentPid, request)
}

export interface ProcessChildMode {
  readonly childPid: number
  readonly parentLogicalPid: number
  readonly exec: (request: ExecRequest) => number
}

/** A shared secondary installs its imports before the owner grants its start. */
export class SecondaryTask {
  #id = MAIN_IMAGE

  constructor(private readonly executionId: number) {}

  /** Only the launcher calls this, after checking the grant and the image epoch. */
  bind(lane: SharedArrayBuffer): void {
    if (this.#id !== MAIN_IMAGE) throw new ErrorConstructor("secondary task already bound")
    const id = atomicsLoad(new Int32ArrayConstructor(lane), ParkLaneWord.SECONDARY_TASK)
    // The same monotonic allocator issued the row's execution ID before this task.
    if (id <= this.executionId || id >= PID_MAX)
      throw new ErrorConstructor("invalid secondary task ID")
    this.#id = id
  }

  get id(): number {
    if (this.#id === MAIN_IMAGE) throw new ErrorConstructor("secondary task has no start grant")
    return this.#id
  }
}

export interface ProcessABIOptions {
  readonly reopenRoot?: () => Descriptor | undefined
  processIdentity: LogicalProcessIdentity
  /** Optional zero-service live parent PID reader for booted OS processes (orphan reparenting). */
  readParentPid?: () => number
  /** Only shared secondaries need a separate task. Each row's main image uses pid. */
  secondaryTask?: SecondaryTask
  memory: WebAssembly.Memory | (() => WebAssembly.Memory)
  descriptors: DescriptorTable
  fs: FileSystem
  pid: number
  service: ProcessService
  /**
   * Serves this guest's spawns. Defaults to the service's process owner (`service.requestSpawn`),
   * resolved once at the first spawn; a test may pass an owner of its own. With neither, spawn
   * returns ENOSYS.
   */
  requestSpawn?: OwnerSpawnRequester
  signals: SignalTransport
  /** Optional mutable per-image signal view; defaults to wrapping `signals`. */
  signalView?: SignalView
  pipeCapacity?: number
  /** Workers inject broker-owned endpoints; the default is an in-process controller. */
  createPipe?(): readonly [Stream, Stream]
  /** Optional direct TTY open overrides (e.g. for in-process unit tests). */
  ttyOpenpt?(flags: number): TtyEndpoint
  ttyOpenPeer?(master: TtyEndpoint, flags: number): TtyEndpoint
  /** One shared readiness sequence. Publishers increment and notify after publishing state. */
  wake?: Int32Array
  /** Per-thread park word woken by signals, sockets, VFS, TTY, and owner replies/loss. */
  park?: Int32Array
  /** Synchronous wait hook, primarily for embedders and deterministic tests. poll and blocking wait_job call it. */
  wait?(milliseconds: number, word: ControlCells, expected: number): void
  /** Fatal-only wait hook (never parks on job stop); used while waiting for committed exec replacement or owner spawn. */
  waitFatal?(milliseconds: number, word: ControlCells, expected: number): void
  now?(): number
  /** Optional deterministic nanosecond clock override for `clock_nanosleep` unit tests. */
  nowNs?(clockId: SupportedClock): bigint
  /** Poll kind 7: a memory group FUTEX watch by id. Undefined for an unknown watch. */
  futexReady?(id: number): boolean | undefined
  /** Returns true when this image is job-stopped; used to cancel unclaimed spawns before parking. */
  isJobStopped?(): boolean
  /** Park while this logical process is job-stopped; never called while holding owner lanes. */
  parkIfStopped?(): void
  /** Which pending signals this image takes; its process's main image by default. */
  signalClaim?: SignalClaim
  /** Per-image signal dispatcher for interruptible blocking imports and synchronous dispatch. */
  signalDispatcher?: SignalDispatcher
  /** Canonical `SIGPIPE` publisher invoked on broken pipe/socket writes returning `-EPIPE`. */
  raiseSigpipe?(): void
  /** This image's CPU clocks, once it runs. */
  cpuClock?(): CpuClock | undefined
  /** Optional worker liveness check wrapped around canonical signal handlers. */
  checkActive?(): void
}

/** Explicit default-action unwind; an unrelated WASM trap must never be treated as a signal. */
export class ProcessSignalExit extends ExecutionUnwind {
  override readonly name = "ProcessSignalExit"
  readonly status: number
  constructor(readonly signal: number) {
    super(`default action for signal ${signal}`)
    this.status = 128 + signal
  }
}

const READ = 1n << 1n,
  FDSTAT_SET_FLAGS = 1n << 3n,
  WRITE = 1n << 6n,
  FILESTAT_GET = 1n << 21n,
  POLL = 1n << 27n
/** runtime_proc descriptor flag bits: close-on-exec (pipe2, fd_dup) and exact target (fd_dup). */
const DESCRIPTOR_CLOEXEC = 1,
  DUP_EXACT = 2
const FAULT = 21,
  NOSYS = 52,
  NOTCAPABLE = 76
// A leading BOM is a filename character, not a byte-order marker to strip.
const pathDecode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const clock = performance.now.bind(performance)
const { min, max } = Math

/** Guest adapter for the runtime_proc WASM namespace. Only poll, blocking wait_job, and
 * bounded regular-file RPCs on direct-disabled backends wait. FileSystem supplies immediate
 * nonblocking I/O whenever direct shared-memory access is enabled; streams with potentially
 * blocking read/write must expose tryRead/tryWrite. */
export class ProcessABI {
  readonly imports: Readonly<Record<string, (...args: number[]) => number>>
  readonly signalView: SignalView
  readonly signalBackend: SignalHandlerBackend
  private readonly now: () => number
  private readonly signalClaim: SignalClaim
  /** Lazy because the service must not be touched until the first spawn; null means no owner. */
  private spawnOwner: OwnerSpawnRequester | null | undefined
  private readonly processIdentity: LogicalProcessIdentity
  private childMode: ProcessChildMode | undefined
  private landingPending = false
  constructor(private readonly options: ProcessABIOptions) {
    if (
      options.wake &&
      (!isSharedArrayBuffer(typedArrayBuffer(options.wake)) || typedArrayLength(options.wake) !== 1)
    ) {
      throw new TypeError("poll wake must be one shared int32")
    }
    if (
      options.park &&
      (!isSharedArrayBuffer(typedArrayBuffer(options.park)) || typedArrayLength(options.park) !== 1)
    ) {
      throw new TypeError("thread park must be one shared int32")
    }
    this.now = options.now ?? clock
    this.signalClaim = options.signalClaim ?? SignalClaim.MAIN
    this.signalView = options.signalView ?? {
      get physicalOutcome() {
        return options.signals.outcome
      },
      get physicalInterrupt() {
        return options.signals.interrupt
      },
      signals: options.signals,
      spawnDiagnostic: "",
    }
    const processIdentity = snapshotLogicalProcessIdentity(options.processIdentity)
    const { pid: executionId, secondaryTask } = options
    this.processIdentity = processIdentity
    this.signalBackend = createManagedSignalBackend({
      service: options.service,
      pid: options.pid,
      signalView: this.signalView,
      signals: options.signals,
      dispatcher: options.signalDispatcher,
      park: options.park,
      wake: options.wake,
      wait: options.wait,
      nowNs: options.nowNs,
      signalClaim: this.signalClaim,
      inChildMode: () => this.childMode !== undefined,
      hasPendingLanding: () => this.landingPending,
      assertNotLanding: () => this.assertNotLanding(),
      checkActive: () => options.checkActive?.(),
      checkFatal: () => this.checkFatal(),
      parkIfStopped: options.parkIfStopped,
      afterJobControlAction: () => this.afterJobControlAction(),
      notifyLocalWake: () => this.notifyLocalWake(),
      notifySignalPublished: (sig) => {
        options.fs.events?.epollNotifySignal(sig)
      },
      view: (ptr, length) => this.view(ptr, length),
      runResult: (op) => this.result(op),
      exitWasi: (status) => {
        throw new WasiExit(status)
      },
      exitSignal: (sig) => {
        throw new ProcessSignalExit(sig)
      },
    })
    const signalImports = createSignalHandlers(() => this.signalBackend)
    installEventFdMaterializers(options.descriptors, () => this.eventStreamHost())
    this.imports = objectFreeze({
      getpid: () => {
        this.assertNotLanding()
        return this.childMode ? this.childMode.childPid : options.pid
      },
      process_id: () => {
        this.assertNotLanding()
        return this.childMode ? this.childMode.childPid : processIdentity.pid
      },
      thread_id: () => {
        this.assertNotLanding()
        if (this.childMode) return this.childMode.childPid
        return secondaryTask ? secondaryTask.id : executionId
      },
      // A borrowed fork child has no thread set of its own and never resolves the parent's.
      thread_id_of: (selector) =>
        this.result(() => {
          if (this.childMode || !options.service.threadIdOf) return -NOSYS
          return options.service.threadIdOf(selector!)
        }),
      // Never dispatches on return: a signal sent to the caller itself waits for the next
      // dispatch point, as libc's signal-critical `pthread_kill` section expects.
      thread_kill: (selector, signal) =>
        this.result(() => {
          if (this.childMode || !options.service.threadKill) return -NOSYS
          const result = options.service.threadKill(selector!, signal!)
          this.afterJobControlAction()
          return result
        }),
      // The caller holds libc's thread list lock and runs no handler before it returns.
      thread_exit: () =>
        this.result(() => {
          if (this.childMode || !options.service.threadExit) return -NOSYS
          // A joiner reads the process's time next, and a reply that is already there ends no stretch.
          options.cpuClock?.()?.settle()
          return options.service.threadExit()
        }),
      parent_process_id: () => {
        this.assertNotLanding()
        if (this.childMode) return this.childMode.parentLogicalPid
        return options.readParentPid ? options.readParentPid() : processIdentity.parentPid
      },
      exec_access: (ptr, length, cwdPtr, cwdLength) =>
        this.result(() =>
          this.childMode ? -NOSYS : this.execAccess(ptr!, length!, cwdPtr!, cwdLength!),
        ),
      spawn: (ptr, length) =>
        this.result(() => (this.childMode ? -NOSYS : this.spawn(ptr!, length!))),
      spawn_error: (pid, ptr, capacity) =>
        this.result(() => this.spawnDiagnostic(pid!, ptr!, capacity!)),
      exec: (ptr, length) => this.result(() => this.exec(ptr!, length!)),
      job_of: (pid) =>
        this.result(() =>
          this.childMode
            ? -ProcessErrno.CHILD
            : options.service.jobOf(pid === 0 ? options.pid : pid!),
        ),
      pipe: (ptr) => this.result(() => this.pipe(ptr!, 0)),
      pipe2: (ptr, flags) => this.result(() => this.pipe(ptr!, flags!)),
      tty_openpt: (flags, outFd) => this.result(() => this.ttyOpenpt(flags!, outFd!)),
      tty_open_peer: (masterFd, flags, outFd) =>
        this.result(() => this.ttyOpenPeer(masterFd!, flags!, outFd!)),
      tty_ioctl: (fd, request, argPtr) =>
        this.result(() =>
          runInterruptibleImport(
            options.signalDispatcher,
            () => {
              const res = this.ttyIoctl(fd!, request!, argPtr!)
              if (res === -EINTR && this.pending()) {
                throw new RestartError(RestartClass.SYS)
              }
              return res
            },
            () => -EINTR,
          ),
        ),
      dup: (fd) => this.result(() => options.descriptors.dup(fd! >>> 0)),
      fd_dup: (fd, target, flags) => this.result(() => this.fdDup(fd!, target!, flags!)),
      fd_cloexec: (fd, mode) => this.result(() => this.fdCloexec(fd!, mode!)),
      fill_stdio: (fd) => this.result(() => this.fillStdio(fd! >>> 0)),
      fd_kind: (fd) => {
        this.assertNotLanding()
        return options.descriptors.kind(fd! >>> 0)
      },
      fd_reopen: (
        fd: number,
        oflags: number,
        fdflags: number,
        base: bigint | number,
        out: number,
      ) => {
        const result = this.result(() => this.reopen(fd, oflags, fdflags, BigInt(base), out))
        return result < 0 ? -result : 0
      },
      read: (fd, ptr, length) => this.result(() => this.interruptibleIo(false, fd!, ptr!, length!)),
      write: (fd, ptr, length) => this.result(() => this.interruptibleIo(true, fd!, ptr!, length!)),
      waitid: (idtype, id, waitOptions, outPtr) =>
        this.result(() =>
          this.childMode ? -ProcessErrno.CHILD : this.waitId(idtype!, id!, waitOptions!, outPtr!),
        ),
      wait_job: (job, flags, ptr) =>
        this.result(() =>
          this.childMode ? -ProcessErrno.CHILD : this.waitJob(job!, flags!, ptr!),
        ),
      children_cpu_time: (out) => {
        const result = this.result(() => this.childrenCpuTime(out!))
        return result < 0 ? -result : 0
      },
      kill: (pid, signal) => this.result(() => this.killImport(pid!, signal!)),
      sigqueue: (pid, signal, value) =>
        this.result(() => this.sigqueueImport(pid!, signal!, value!)),
      kill_job: (job, signal) => this.result(() => this.killJobImport(job!, signal!)),
      setpgid: (pid, pgid) =>
        this.result(() =>
          this.childMode ? -NOSYS : (options.service.setpgid?.(options.pid, pid!, pgid!) ?? -NOSYS),
        ),
      setsid: () =>
        this.result(() =>
          this.childMode ? -NOSYS : (options.service.setsid?.(options.pid) ?? -NOSYS),
        ),
      getpgid: (pid) => this.result(() => this.getpgidImport(pid!)),
      getsid: (pid) => this.result(() => this.getsidImport(pid!)),
      kill_group: (pgid, signal) =>
        this.result(() => {
          if (this.childMode) return -ProcessErrno.PERM
          if (!options.service.killGroup) return -NOSYS
          const res = options.service.killGroup(options.pid, pgid!, checkedKillSignal(signal!))
          this.afterJobControlAction()
          if (!this.landingPending && this.pending()) {
            options.signalDispatcher?.dispatchPendingSignals()
          }
          return res
        }),
      probe_process: (pid) =>
        this.result(() => {
          if (this.childMode) return -ProcessErrno.CHILD
          if (!options.service.canSignalProcess) return -NOSYS
          return options.service.canSignalProcess(options.pid, pid!) ? 0 : -ProcessErrno.PERM
        }),
      start_status: (pid) =>
        this.result(() =>
          this.childMode ? -ProcessErrno.CHILD : options.service.startStatus(options.pid, pid!),
        ),
      release_start_status: (pid) =>
        this.result(() =>
          this.childMode
            ? -ProcessErrno.CHILD
            : (options.service.releaseStartStatus?.(options.pid, pid!) ?? 0),
        ),
      poll: (ptr, count, timeout, out) =>
        this.result(() => this.poll(ptr!, count!, timeout!, out!)),
      prlimit: (pid, resource, newPtr, oldPtr) =>
        this.result(() => runPrlimit(this.prlimitHost(), pid!, resource!, newPtr!, oldPtr!)),
      itimer_get: (which, outPtr) =>
        this.result(() => runItimerGet(this.timerHost(), which!, outPtr!)),
      itimer_set: (which, newPtr, oldPtr) =>
        this.result(() => runItimerSet(this.timerHost(), which!, newPtr!, oldPtr!)),
      timer_create: (clockId, notify, signo, sivalLo, sivalHi, outIdPtr) =>
        this.result(() =>
          runTimerCreate(
            this.timerHost(),
            clockId!,
            notify!,
            signo!,
            sivalLo!,
            sivalHi!,
            outIdPtr!,
          ),
        ),
      timer_settime: (timerId, flags, newPtr, oldPtr) =>
        this.result(() => runTimerSettime(this.timerHost(), timerId!, flags!, newPtr!, oldPtr!)),
      timer_gettime: (timerId, outPtr) =>
        this.result(() => runTimerGettime(this.timerHost(), timerId!, outPtr!)),
      timer_getoverrun: (timerId) =>
        this.result(() => runTimerGetoverrun(this.timerHost(), timerId!)),
      timer_delete: (timerId) => this.result(() => runTimerDelete(this.timerHost(), timerId!)),
      clock_nanosleep: (clockId, flags, reqPtr, remPtr) =>
        this.result(() => runClockNanosleep(this.timerHost(), clockId!, flags!, reqPtr!, remPtr!)),
      reboot: (cmd) => this.result(() => this.rebootImport(cmd!)),
      eventfd: (initval, flags) =>
        this.result(() => runEventfd(() => this.eventHost(), initval!, flags!)),
      timerfd_create: (clockId, flags) =>
        this.result(() => runTimerfdCreate(() => this.eventHost(), clockId!, flags!)),
      timerfd_settime: (fd, flags, newPtr, oldPtr) =>
        this.result(() => runTimerfdSettime(() => this.eventHost(), fd!, flags!, newPtr!, oldPtr!)),
      timerfd_gettime: (fd, currPtr) =>
        this.result(() => runTimerfdGettime(() => this.eventHost(), fd!, currPtr!)),
      signalfd: (fd, maskPtr, flags) =>
        this.result(() => runSignalfd(() => this.eventHost(), fd!, maskPtr!, flags!)),
      epoll_create1: (flags) => this.result(() => runEpollCreate1(() => this.epollHost(), flags!)),
      epoll_ctl: (epfd, op, targetFd, eventPtr) =>
        this.result(() => runEpollCtl(() => this.epollHost(), epfd!, op!, targetFd!, eventPtr!)),
      epoll_pwait: (
        epfd: number,
        eventsPtr: number,
        maxevents: number,
        timeoutNs: bigint | number,
        sigmaskPtr: number,
        outCountPtr: number,
      ) =>
        this.result(() =>
          runEpollPwait(
            () => this.epollHost(),
            epfd,
            eventsPtr,
            maxevents,
            BigIntConstructor(timeoutNs),
            sigmaskPtr,
            outCountPtr,
          ),
        ),
      ...signalImports,
    })
  }

  /** Event-FD stream host shared by materialized descriptors and event-FD ABI imports. */
  eventStreamHost(): EventStreamHost {
    return {
      fs: this.options.fs,
      descriptors: this.options.descriptors,
      ...(this.options.service.claimSignalfd
        ? {
            claimSignalfd: (ofdId: bigint, maxRecords: number) =>
              this.options.service.claimSignalfd!(ofdId, maxRecords),
          }
        : {}),
      signalView: this.signalView,
      signalClaim: this.signalClaim,
      wake: this.options.wake,
      park: this.options.park,
      wait: this.options.wait,
      checkFatal: () => this.checkFatal(),
      parkIfStopped: this.options.parkIfStopped,
      checkActive: this.options.checkActive,
      inChildMode: () => this.childMode !== undefined,
    }
  }

  private eventHost(): EventAbiHost {
    return {
      ...this.eventStreamHost(),
      view: (ptr, length) => this.view(ptr, length),
    }
  }
  private epollHost(): EpollAbiHost {
    return {
      ...this.eventHost(),
      span: (ptr, length) => this.span(ptr, length),
      signalBackend: this.signalBackend,
      hasPendingLanding: () => this.landingPending,
      nowNs: this.options.nowNs,
    }
  }
  /** Enter Phase 1 fork child mode on this ABI instance. */
  enterChildMode(mode: ProcessChildMode): void {
    this.childMode = mode
    this.landingPending = false
  }
  /** Latch pending fork landing: only fork_restore and bounded __waffle_fatal checkpoints may run until `exitChildMode()`. */
  markLandingPending(): void {
    this.landingPending = true
  }
  /** Exit Phase 1 fork child mode and clear any pending landing latch. */
  exitChildMode(): void {
    this.childMode = undefined
    this.landingPending = false
  }
  get inChildMode(): boolean {
    return this.childMode !== undefined
  }
  get isLandingPending(): boolean {
    return this.landingPending
  }
  private assertNotLanding(): void {
    if (this.landingPending) {
      throw new ErrorConstructor(
        "pending fork landing: only fork_restore and bounded __waffle_fatal checkpoints are permitted",
      )
    }
  }
  private controlHost(): ProcessControlHost {
    return {
      pid: this.options.pid,
      service: this.options.service,
      childMode: this.childMode,
      signalBackend: this.signalBackend,
      landingPending: this.landingPending,
      pending: () => this.pending(),
      afterJobControlAction: () => this.afterJobControlAction(),
      dispatchPendingSignals: () => this.options.signalDispatcher?.dispatchPendingSignals(),
    }
  }
  private rebootImport(cmd: number): number {
    return runRebootImport(this.controlHost(), cmd)
  }
  private killImport(pid: number, signal: number): number {
    return runKillImport(this.controlHost(), pid, signal)
  }
  private sigqueueImport(pid: number, signal: number, value: number): number {
    return runSigqueueImport(this.controlHost(), pid, signal, value)
  }
  private killJobImport(job: number, signal: number): number {
    return runKillJobImport(this.controlHost(), job, signal)
  }
  private getpgidImport(pid: number): number {
    return runGetpgidImport(this.controlHost(), pid)
  }
  private getsidImport(pid: number): number {
    return runGetsidImport(this.controlHost(), pid)
  }
  private spawnDiagnostic(pid: number, ptr: number, capacity: number): number {
    if (
      !Number.isInteger(pid) ||
      pid < 0 ||
      pid > 0x7fffffff ||
      !Number.isInteger(ptr) ||
      ptr < -0x80000000 ||
      ptr > 0xffffffff ||
      !Number.isInteger(capacity) ||
      capacity < -0x80000000 ||
      capacity > 0xffffffff
    )
      return -ProcessErrno.INVAL
    if (this.childMode && pid !== 0) return -ProcessErrno.CHILD
    this.options.service.cwd(this.options.pid)
    const output = this.span(ptr, capacity)
    const text =
      pid === 0
        ? this.signalView.spawnDiagnostic
        : this.options.service.spawnDiagnostic?.(this.options.pid, pid)
    if (text === undefined) return -NOSYS
    if (text === null) return -ProcessErrno.AGAIN
    const bytes = diagnosticBytes(text),
      length = typedArrayLength(bytes)
    this.options.service.cwd(this.options.pid)
    if (pid !== 0) this.options.service.spawnDiagnostic?.(this.options.pid, pid)
    if (length <= capacity >>> 0) typedArraySet(output, bytes)
    return length
  }
  private reopen(fd: number, oflags: number, fdflags: number, base: bigint, out: number): number {
    const view = this.view(out, 4)
    const result = reopenDescriptor(
      this.options.descriptors,
      this.options.fs,
      fd >>> 0,
      oflags,
      fdflags,
      base,
      0n,
      false,
      false,
      this.options.reopenRoot,
    )
    if (result < 0) return result
    view.setUint32(0, result, true)
    return 0
  }
  private result(operation: () => number): number {
    this.assertNotLanding()
    forgetHandlerError()
    try {
      return operation()
    } catch (error) {
      const errno = hostErrorErrno(error)
      if (errno === undefined) throw error
      return -errno
    }
  }
  private memory(): WebAssembly.Memory {
    return typeof this.options.memory === "function" ? this.options.memory() : this.options.memory
  }
  private span(ptr: number, length: number): Uint8Array {
    ptr >>>= 0
    length >>>= 0
    const memory = this.memory()
    if (length > memory.buffer.byteLength - ptr)
      throw new ProcessError(FAULT, "guest memory out of bounds")
    return new Uint8ArrayConstructor(memory.buffer, ptr, length)
  }
  private view(ptr: number, length: number): DataView {
    const bytes = this.span(ptr, length)
    return new DataViewConstructor(
      typedArrayBuffer(bytes),
      typedArrayByteOffset(bytes),
      typedArrayByteLength(bytes),
    )
  }
  private decodeAccessString(ptr: number, length: number, allowEmpty: boolean): string {
    const bytes = new Uint8ArrayConstructor(this.span(ptr, length))
    let text: string
    try {
      text = pathDecode.decode(bytes)
    } catch {
      throw new ProcessError(ProcessErrno.INVAL, "invalid path encoding")
    }
    if ((!allowEmpty && !text) || text.includes("\0")) {
      throw new ProcessError(ProcessErrno.INVAL, "invalid path")
    }
    return text
  }
  private execAccess(ptr: number, length: number, cwdPtr: number, cwdLength: number): number {
    const path = this.decodeAccessString(ptr, length, false)
    const cwd = this.decodeAccessString(cwdPtr, cwdLength, true)
    if (cwd !== "" && !cwd.startsWith("/")) return -ProcessErrno.INVAL
    const service = this.options.service
    if (service.execAccessSync) {
      return service.execAccessSync(this.options.pid, path, cwd)
    }
    if (!service.requestExecAccess) return -ProcessErrno.NOTSUP
    const wake = this.options.wake
    if (!wake) return -ProcessErrno.NOTSUP
    const dispatcher = this.options.signalDispatcher
    const result = waitForExecAccess(wake, {
      submit: () => service.requestExecAccess!(this.options.pid, path, cwd),
      ...(service.registerRevocation
        ? { registerRevocation: (hook) => service.registerRevocation!(this.options.pid, hook) }
        : {}),
      checkFatal: () => this.checkFatal(),
      afterJobControlAction: () => this.afterJobControlAction(),
      interrupted: () => this.pending() && signalsEndDownload(dispatcher),
      wait: this.options.wait,
    })
    dispatcher?.dispatchAfterEffect()
    return result
  }
  private spawnRequest(ptr: number, length: number, replacing = false): SpawnRequest {
    // Guest memory may be resizable; TextDecoder's WebIDL input requires a fixed buffer.
    const bytes = new Uint8ArrayConstructor(this.span(ptr, length))
    return parseSpawnRequestJson(bytes, this.options.descriptors, replacing)
  }
  /**
   * A handled signal or a job stop withdraws the request while the old image can still run on, since
   * a handler may change what the request copied. The page keeps the download for the next request.
   */
  private exec(ptr: number, length: number): number {
    // A handler still due runs before the request is read. The new image has none, so there the
    // signal would end the process.
    if (this.pending()) this.options.signalDispatcher?.dispatchPendingSignals()
    let withdrawn = false
    let patience = 0
    try {
      for (;;) {
        const result = this.requestExec(ptr, length, patience)
        if (result !== undefined) return result
        withdrawn = true
        patience = min(max(patience * 2, EXEC_PATIENCE_MS.FIRST), EXEC_PATIENCE_MS.LAST)
        this.afterJobControlAction()
        if (this.execInterrupted() && signalsEndDownload(this.options.signalDispatcher))
          return -EINTR
      }
    } finally {
      if (withdrawn) this.options.service.abandonExec?.()
    }
  }
  /** Undefined: it was withdrawn, and the page has rolled it back. */
  private requestExec(ptr: number, length: number, patience: number): number | undefined {
    // A handler that ends a fork child has already committed its exit, so nothing is left to replace.
    if (this.landingPending) return FORK_LANDING_PENDING
    this.signalView.spawnDiagnostic = ""
    try {
      if (
        !Number.isInteger(ptr) ||
        !Number.isInteger(length) ||
        ptr < -0x80000000 ||
        ptr > 0xffffffff ||
        length < -0x80000000 ||
        length > 0xffffffff
      )
        throw new ProcessError(ProcessErrno.INVAL, "exec arguments must be i32 values")
      const parsed = this.spawnRequest(ptr, length, true)
      const request: ExecRequest = {
        executable: parsed.executable,
        argv: parsed.argv,
        env: parsed.env,
        cwd: parsed.cwd,
        fds: parsed.fds,
        ...(parsed.exactDescriptors === undefined
          ? {}
          : { exactDescriptors: parsed.exactDescriptors }),
      }
      if (this.childMode) return this.childMode.exec(request)
      if (!this.options.service.exec)
        throw new ProcessError(NOSYS, "process service has no exec capability")
      const wake = this.options.wake
      if (!wake || !this.options.service.registerRevocation)
        throw new ProcessError(
          ProcessErrno.NOTSUP,
          "exec requires a process wake and revocation registration",
        )
      const unregister = this.options.service.registerRevocation(this.options.pid, () => {
        atomicsAdd(wake, 0, 1)
        atomicsNotify(wake, 0)
      })
      try {
        const threadCpuMicros = this.options.cpuClock?.()?.threadTime() ?? 0
        const completion = this.options.service.exec(this.options.pid, request, threadCpuMicros)
        return this.waitExec(completion, wake, patience)
      } finally {
        unregister()
      }
    } catch (error) {
      // A hostile throw must reach the exec diagnostic, so the check cannot trap.
      if (errorInstance(error, ExecutionUnwind)) throw error
      this.checkFatal()
      // A sibling can win while this caller prepares its bindings, before the page
      // even sees a notice. The losing caller still cannot return to the old image.
      const arbiter = this.signalView.signals.arbiter
      if (arbiter && this.options.wake && readArbiter(arbiter).kind !== ArbiterState.RUNNING)
        return this.waitExec(undefined, this.options.wake)
      this.signalView.spawnDiagnostic = describeStartError(error)
      throw spawnError(error)
    }
  }
  private resolveSpawnOwner(): OwnerSpawnRequester | null {
    if (this.spawnOwner !== undefined) return this.spawnOwner
    this.spawnOwner =
      this.options.requestSpawn ?? serviceSpawnRequester(this.options.service) ?? null
    return this.spawnOwner
  }
  private spawn(ptr: number, length: number): number {
    this.signalView.spawnDiagnostic = ""
    try {
      // A missing facility is reported before the request is read, as Linux reports ENOSYS.
      const owner = this.resolveSpawnOwner()
      if (!owner) throw new ProcessError(NOSYS, "spawn requires a process owner")
      const request = this.spawnRequest(ptr, length)
      const result = this.ownerSpawn(owner, request)
      this.options.signalDispatcher?.dispatchAfterEffect()
      this.signalView.spawnDiagnostic = ""
      return result
    } catch (error) {
      // spawnError rethrows an unwind or what left a handler; it reads hostile throws without trapping.
      const normalized = spawnError(error)
      const diagnostic = describeStartError(error)
      this.options.signalDispatcher?.dispatchAfterEffect()
      this.signalView.spawnDiagnostic = diagnostic
      throw normalized
    }
  }
  /** The guest has nothing to unwind: a fatal signal withdraws or abandons the request.
   * On job stop or deliverable handled signal, cancel only if unclaimed; if the owner already
   * claimed the lane, finish waiting for the committed result and handle signals/stop after (I10). */
  private ownerSpawn(owner: OwnerSpawnRequester, request: SpawnRequest): number {
    const service = this.options.service
    const waitWord = this.options.park ?? this.options.wake
    if (!waitWord)
      throw new ProcessError(ProcessErrno.NOTSUP, "owner spawn requires a process wake")
    const unregister = service.registerRevocation?.(this.options.pid, () => {
      atomicsAdd(waitWord, 0, 1)
      atomicsNotify(waitWord, 0)
    })
    let allowSignalCancel = true
    try {
      for (;;) {
        const outcome = this.runOwnerSpawnStep(owner, request, waitWord, allowSignalCancel)
        if (outcome === "retry") continue
        if (outcome === "retry-no-signal") {
          allowSignalCancel = false
          continue
        }
        this.afterJobControlAction()
        return outcome
      }
    } finally {
      unregister?.()
    }
  }
  private canDispatchSpawnSignal(): boolean {
    const dispatcher = this.options.signalDispatcher
    return (
      dispatcher !== undefined &&
      dispatcher.hasDispatcher &&
      !dispatcher.isInCriticalSection &&
      !this.landingPending
    )
  }
  private runOwnerSpawnStep(
    owner: OwnerSpawnRequester,
    request: SpawnRequest,
    waitWord: Int32Array,
    allowSignalCancel: boolean,
  ): number | "retry" | "retry-no-signal" {
    try {
      return this.runOwnerSpawnAttempt(owner, request, waitWord, allowSignalCancel)
    } catch (error) {
      // A hostile throw must reach the spawn diagnostic, so the check cannot trap.
      if (leftHandler(error) || errorInstance(error, ExecutionUnwind)) throw error
      this.afterJobControlAction()
      throw error
    }
  }
  private runOwnerSpawnAttempt(
    owner: OwnerSpawnRequester,
    request: SpawnRequest,
    waitWord: Int32Array,
    allowSignalCancel: boolean,
  ): number | "retry" | "retry-no-signal" {
    this.checkFatal()
    this.afterJobControlAction()
    if (allowSignalCancel && this.pending() && this.canDispatchSpawnSignal()) {
      const outcome = this.options.signalDispatcher!.dispatchPendingSignals()
      if (outcome.kind !== SignalDispatchKind.dispatched) return "retry-no-signal"
    }
    const ticket = owner(this.options.pid, request)
    try {
      return this.waitSpawn(ticket, waitWord, allowSignalCancel)
    } catch (error) {
      if (errorInstance(error, ExecutionUnwind)) ticket.cancel()
      throw error
    }
  }
  private tryCancelStoppedSpawn(ticket: OwnerSpawnTicket): number | "retry" | "claimed" {
    if (ticket.cancel()) return "retry"
    return ticket.poll() ?? "claimed"
  }
  private tryCancelSignaledSpawn(
    ticket: OwnerSpawnTicket,
  ): number | "retry" | "retry-no-signal" | "claimed" {
    if (!ticket.cancel()) return ticket.poll() ?? "claimed"
    const outcome = this.options.signalDispatcher!.dispatchPendingSignals()
    return outcome.kind === SignalDispatchKind.dispatched ? "retry" : "retry-no-signal"
  }
  private waitSpawn(
    ticket: OwnerSpawnTicket,
    wake: Int32Array,
    allowSignalCancel: boolean,
  ): number | "retry" | "retry-no-signal" {
    let claimed = false
    const spawnWait = this.options.waitFatal ?? this.options.wait
    for (;;) {
      const sequence = controlLoad(wake, 0)
      this.checkFatal()
      const result = ticket.poll()
      if (result !== undefined) return result
      const stopAction =
        !claimed && this.options.isJobStopped?.() ? this.tryCancelStoppedSpawn(ticket) : undefined
      if (stopAction !== undefined && stopAction !== "claimed") return stopAction
      if (stopAction === "claimed") claimed = true
      const sigAction =
        !claimed && allowSignalCancel && this.pending() && this.canDispatchSpawnSignal()
          ? this.tryCancelSignaledSpawn(ticket)
          : undefined
      if (sigAction !== undefined && sigAction !== "claimed") return sigAction
      if (sigAction === "claimed") claimed = true
      if (spawnWait) spawnWait(Infinity, wake, sequence)
      else controlWait(wake, 0, sequence)
    }
  }
  /** A handler can run now, or the guest takes its signals itself and must see `EINTR`. */
  private execInterrupted(): boolean {
    if (this.landingPending || this.options.signalDispatcher?.isInCriticalSection) return false
    return this.pending()
  }
  /**
   * How long until a stop or a pending handler withdraws the exec. A withdrawn exec starts over, so a
   * timer that fires faster than an exec takes would keep it from ever committing. Handlers therefore
   * wait longer after each withdrawal. A stop, or a signal that asks the program to end, never waits.
   */
  private withdrawExecIn(patientUntil: number): number {
    if (this.options.isJobStopped?.()) return 0
    if (!this.execInterrupted()) return Infinity
    if (endRequestPending(this.signalClaim, this.signalView.signals)) return 0
    return patientUntil - clock()
  }
  private waitExec(
    completion: SharedArrayBuffer | undefined,
    wake: Int32Array,
    patience = 0,
  ): number | undefined {
    const patientUntil = clock() + patience
    let withdrawable = completion !== undefined
    let withdrawn = false
    for (;;) {
      const sequence = controlLoad(wake, 0)
      this.checkFatal()
      const result = completion && readExecCompletion(completion)
      const arbiter = this.signalView.signals.arbiter
      if (
        result &&
        result.result < 0 &&
        (!arbiter || readArbiter(arbiter).kind === ArbiterState.RUNNING)
      ) {
        if (withdrawn && result.result === -EINTR) return undefined
        this.signalView.spawnDiagnostic = result.diagnostic
        this.afterJobControlAction()
        return result.result
      }
      // The rollback gives back what the request staged, so its result is waited for.
      const withdrawIn = withdrawable ? this.withdrawExecIn(patientUntil) : Infinity
      if (withdrawIn <= 0) {
        withdrawable = false
        withdrawn = this.options.service.withdrawExec?.(completion!) ?? false
        continue
      }
      const execWait = this.options.waitFatal ?? this.options.wait
      if (execWait) execWait(withdrawIn, wake, sequence)
      else controlWait(wake, 0, sequence, withdrawIn)
      this.checkFatal()
    }
  }
  private pipe(ptr: number, flags: number): number {
    if ((flags & ~DESCRIPTOR_CLOEXEC) !== 0) return -ProcessErrno.INVAL
    // Validate before retaining endpoints or mutating the descriptor namespace.
    this.span(ptr, 8)
    const endpoints = this.options.createPipe?.() ?? this.localPipeEndpoints()
    const cloexec = (flags & DESCRIPTOR_CLOEXEC) !== 0
    const descriptors = this.options.descriptors
    let fds: readonly [number, number]
    try {
      fds = descriptors.addPipe(describeResource(endpoints[0]), describeResource(endpoints[1]), {
        readBase: READ | FILESTAT_GET | POLL | FDSTAT_SET_FLAGS,
        writeBase: WRITE | FILESTAT_GET | POLL | FDSTAT_SET_FLAGS,
        cloexec,
      })
    } catch (error) {
      // Neither end stayed in the table; closing an end its descriptor already closed is a no-op.
      endpoints[0].close?.()
      endpoints[1].close?.()
      throw error
    }
    try {
      const output = this.view(ptr, 8)
      dataViewSetUint32(output, 0, fds[0], true)
      dataViewSetUint32(output, 4, fds[1], true)
      return 0
    } catch (error) {
      descriptors.close(fds[0])
      descriptors.close(fds[1])
      throw error
    }
  }
  /** dup3 (EXACT) or F_DUPFD (lowest free at or above `target`), optionally close-on-exec. */
  private fdDup(fd: number, target: number, flags: number): number {
    if ((flags & ~(DESCRIPTOR_CLOEXEC | DUP_EXACT)) !== 0) return -ProcessErrno.INVAL
    fd >>>= 0
    target >>>= 0
    const cloexec = (flags & DESCRIPTOR_CLOEXEC) !== 0
    const descriptors = this.options.descriptors
    if (!descriptors.get(fd)) return -ProcessErrno.BADF
    if (!(flags & DUP_EXACT)) {
      if (target > descriptors.highestDescriptor) return -ProcessErrno.INVAL
      return descriptors.dupFrom(fd, target, cloexec)
    }
    if (target > descriptors.highestDescriptor) return -ProcessErrno.BADF
    if (target === fd) return -ProcessErrno.INVAL
    return descriptors.dupTo(fd, target, cloexec)
  }
  private fillStdio(fd: number): number {
    if (fd >= FIRST_PREOPEN_FD) return -ProcessErrno.INVAL
    return this.options.descriptors.fillStream(
      fd,
      createNullDevice(),
      READ | WRITE | FILESTAT_GET | FDSTAT_SET_FLAGS | POLL,
    )
  }
  /** Mode 0 clears, 1 sets, 2 queries (returns 0 or 1). */
  private fdCloexec(fd: number, mode: number): number {
    const descriptors = this.options.descriptors
    const cloexec = descriptors.closeOnExec(fd >>> 0)
    if (cloexec === undefined) return -ProcessErrno.BADF
    if (mode === 2) return cloexec ? 1 : 0
    if (mode !== 0 && mode !== 1) return -ProcessErrno.INVAL
    const err = descriptors.setCloexec(fd >>> 0, mode === 1)
    return err === 0 ? 0 : -err
  }
  private ttyHost(): TtyAbiHost {
    return {
      pid: this.options.pid,
      descriptors: this.options.descriptors,
      openpt: (flags) =>
        this.options.ttyOpenpt?.(flags) ??
        this.options.service.ttyOpenpt?.(this.options.pid, flags),
      openPeer: (master, flags) =>
        this.options.ttyOpenPeer?.(master, flags) ??
        this.options.service.ttyOpenPeer?.(this.options.pid, master.endpointId, flags),
      span: (ptr, length) => this.span(ptr, length),
      view: (ptr, length) => this.view(ptr, length),
    }
  }
  private prlimitHost(): PrlimitHost {
    return {
      guestPid: () => (this.childMode ? this.childMode.childPid : this.processIdentity.pid),
      pid: this.options.pid,
      service: this.options.service,
      fs: this.options.fs,
      view: (ptr, length) => this.view(ptr, length),
    }
  }
  private timerHost(): TimerAbiHost {
    return {
      pid: this.options.pid,
      service: this.options.service,
      signalView: this.signalView,
      signalClaim: this.signalClaim,
      dispatcher: this.options.signalDispatcher,
      park: this.options.park,
      wake: this.options.wake,
      wait: this.options.wait,
      inChildMode: () => this.childMode !== undefined,
      hasPendingLanding: () => this.landingPending,
      checkFatal: () => this.checkFatal(),
      parkIfStopped: this.options.parkIfStopped,
      view: (ptr, length) => this.view(ptr, length),
      nowNs: this.options.nowNs,
    }
  }
  private ttyOpenpt(flags: number, outPtr: number): number {
    return runTtyOpenpt(this.ttyHost(), flags, outPtr)
  }
  private ttyOpenPeer(masterFd: number, flags: number, outPtr: number): number {
    return runTtyOpenPeer(this.ttyHost(), masterFd, flags, outPtr)
  }
  private ttyIoctl(fd: number, request: number, argPtr: number): number {
    return runTtyIoctl(this.ttyHost(), fd, request, argPtr)
  }
  private localPipeEndpoints(): readonly [PipeEndpoint, PipeEndpoint] {
    const controller = new PipeController({
      capacity: this.options.pipeCapacity,
      wake: this.options.wake,
      interrupted: () => this.pending(),
      realmLocal: true,
    })
    const read = controller.retain(this.options.pid, PipeDirection.READ)
    let write: PipeEndpoint
    try {
      write = controller.retain(this.options.pid, PipeDirection.WRITE)
    } catch (error) {
      read.close()
      throw error
    }
    const unregister = this.options.service.registerRevocation?.(this.options.pid, () =>
      controller.revoke(this.options.pid),
    )
    if (unregister) {
      let remaining = 2
      const endpoints = [read, write]
      for (let index = 0; index < endpoints.length; index++) {
        const endpoint = endpoints[index]!
        const close = endpoint.close
        let closed = false
        endpoint.close = () => {
          if (closed) return
          closed = true
          try {
            reflectApply(close, endpoint, [])
          } finally {
            if (--remaining === 0) unregister()
          }
        }
      }
    }
    return [read, write]
  }
  /** An opened descriptor: a path-only one is `EBADF` here, as a closed one is. */
  private descriptor(fd: number, rights: bigint): OpenedDescriptor {
    const entry = openedDescriptor(this.options.descriptors, fd >>> 0)
    if (!entry) throw new ProcessError(ProcessErrno.BADF, `missing descriptor ${fd}`)
    if ((entry.rightsBase & rights) !== rights)
      throw new ProcessError(NOTCAPABLE, "descriptor rights denied")
    return entry
  }
  private interruptibleIo(write: boolean, fd: number, ptr: number, length: number): number {
    this.descriptor(fd, write ? WRITE : READ)
    return runInterruptibleImport(
      this.options.signalDispatcher,
      () => {
        const result = this.io(write, fd, ptr, length)
        if (result === -EINTR && this.pending()) {
          throw new RestartError(RestartClass.SYS)
        }
        return result
      },
      () => -EINTR,
    )
  }
  private io(write: boolean, fd: number, ptr: number, length: number): number {
    const right = write ? WRITE : READ
    const host = this.transferHost()
    const { resource } = this.descriptor(fd, right)
    // Nearly every transfer ends here, without a grant scope or a second lookup.
    const direct = transferDirect(host, write, resource, this.span(ptr, length))
    if (direct !== undefined) return direct
    let transferred = 0
    const error = withDescriptor(this.options.descriptors, fd >>> 0, right, (entry) => {
      transferred = transferSelected(host, write, entry, this.span(ptr, length))
      return 0
    })
    return error === 0 ? transferred : -error
  }
  private transferHost(): TransferHost {
    return { fs: this.options.fs, raiseSigpipe: this.options.raiseSigpipe }
  }
  /** A fork child that still runs in its parent's image has waited for no child. */
  private childrenCpuTime(out: number): number {
    const output = this.view(out, CPU_TIME_BYTES)
    const clock = this.options.cpuClock?.()
    if (!clock) return -NOSYS
    const micros = this.childMode ? 0 : clock.childrenTime()
    dataViewSetBigInt64(output, 0, microsToNs(micros), true)
    return 0
  }

  private waitId(idtype: number, id: number, options: number, outPtr: number): number {
    const wake = this.options.wake ?? this.options.park
    const word = wake ?? this.signalView.physicalInterrupt
    const watchesStateChange = (options & (WaitIdOptions.WSTOPPED | WaitIdOptions.WCONTINUED)) !== 0
    const hasRegisteredWake =
      wake !== undefined && this.options.service.registerWaitWake !== undefined
    const sharesServiceWake = wake !== undefined && sameWord(this.options.service.wake, wake)
    // `registerWaitWake` only signals child exit; keep bounded rescans when host waits also
    // watch stop/continue transitions without sharing the service wake word.
    const waitTimeout =
      sharesServiceWake || (hasRegisteredWake && !watchesStateChange)
        ? Infinity
        : UNREGISTERED_JOB_WAIT_MS
    return runWaitIdImport(
      {
        dispatcher: this.options.signalDispatcher,
        wake,
        word,
        waitTimeout,
        wait: this.options.wait,
        registerWaitWake: () =>
          wake ? this.options.service.registerWaitWake?.(this.options.pid, wake) : undefined,
        span: (ptr, len) => this.span(ptr, len),
        view: (ptr, len) => this.view(ptr, len),
        checkFatal: () => this.checkFatal(),
        afterJobControlAction: () => this.afterJobControlAction(),
        pending: () => this.pending(),
        query: (t, i, o) => this.options.service.waitid(this.options.pid, t, i, o),
      },
      idtype,
      id,
      options,
      outPtr,
    )
  }
  private writeWaitResult(ptr: number, result: ProcessWaitResult): void {
    const output = this.view(ptr, 8)
    let kind = 4
    let value = 0
    if (result.kind === ProcessExitKind.EXITED) [kind, value] = [0, result.code]
    else if (result.kind === ProcessExitKind.SIGNALED) [kind, value] = [1, result.code]
    else if (result.kind === ProcessExitKind.START_FAILED)
      [kind, value] = [2, startFailureErrno(result.error)]
    else if (result.kind === ProcessWaitStateKind.STOPPED) [kind, value] = [3, result.code]
    dataViewSetUint32(output, 0, kind, true)
    dataViewSetInt32(output, 4, value, true)
  }
  private afterJobControlAction(): void {
    this.options.parkIfStopped?.()
    this.checkFatal()
  }
  private notifyLocalWake(): void {
    const wake = this.options.wake
    if (!wake) return
    atomicsAdd(wake, 0, 1)
    atomicsNotify(wake, 0)
  }
  private waitJob(job: number, flags: number, ptr: number): number {
    if (flags !== JobWait.BLOCK && flags !== JobWait.POLL && flags !== JobWait.CLEANUP)
      return -ProcessErrno.INVAL
    if (flags === JobWait.CLEANUP) return this.cleanupWait(job, ptr)
    this.span(ptr, 8) // Faults must not consume a completed job.
    const wake = this.options.wake ?? this.options.park
    const release = wake
      ? this.options.service.registerJobWake?.(this.options.pid, job, wake)
      : undefined
    const word = wake ?? this.signalView.physicalInterrupt
    // Block timer-free whenever a publisher wakes `word` (shared directory wake or registered job wake);
    // standalone/unregistered callers without a completion publisher fall back to bounded rescan.
    const waitTimeout =
      release !== undefined || (wake !== undefined && sameWord(this.options.service.wake, wake))
        ? Infinity
        : UNREGISTERED_JOB_WAIT_MS
    const pollWaitJob = (): number => {
      for (;;) {
        this.checkFatal()
        const sequence = controlLoad(word, 0)
        this.afterJobControlAction()
        const result = this.tryWaitJob(job, ptr)
        if (result) {
          this.writeWaitResult(ptr, result)
          return 0
        }
        this.checkFatal()
        if (flags === JobWait.POLL) return -ProcessErrno.AGAIN
        if (this.pending()) throw new RestartError(RestartClass.SYS)
        if (this.options.wait) this.options.wait(waitTimeout, word, sequence)
        else controlWait(word, 0, sequence, waitTimeout)
      }
    }
    try {
      return runInterruptibleImport(this.options.signalDispatcher, pollWaitJob, () => -EINTR)
    } finally {
      release?.()
    }
  }
  private tryWaitJob(job: number, ptr: number): ProcessExit | null {
    if (!this.options.service.jobEmpty(this.options.pid, job)) return null
    this.checkFatal()
    // A host readiness callback may grow memory. Validate again before consuming the job.
    this.span(ptr, 8)
    this.checkFatal()
    return this.options.service.waitJob(this.options.pid, job)
  }
  private cleanupWait(job: number, ptr: number): number {
    this.span(ptr, 8)
    const wake = this.options.wake
    if (this.options.service.jobOf(this.options.pid) === job) return -ProcessErrno.INVAL
    if (!wake) return -58
    const shared = sameWord(this.options.service.wake, wake)
    if (
      !shared &&
      (!this.options.service.registerJobCleanupWake || !this.options.service.registerRevocation)
    )
      return -58
    const releaseJob = this.options.service.registerJobCleanupWake?.(this.options.pid, job, wake)
    let releaseOwner: (() => void) | undefined
    try {
      releaseOwner = this.options.service.registerRevocation?.(this.options.pid, () => {
        atomicsAdd(wake, 0, 1)
        atomicsNotify(wake, 0)
      })
      return this.runCleanupWait(job, ptr, wake)
    } catch (error) {
      this.checkFatal()
      throw error
    } finally {
      releaseOwner?.()
      releaseJob?.()
    }
  }
  private runCleanupWait(job: number, ptr: number, wake: Int32Array): number {
    for (;;) {
      const sequence = controlLoad(wake, 0)
      this.afterJobControlAction()
      if (this.collectCleanup(job, ptr)) return 0
      if (this.options.wait) this.options.wait(Infinity, wake, sequence)
      else controlWait(wake, 0, sequence)
      this.afterJobControlAction()
    }
  }
  private collectCleanup(job: number, ptr: number): boolean {
    if (!this.options.service.jobCleanupReady(this.options.pid, job)) return false
    this.span(ptr, 8)
    this.checkFatal()
    const result = this.options.service.waitJob(this.options.pid, job)
    if (!result) return false
    this.writeWaitResult(ptr, result)
    return true
  }
  private checkFatal(): void {
    const outcome = readOutcome(this.signalView.physicalOutcome)
    if (outcome?.kind === ProcessExitKind.SIGNALED) throw new ProcessSignalExit(outcome.code)
  }
  private pending(): boolean {
    return claimedSignalPending(this.signalClaim, this.signalView.signals)
  }
  private pollCapabilities(): PollCapabilities {
    return {
      futexReady: Boolean(this.options.futexReady),
      childStopped: Boolean(this.options.service.childStopped),
      childContinued: Boolean(this.options.service.childContinued),
    }
  }
  private validPollKind(kind: number): boolean {
    return validPollKind(kind, this.pollCapabilities())
  }
  private pollWakeContext(): PollWakeContext {
    return {
      pid: this.options.pid,
      service: this.options.service,
      fs: this.options.fs,
      descriptors: this.options.descriptors,
      wake: this.options.wake,
      park: this.options.park,
      pollRight: POLL,
      descriptor: (fd, rights) => this.descriptor(fd, rights),
    }
  }
  registerPoll(
    subscriptions: readonly PollSubscription[],
    ownership: "local" | "shared" = "local",
  ): PollWakeRegistration {
    for (const subscription of subscriptions) {
      if (!this.validPollKind(subscription.kind))
        throw new ProcessError(ProcessErrno.INVAL, "invalid poll subscription kind")
      if (!Number.isInteger(subscription.id) || subscription.id < 0 || subscription.id > 0xffffffff)
        throw new ProcessError(ProcessErrno.INVAL, "invalid poll subscription id")
    }
    const ctx = this.pollWakeContext()
    if (ownership === "shared") return this.sharedPollRegistration(ctx, subscriptions)
    const unregister: (() => void)[] = []
    let disposed = false
    try {
      const covered = registerPollWakes(ctx, subscriptions, this.options.wake, unregister)
      return {
        wake: this.options.wake,
        covered,
        dispose: () => {
          if (disposed) return
          disposed = true
          const cleanup = releasePollWakes(unregister)
          if (cleanup.failed) throw cleanup.error
        },
      }
    } catch (error) {
      releasePollWakes(unregister)
      throw error
    }
  }

  private sharedPollRegistration(
    ctx: PollWakeContext,
    subscriptions: readonly PollSubscription[],
  ): PollWakeRegistration {
    const wake = this.options.wake
    let covered = wake !== undefined && sameWord(this.options.service.wake, wake)
    for (let index = 0; index < subscriptions.length; index++) {
      if (!sharedPollSource(ctx, subscriptions[index]!, wake)) covered = false
    }
    return { wake, covered, dispose() {} }
  }
  private poll(ptr: number, count: number, timeout: number, out: number): number {
    count >>>= 0
    if (!Number.isInteger(timeout) || timeout < -1) return -ProcessErrno.INVAL
    const parsed = parsePollSubscriptions(
      this.memory().buffer.byteLength,
      (offset, length) => this.view(offset, length),
      ptr,
      count,
      this.childMode !== undefined,
      this.pollCapabilities(),
    )
    if (typeof parsed === "number") return parsed
    this.span(out, count * 16)
    const subscriptions = parsed
    const deadline = timeout === -1 ? Infinity : this.now() + timeout
    return runInterruptibleImport(
      this.options.signalDispatcher,
      () => this.runPollAttempt(subscriptions, timeout, deadline, out),
      () => 0,
    )
  }
  private runPollAttempt(
    subscriptions: readonly Subscription[],
    timeout: number,
    deadline: number,
    out: number,
  ): number {
    const watchUnregister: (() => void)[] = []
    const pollWatch = { seen: new SetConstructor<Stream>(), unregister: watchUnregister }
    return executeProcessPollAttempt(
      {
        ctx: this.pollWakeContext(),
        fsSignal: (this.options.fs as NonblockingFileSystem).signal,
        fallbackInterrupt: this.signalView.physicalInterrupt,
        checkFatal: () => this.checkFatal(),
        parkIfStopped: this.options.parkIfStopped,
        isInterrupted: () => this.pending(),
        now: () => this.now(),
        futexReady: this.options.futexReady,
        pollWatch,
        view: (offset, length) => this.view(offset, length),
        outPtr: out,
        wait: this.options.wait,
        onCleanup: () => {
          releasePollWakes(watchUnregister)
        },
      },
      subscriptions,
      timeout,
      deadline,
    )
  }
}
