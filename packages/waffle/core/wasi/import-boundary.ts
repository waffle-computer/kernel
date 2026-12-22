// How the guest's calls enter the host and leave it again: the wrapper around each import.
import { workerWrites } from "../../proc/intrinsics/core.js"
import {
  WASM_FATAL_IMPORT,
  WasmForkImport,
  WasmSleepImport,
  WasmImportModule,
  WasmWaitImport,
} from "../../memory/wasm-format.js"
import { SLEEP_YIELD_RC } from "../control/sleep.js"
import type { GuestExit } from "../control/guest-exit.js"
import { forgetHandlerError } from "../control/handler-error.js"
import type { DescriptorTable } from "../descriptors.js"
import type { WasiOptions } from "./constants.js"
import { importFailureErrno } from "./import-failure.js"

/** The module of a memory group's shared memory and futex calls. */
const RUNTIME_SHM_MODULE = "runtime_shm"

/** The modules whose imports are system calls. A handler that is due runs before one returns. */
const SYSTEM_CALL_MODULES: ReadonlySet<string> = new Set([
  WasmImportModule.RuntimeProc,
  WasmImportModule.RuntimeNet,
  RUNTIME_SHM_MODULE,
])

/** `runtime_proc` imports that decide for themselves whether a handler runs before they return. */
const OWN_DELIVERY: ReadonlySet<string> = new Set([
  // libc's dispatch calls these around a handler. They report or change signals for it.
  "claim_signal",
  "default_signal",
  "interrupted",
  // It delivers unless the call asks it not to.
  "signal_mask",
  // libc holds its thread locks around both.
  "thread_exit",
  "thread_kill",
  // It delivers first and then writes its diagnostic, which a handler's own spawn would replace.
  "spawn",
  // Its cleanup mode runs no handler, and its other modes deliver.
  "wait_job",
  // The guest's memory or stack is being copied or restored.
  WasmForkImport.Begin,
  WasmForkImport.Exit,
  WasmForkImport.Reserve,
  WasmForkImport.Resume,
  WasmSleepImport.RESERVE,
  WasmSleepImport.RESUME,
])

/** Wraps the imports of one guest image. */
export class ImportBoundary {
  private inImport = false

  constructor(
    private readonly opts: WasiOptions,
    private readonly exit: GuestExit,
    private readonly descriptors: DescriptorTable,
  ) {}

  /**
   * An import that the embedder or the link group supplies, as the guest calls it. `linked` marks a
   * link group's own binding: another guest module's function, or its memory.
   */
  supplied(
    imp: WebAssembly.ModuleImportDescriptor,
    resolved: WebAssembly.ImportValue | undefined,
    linked: boolean,
  ): WebAssembly.ImportValue | undefined {
    if (imp.kind !== "function" || typeof resolved !== "function") return resolved
    const { guardImport: guard } = this.opts
    const { exit } = this
    const fn = resolved as (...args: unknown[]) => unknown
    const runtimeProc = imp.module === WasmImportModule.RuntimeProc
    // Both check for themselves. A checkpoint reports a fatal signal through its result, but it
    // also runs signal handlers, and a handler can exit.
    const selfGuarded =
      runtimeProc && (imp.name === WasmForkImport.Restore || imp.name === WASM_FATAL_IMPORT)
    if (!guard || selfGuarded) return linked ? resolved : exit.boundary(fn)
    const refuse = (result: unknown) => {
      if (typeof result === "number" && result < 0) this.opts.checkRefusal?.()
      return result
    }
    // Its modes guard and park for themselves.
    if (runtimeProc && imp.name === "signal")
      return (...args: unknown[]) => {
        exit.enter()
        try {
          return refuse(fn(...args))
        } catch (error) {
          throw exit.leave(error)
        }
      }
    const signals = this.opts.signalDispatcher
    const delivers =
      SYSTEM_CALL_MODULES.has(imp.module) && !(runtimeProc && OWN_DELIVERY.has(imp.name))
    // A withdrawn wait has no syscall result. The matching retry owns delivery.
    const sleepWait =
      runtimeProc && (imp.name === WasmSleepImport.READ || imp.name === WasmSleepImport.PPOLL)
    // Supervised waits own their resume gate. Their terminal sentinel must reach
    // the Wasm trap instruction without another, guest-catchable host callback.
    const supervisedWait =
      runtimeProc && (imp.name === WasmWaitImport.Wait32 || imp.name === WasmWaitImport.Wait64)
    return (...args: unknown[]) => {
      exit.enter()
      try {
        guard(imp.name)
        const result = fn(...args)
        if (supervisedWait || (sleepWait && result === SLEEP_YIELD_RC)) return result
        workerWrites?.checkpoint()
        refuse(result)
        if (delivers && signals?.deliveryHinted) signals.dispatchAfterEffect()
        return result
      } catch (error) {
        throw exit.leave(error)
      }
    }
  }

  /**
   * A WASI import as the guest calls it. A successful call enters one `try`: engines charge for a
   * second one, and it doubled the cost of a call in Firefox. Rarer steps use `exit.boundary`.
   */
  wasi(name: string, fn: (...args: never[]) => number | void) {
    const trace = this.opts.trace
    const { exit } = this
    const call = (args: never[]) => {
      const outer = this.inImport
      let running = false
      try {
        if (name === "proc_exit" && this.descriptors.inForkChild)
          throw new Error("wasi_snapshot_preview1.proc_exit is forbidden in fork child mode")
        forgetHandlerError()
        this.inImport = true
        running = true
        const result = fn(...args)
        if (trace) trace(`${name}(${args.join(", ")}) = ${result}`)
        running = false
        this.inImport = outer
        // It can end the guest too, so it belongs in the `try`.
        workerWrites?.checkpoint()
        return result
      } catch (error) {
        this.inImport = outer
        return this.importFailure(name, error, running)
      }
    }
    // A signal handler can enter another import before its caller returns. In particular
    // an import with no descriptor must never inherit the interrupted operation's grants.
    const nested = exit.boundary((args: never[]) => {
      const control = this.opts.fs.descriptorControl
      return control ? control.withGrantRights([], () => call(args)) : call(args)
    })
    const checkRefusal = exit.boundary(() => this.opts.checkRefusal?.())
    const signals = this.opts.signalDispatcher
    const deliver = exit.boundary(() => signals?.dispatchAfterEffect())
    return (...args: never[]) => {
      exit.enter()
      if (this.opts.guardImport) this.runGuard(name)
      const result = this.inImport ? nested(args) : call(args)
      // Errors are positive in Preview 1 and have either sign in runtime_fs. The check also runs
      // for `watch_ready`'s answer 1, which is not an error.
      if (result) checkRefusal()
      // As on Linux, whatever the result. The call is over, so a handler that jumps out of it
      // leaves what it did in place, and the handler's own calls borrow none of its grants.
      if (signals?.deliveryHinted) deliver()
      return result
    }
  }

  /** Its own `try`, because a guard inside the import's slows every call in Firefox. */
  private runGuard(name: string): void {
    try {
      this.opts.guardImport?.(name)
    } catch (error) {
      throw this.exit.leave(error)
    }
  }

  /** The errno for what import `name` threw, or a throw: only a `running` import has an errno. */
  private importFailure(name: string, error: unknown, running: boolean): number {
    try {
      if (!running) throw error
      try {
        return importFailureErrno(this.opts, name, error)
      } finally {
        workerWrites?.checkpoint()
      }
    } catch (thrown) {
      throw this.exit.leave(thrown)
    }
  }
}
