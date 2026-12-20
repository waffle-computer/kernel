import { CwdRoute } from "../../core/wasi/preview1-flags.ts"
import { ENOMEM, ENOSYS } from "../../core/control/errno.js"
import { forgetHandlerError, leavesImport } from "../../core/control/handler-error.js"
import { RuntimeSignalMode } from "../../core/control/signal-restart.js"
import { GuestExit, GuestFault, guestOutcome } from "../../core/control/guest-exit.js"
import { resumeCommand, type Wasi } from "../../core/wasi.js"
import { ContinuationAbi as abi } from "../../interrupt/continuation-abi.js"
import {
  CWD_ROUTE_IMPORT,
  WASM_MEMORY_NAME,
  WasmWaitImport,
  WASM_FATAL_IMPORT,
  WasmForkImport,
  WasmImportModule,
} from "../../memory/wasm-format.js"
import type { SignalDispatcher } from "../../proc/abi/signal-dispatcher.js"
import { WorkerMessageType } from "./message-types.js"
import {
  atomicsLoad,
  atomicsStore,
  atomicsWait,
  Int32ArrayConstructor,
  isFailedAllocation,
  isInstance,
  wasmModuleImports,
} from "../../proc/intrinsics.js"
import { ProcessError } from "../../proc/types.js"
import { encodeThreadedReserve } from "../../proc/client/threaded-reserve.js"
import type { WorkerProcessClient } from "../../proc/worker-client.js"
import { ContinuationFailure } from "./completion.js"
import { ForkPausePoint, type RuntimeWorkerRequest, type RuntimeWorkerHost } from "./contracts.js"

export const ForkError = {
  Protocol: "fork: invalid parent protocol",
  Capture: "fork: capture failed",
  Exhausted: "fork: continuation arena exhausted",
  Lost: "fork: rewind lost",
  Closed: "fork: closed import",
  Activation: "fork: child activation failed",
} as const

export interface Runner {
  readonly memory: WebAssembly.Memory
  state(): number
  arena(): number
  rewindThread(address: number, tid: number, startArg: number): void
  rewind(address: number): void
  start(): void
}

function runner(instance: WebAssembly.Instance, shared?: WebAssembly.Memory): Runner {
  const exports = instance.exports
  return {
    memory: shared ?? (exports.memory as WebAssembly.Memory),
    rewindThread: exports[abi.exports.rewind_thread] as Runner["rewindThread"],
    state: exports[abi.exports.state] as () => number,
    arena: exports[abi.exports.arena] as () => number,
    rewind: exports[abi.exports.rewind] as (address: number) => void,
    start: exports[abi.exports.root] as () => void,
  }
}

export interface LiveBindings {
  readonly wasi: Wasi
  readonly client: WorkerProcessClient
  readonly dispatcher: SignalDispatcher
  readonly imports: WebAssembly.Imports
  checkActive(): void
}

const WAITING_FOR_RELEASE = 0
const NO_FATAL_SIGNAL = 0
const BARRIER_CAP_MS = 60_000
const WasmRuntimeError = WebAssembly.RuntimeError
const noop = () => {}

interface RewindObservation {
  readonly id: number
  checkpoints: number
  paused: boolean
  resumed: boolean
  fatalResult: number
}

type Imported = (...args: number[]) => unknown

/** One set of imports for the whole instance. Before grant only the restore checkpoint
 * and resumed leaf can run. A parent with a reservation is already inside libc's fork. */
export class CommandContinuation {
  private injected = false
  private startup?: WebAssembly.Imports
  private image!: Runner
  private live?: LiveBindings
  private id?: number
  private deferred = false
  private result?: number
  private depth = 0
  private fatal?: ContinuationFailure
  private hidden?: (resume: boolean) => number
  private poison?: (error: ContinuationFailure) => void
  private rewindObserver?: RewindObservation
  private readonly exit = new GuestExit()

  constructor(
    readonly request: RuntimeWorkerRequest,
    readonly post: RuntimeWorkerHost["postMessage"],
  ) {}

  pause(point: ForkPausePoint, id: number, check: () => void): void {
    const probe = this.request.continuation?.probe
    if (!probe?.[point] || !probe.gate) return
    const gate = new Int32ArrayConstructor(probe.gate)
    const park = new Int32ArrayConstructor(this.request.parkLane!)
    atomicsStore(gate, 0, WAITING_FOR_RELEASE)
    this.post({ type: WorkerMessageType.PAUSE_FORK, point, id })
    for (;;) {
      const seq = atomicsLoad(park, 0)
      check()
      if (atomicsLoad(gate, 0) === id) return
      if (atomicsWait(park, 0, seq, BARRIER_CAP_MS) === "timed-out")
        this.fail("fork: test barrier expired")
    }
  }

  get reserved(): boolean {
    return this.id !== undefined
  }

