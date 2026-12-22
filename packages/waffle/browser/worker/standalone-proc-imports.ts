import { SUCCESS } from "../../core/control/errno.js"
import { forgetHandlerError } from "../../core/control/handler-error.js"
import { WasmSleepImport } from "../../memory/wasm-format.js"
import type { Wasi } from "../../core/index.js"
import { BigIntConstructor } from "../../proc/intrinsics.ts"
import { createSignalHandlers, type SignalHandlerBackend } from "../../proc/abi/signal-handlers.js"
import type { SignalDispatcher } from "../../proc/abi/signal-dispatcher.js"
import { hostErrorErrno } from "../../proc/abi/host-error.js"
import { runMaskedPoll } from "../../proc/abi/ppoll.js"
import type { WorkerForkController } from "./fork-controller.js"

const WASI_ENOSYS = 52
const WASI_ENOENT = 44

export interface StandaloneProcImportsOptions {
  readonly forkController: WorkerForkController
  readonly wasi: () => Wasi | undefined
  readonly inherited: () => readonly number[]
  readonly dispatcher: SignalDispatcher
  readonly executorSignal?: (signal: number, mode: number) => number
  readonly fatal: () => number
  readonly defaultSignal: (signal: number) => void
  readonly checkActive: () => void
  readonly checkFatal: () => void
  readonly parkIfStopped: () => void
}

export interface StandaloneProcImports {
  readonly imports: Record<string, (...args: number[]) => number | void>
  /** Switch the canonical signal handlers to a managed `ProcessABI` backend without replacing bindings. */
  attachSignalBackend(backend: SignalHandlerBackend): void
}

/**
 * Build the `__waffle_fatal` rewriter checkpoint callback for a Worker image.
 * Kept out of `bootstrapAllocated` so the checkpoint stays flat and readable.
 */
export function createFatalCheckpoint(
  enter: () => void,
  isStarted: () => boolean,
  parkWhileJobStopped: () => void,
  checkFatalCheckpoint: () => number,
  signalDispatcher: SignalDispatcher,
): () => number {
  return () => {
    if (!isStarted()) enter()
    else parkWhileJobStopped()
    const fatalNow = checkFatalCheckpoint()
    if (fatalNow !== 0) return fatalNow
    if (!signalDispatcher.canDispatchAtCheckpoint()) return 0
    signalDispatcher.dispatchPendingSignals()
    parkWhileJobStopped()
    return checkFatalCheckpoint()
  }
}

/** The plain read behind `sleep_read`: a host error becomes its errno, as in `ProcessABI`. */
function plainRead(wasi: Wasi, fd: number, iovs: number, count: number, out: number): number {
  forgetHandlerError()
  try {
    const errno = wasi.fdRead(fd, iovs, count, out)
    return errno === SUCCESS ? SUCCESS : -errno
  } catch (error) {
    return -hostErrorErrno(error)
  }
}

/**
 * Lightweight standalone `runtime_proc` import builder for Worker bootstrap.
 * Never imports `ProcessABI` or the process owner (preserving pay-for-use loading), while
 * sharing one canonical signal-handler table with managed processes via `proc/signal-handlers.ts`.
 */
export function createStandaloneProcImports(
  options: StandaloneProcImportsOptions,
): StandaloneProcImports {
  const { forkController, checkActive } = options
  let signalBackend: SignalHandlerBackend = {
    dispatcher: options.dispatcher,
    assertNotLanding: () => forkController.assertNotLanding(),
    hasPendingLanding: () => forkController.hasPendingLanding,
    checkActive,
    checkFatal: options.checkFatal,
    parkIfStopped: options.parkIfStopped,
    interrupted: () => options.executorSignal?.(0, 0) ?? 0,
    signal: (sig, mode) => options.executorSignal?.(sig, mode) ?? -WASI_ENOSYS,
    defaultSignal: (sig) => {
      options.defaultSignal(sig)
      return 0
    },
    signalMask: () => -WASI_ENOSYS,
    signalPending: () => -WASI_ENOSYS,
    claimSignal: () => -WASI_ENOSYS,
    sigsuspend: () => -WASI_ENOSYS,
    sigtimedwait: () => -WASI_ENOSYS,
  }
  const signalHandlers = createSignalHandlers(() => signalBackend)
  const forkImports = forkController.buildForkImports(options.fatal)
  const unsupportedSleep = () => {
    forkController.assertNotLanding()
    checkActive()
    return -WASI_ENOSYS
  }
  const imports: Record<string, (...args: number[]) => number | void> = {
    fd_reopen: (
      fd: number,
      oflags: number,
      fdflags: number,
      base: number | bigint,
      out: number,
    ) => {
      forkController.assertNotLanding()
      checkActive()
      return options.wasi()!.fdReopen(fd, oflags, fdflags, BigIntConstructor(base), out)
    },
    fd_kind: (fd) => {
      forkController.assertNotLanding()
      checkActive()
      return options.wasi()!.descriptors.kind(fd! >>> 0)
    },
    ppoll: (inPtr, outPtr, nsubs, neventsPtr, sigmaskPtr) => {
      forkController.assertNotLanding()
      checkActive()
      const result = runMaskedPoll(
        options.wasi()!.state,
        signalBackend,
        inPtr! >>> 0,
        outPtr! >>> 0,
        nsubs! >>> 0,
        neventsPtr! >>> 0,
        sigmaskPtr! >>> 0,
      )
      checkActive()
      return result
    },
    inherited_fd: (index) => {
      forkController.assertNotLanding()
      checkActive()
      if (forkController.inChildMode) return -WASI_ENOSYS
      return options.inherited()[index! >>> 0] ?? -WASI_ENOENT
    },
    // Without sleep, both waits are the plain operations.
    [WasmSleepImport.READ]: (fd, iovs, count, out) => {
      forkController.assertNotLanding()
      checkActive()
      const result = plainRead(options.wasi()!, fd! >>> 0, iovs! >>> 0, count! >>> 0, out! >>> 0)
      checkActive()
      return result
    },
    [WasmSleepImport.PPOLL]: (subs, events, count, out, mask) =>
      imports.ppoll!(subs!, events!, count!, out!, mask!),
    [WasmSleepImport.RESERVE]: (_arena, _length) => unsupportedSleep(),
    [WasmSleepImport.RESUME]: unsupportedSleep,
    ...forkImports,
    ...signalHandlers,
  }
  return {
    imports,
    attachSignalBackend(next: SignalHandlerBackend): void {
      if (next === signalBackend) return
      signalBackend = next
    },
  }
}