  imports(rooted: boolean | undefined, startup?: WebAssembly.Imports): WebAssembly.Imports {
    this.startup = startup
    const imports: WebAssembly.Imports = Object.create(null)
    const entries = wasmModuleImports(this.request.module)
    const observeRewind = Boolean(this.request.continuation?.probe?.rewindCheckpoint)
    for (let i = 0; i < entries.length; i++) {
      const { module, name } = entries[i]!
      const namespace = (imports[module] ??= Object.create(null))
      if (
        module === WasmImportModule.Env &&
        name === WASM_MEMORY_NAME &&
        this.request.sharedMemory
      ) {
        namespace[name] = this.request.sharedMemory
        continue
      }
      if (module === WasmImportModule.RuntimeFs && name === CWD_ROUTE_IMPORT) {
        if (typeof rooted !== "boolean") throw new ContinuationFailure(ForkError.Protocol)
        const route = rooted ? CwdRoute.KERNEL : CwdRoute.PREOPENS
        namespace[name] = this.exit.boundary(() => {
          if (this.hidden || this.reserved) this.fail(ForkError.Closed)
          return route
        })
        continue
      }
      const proc = module === WasmImportModule.RuntimeProc
      if (observeRewind && proc && name === WASM_FATAL_IMPORT) {
        namespace[name] = this.exit.boundary((...args: number[]) =>
          this.invokeObservedFatal(module, name, args),
        )
        continue
      }
      if (observeRewind && proc && name === WasmForkImport.Resume) {
        namespace[name] = this.exit.boundary((...args: number[]) =>
          this.invokeObservedResume(module, name, args),
        )
        continue
      }
      namespace[name] = this.exit.boundary((...args: number[]) =>
        this.invoke(module, name, proc, args),
      )
    }
    return imports
  }

  bind(instance: WebAssembly.Instance, live: LiveBindings): void {
    this.image = runner(instance, this.request.sharedMemory)
    this.startup = undefined
    if (this.hidden) live.wasi[resumeCommand]()
    this.live = live
    this.hidden = undefined
    this.poison = undefined
  }

  restrict(gate: (resume: boolean) => number, poison: (error: ContinuationFailure) => void): void {
    this.hidden = gate
    this.poison = poison
  }

  restore(instance: WebAssembly.Instance): Runner {
    this.image = runner(instance, this.request.sharedMemory)
    return this.image
  }

  private invoke(module: string, name: string, proc: boolean, args: number[]): unknown {
    if (this.fatal) throw this.fatal
    const checkpoint = proc && name === WASM_FATAL_IMPORT
    const resume = proc && name === WasmForkImport.Resume
    if (this.hidden) {
      if (checkpoint) return this.hidden(false)
      if (resume && this.image && this.image.state() === abi.modes.NORMAL) return this.hidden(true)
      return this.fail(ForkError.Closed)
    }
    if (resume) return this.resume()
    if (this.id !== undefined && !checkpoint) this.guardCriticalEnter(proc, name, args)
    if (proc && name === WasmForkImport.Reserve) return this.reserve()
    if (!this.live) {
      const wait = proc && (name === WasmWaitImport.Wait32 || name === WasmWaitImport.Wait64)
      if (!this.startup || (!checkpoint && !wait)) return this.fail(ForkError.Closed)
      return (this.startup[module]![name] as Imported)(...args)
    }
    const fn = this.live.imports[module]![name] as Imported
    this.depth++
    try {
      return fn(...args)
    } finally {
      this.depth--
    }
  }

  private invokeObservedFatal(module: string, name: string, args: number[]): unknown {
    const value = this.invoke(module, name, true, args)
    if (this.rewindObserver) this.observeRewindCheckpoint(value as number)
    return value
  }

  private invokeObservedResume(module: string, name: string, args: number[]): unknown {
    if (this.rewindObserver) this.rewindObserver.resumed = true
    return this.invoke(module, name, true, args)
  }

  private guardCriticalEnter(proc: boolean, name: string, args: number[]): void {
    if (
      !proc ||
      this.deferred ||
      name !== "signal" ||
      args[0] !== 0 ||
      args[1] !== RuntimeSignalMode.CRITICAL_ENTER
    )
      this.fail(ForkError.Protocol)
    this.deferred = true
  }

  private reserve(): number {
    forgetHandlerError()
    const { client, dispatcher, checkActive } = this.live!
    checkActive()
    const threaded = this.request.threaded === true
    const invalid = threaded ? !dispatcher.forkDeferred : dispatcher.isInCriticalSection
    if (this.depth || dispatcher.dispatching || invalid) return -ENOSYS
    const { args, env, continuation, runtimeProcess } = this.request
    const request = {
      executable: continuation!.executable,
      argv: args,
      env,
      cwd: runtimeProcess!.cwd,
      exactDescriptors: true,
      fds: [],
      job: client.job,
    }
    if (!this.injected && continuation?.probe?.reserveSignal) {
      this.injected = true
      client.kill(client.pid, continuation.probe.reserveSignal)
    }
    let id: number
    try {
      id = client.continuationReserve(
        request,
        dispatcher,
        threaded ? encodeThreadedReserve : undefined,
      )
    } catch (error) {
      checkActive()
      if (leavesImport(error)) throw error
      if (isInstance(error, ProcessError) || isFailedAllocation(error)) {
        dispatcher.dispatchAfterEffect()
        return isInstance(error, ProcessError) ? -error.errno : -ENOMEM
      }
      throw error
    }
    if (id < 0) return id
    this.id = id
    this.deferred = threaded
    checkActive()
    return 0
  }

  private resume(): number {
    if (this.result === undefined || this.image.state() !== abi.modes.NORMAL)
      return this.fail(ForkError.Protocol)
    this.live!.checkActive()
    const result = this.result
    this.result = undefined
    this.id = undefined
    this.deferred = false
    return result
  }

  activationFailed(): never {
    return this.fail(ForkError.Activation)
  }

  fail(message: string): never {
    if (!this.fatal) {
      this.fatal = new ContinuationFailure(message)
      this.poison?.(this.fatal)
    }
    throw this.fatal
  }

  /**
   * Reject a lost rewind or a failed capture even when Wasm caught an import exception. A stack that
   * ran out in either stays what it is: it ends the guest by a signal, as it does anywhere else.
   */
  failure(error: unknown): unknown {
    if (this.fatal) return this.fatal
    if (isInstance(guestOutcome(error), GuestFault)) return error
    if (isInstance(error, ContinuationFailure)) return error
    if (this.result !== undefined || this.hidden) return new ContinuationFailure(ForkError.Lost)
    if (this.id !== undefined) return new ContinuationFailure(ForkError.Capture)
    return error
  }

  private observeRewindCheckpoint(value: number): void {
    const observer = this.rewindObserver
    if (!observer || observer.resumed || this.result === undefined) return
    observer.checkpoints++
    if (value !== NO_FATAL_SIGNAL) {
      observer.fatalResult = value
      return
    }
    if (observer.paused) return
    observer.paused = true
    this.pause(ForkPausePoint.REWIND_CHECKPOINT, observer.id, noop)
  }

  private finishRewindObservation(trapped: boolean): void {
    const observer = this.rewindObserver
    if (!observer) return
    this.rewindObserver = undefined
    this.post({
      type: WorkerMessageType.PAUSE_FORK,
      point: ForkPausePoint.REWIND_CHECKPOINT,
      id: observer.id,
      witness: {
        checkpoints: observer.checkpoints,
        fatalResult: observer.fatalResult,
        trapped,
        resumed: observer.resumed || this.result === undefined,
      },
    })
  }

  private replayObserved(run: () => void): void {
    this.rewindObserver = {
      id: this.id!,
      checkpoints: 0,
      paused: false,
      resumed: false,
      fatalResult: NO_FATAL_SIGNAL,
    }
    let trapped = false
    try {
      run()
    } catch (error) {
      trapped = isInstance(error, WasmRuntimeError)
      throw error
    } finally {
      this.finishRewindObservation(trapped)
    }
  }

  private runGuest(resumed: () => void): void {
    try {
      resumed()
    } catch (error) {
      throw this.exit.reason(error)
    }
  }

  /** A fresh child binds its waits inside the resumed leaf. A parent already has
   * its bindings. Both drop guest wait supervision before any host-side cleanup. */
  replay(arena: number): void {
    this.live?.wasi[resumeCommand]()
    try {
      const entry = this.request.threadEntry ?? this.request.continuation?.restore?.shared?.entry
      if (!entry) this.image.rewind(arena)
      const resumed = entry
        ? () => this.image.rewindThread(arena, entry.tid, entry.startArg)
        : this.image.start
      const run = () => this.runGuest(resumed)
      const probe = this.request.continuation?.probe
      if (this.live && probe) {
        this.pause(ForkPausePoint.REWINDING, this.id!, this.live.checkActive)
        if (probe.failParentRewind) this.fail(ForkError.Lost)
        if (probe.rewindCheckpoint) return this.replayObserved(run)
      }
      run()
    } finally {
      this.live?.wasi.descriptors.superviseKernelWaits(undefined)
      this.live?.wasi.state.opts.fs.supervisePathWaits?.(undefined)
    }
  }

  async complete(exit: number | null): Promise<number | null> {
    for (;;) {
      if (this.fatal) throw this.fatal
      if (this.result !== undefined) this.fail(ForkError.Lost)
      if (exit !== null) return exit
      const mode = this.image.state()
      if (mode === abi.modes.NORMAL && this.id === undefined) return null
      if (this.id === undefined || !this.deferred) this.fail(ForkError.Protocol)
      if (mode === abi.modes.FAILED) this.fail(ForkError.Exhausted)
      if (mode !== abi.modes.CAPTURED) this.fail(ForkError.Protocol)
      const { capture } = await import("./capture.js")
      const id = this.id
      const live = this.live!
      const probe = this.request.continuation?.probe
      if (probe?.capture) this.pause(ForkPausePoint.CAPTURE, id, live.checkActive)
      const beforeFinish = probe?.beforeFinish
        ? () => this.pause(ForkPausePoint.BEFORE_FINISH, id, live.checkActive)
        : undefined
      const { arena, result } = capture(
        this.image,
        id,
        live,
        this.post,
        Boolean(this.request.threaded),
        beforeFinish,
      )
      this.result = result
      this.live!.checkActive()
      this.replay(arena)
    }
  }
}
