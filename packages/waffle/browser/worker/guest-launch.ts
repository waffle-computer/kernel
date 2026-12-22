import type { ContinuationCompletion } from "./continuation-types.js"
import { EBADF, EISDIR } from "../../core/control/errno.js"
import type { Stream, Wasi } from "../../core/index.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { RIGHT_FD_WRITE } from "../../core/rights.js"
import { writeAll } from "../../core/wasi/chunks.js"
import { WasmJsKind } from "../../memory/wasm-format.js"
import type { ProcessABI } from "../../proc/abi.js"
import type { SignalDispatcher } from "../../proc/abi/signal-dispatcher.js"
import { reflectApply, typedArrayBuffer, typedArrayLength } from "../../proc/intrinsics.ts"
import { ExecutableFormatError } from "../../proc/start-failure.js"
import type { VfsRuntimeClient as FilesystemClient } from "../../vfs/runtime-bridge.js"
import type { TerminalOutputWriter } from "../terminal-output.js"
import type { CommandContinuation } from "./continuation.js"
import type {
  RuntimeWorkerHost,
  RuntimeWorkerMessage,
  RuntimeWorkerRequest,
  WorkerBindingsContext,
  WorkerExecutionContext,
  WorkerExecutor,
  WorkerResult,
  WorkerSetupContext,
  WorkerTerminalEvent,
} from "./contracts.js"
import { runThreadEntry } from "./thread-entry.js"
import { entryMemory, type GroupAttachment, writeWorkerFile } from "./job-stop.js"
import { bindImportedMemory, type createWorkerMemorySampler, startStep } from "./memory.js"
import { OutputStream, WorkerMessageType } from "./message-types.js"

/**
 * Links guest WASI/group/executor imports, preserving original imported memories and sampling
 * linear memory capacity across import calls.
 */
export function prepareWorkerGuestImports<R extends RuntimeWorkerRequest>(options: {
  readonly module: WebAssembly.Module
  readonly wasi: Wasi
  readonly groupMember: GroupAttachment
  readonly memorySampler: ReturnType<typeof createWorkerMemorySampler> | undefined
  readonly executor: WorkerExecutor<R>
  readonly bindingsContext: WorkerBindingsContext<R>
  readonly bindMemory: (memory: WebAssembly.Memory) => void
  readonly isDone: () => boolean
}): WebAssembly.Imports | undefined {
  const {
    module,
    wasi,
    groupMember,
    memorySampler,
    executor,
    bindingsContext,
    bindMemory,
    isDone,
  } = options
  // A group member's PIE image imports the shared memory, its own table, bases and stack.
  const imports = wasi.imports(module, groupMember.bindings(module))
  const leave = (error: unknown) => wasi.leave(error)
  // Linking binds WASI views for a real Wasm start section, which runs inside instantiation.
  // Snapshot before a hook can mutate in place; memory replacement cannot preserve those views.
  const memories = executor.imports
    ? WebAssembly.Module.imports(module)
        .filter((entry) => entry.kind === WasmJsKind.Memory)
        .map((entry) => ({ ...entry, memory: imports[entry.module]?.[entry.name] }))
    : undefined
  // A custom executor may add imports for modules other than req.module. Observe the
  // bootstrap-owned functions before policy hooks, then preserve their complete result.
  const prepared = executor.instantiate
    ? (memorySampler?.imports(module, imports, leave) ?? imports)
    : imports
  const linked = executor.imports?.(prepared, bindingsContext) ?? prepared
  if (isDone()) return undefined
  if (memories?.some((entry) => linked[entry.module]?.[entry.name] !== entry.memory)) {
    throw new TypeError("executor imports hook cannot replace imported memory")
  }
  bindImportedMemory(module, linked, bindMemory)
  const instanceImports = executor.instantiate
    ? linked
    : (memorySampler?.imports(module, linked, leave) ?? linked)
  startStep(memorySampler, "instantiating")
  return instanceImports
}

/** Binds instantiated guest memory and `_start` / signal exports and records instantiate timing. */
export function bindWorkerGuestInstance<R extends RuntimeWorkerRequest>(options: {
  readonly instance: WebAssembly.Instance
  readonly context: WorkerSetupContext<R>
  readonly wasi: Wasi
  readonly process: ProcessABI | undefined
  readonly groupMember: GroupAttachment
  readonly signalDispatcher: SignalDispatcher | undefined
  readonly bindMemory: (memory: WebAssembly.Memory) => void
  readonly checkActive: () => void
  readonly postToHost: (message: RuntimeWorkerMessage, transfer?: Transferable[]) => void
  readonly durationMs: number
}): WorkerExecutionContext<R> {
  const {
    instance,
    context,
    wasi,
    process,
    groupMember,
    signalDispatcher,
    bindMemory,
    checkActive,
    postToHost,
    durationMs,
  } = options
  checkActive()
  bindMemory(entryMemory(instance, groupMember.memory))
  if (typeof instance.exports._start !== "function")
    throw new ExecutableFormatError("guest has no _start entry point")
  signalDispatcher?.bind(instance.exports.__waffle_signal_dispatch)
  postToHost({
    type: WorkerMessageType.PHASE,
    name: "instantiate",
    duration: durationMs,
  })
  return { ...context, wasi, instance, process }
}

/** Initializes the executor, enters `_start`, attaches terminal error listeners, and runs it. */
export function launchWorkerGuest<R extends RuntimeWorkerRequest>(options: {
  readonly executor: WorkerExecutor<R>
  readonly executionContext: WorkerExecutionContext<R>
  readonly instance: WebAssembly.Instance
  readonly wasi: Wasi
  readonly host: RuntimeWorkerHost
  readonly addListener: RuntimeWorkerHost["addEventListener"] | undefined
  readonly onError: (event: WorkerTerminalEvent) => void
  readonly onRejection: (event: WorkerTerminalEvent) => void
  readonly enter: () => void
  readonly checkActive: () => void
  readonly isDone: () => boolean
}) {
  const {
    executor,
    executionContext,
    instance,
    wasi,
    host,
    addListener,
    onError,
    onRejection,
    enter,
    checkActive,
    isDone,
  } = options
  checkActive()
  executor.initialize?.(executionContext)
  if (isDone()) return
  checkActive()
  const exited = wasi.launch(instance, enter)
  if (addListener) reflectApply(addListener, host, ["error", onError])
  if (addListener) reflectApply(addListener, host, ["unhandledrejection", onRejection])
  return { completion: executor.run(executionContext, exited) }
}

/**
 * Default terminal output writer and fd-aware stdio write helper for worker setup.
 * Default terminal descriptions post directly without recursing through live fds.
 */
export function createWorkerStdioWriters(options: {
  readonly checkActive: () => void
  readonly hostOutput: TerminalOutputWriter | undefined
  readonly postToHost: (message: RuntimeWorkerMessage, transfer?: Transferable[]) => void
  readonly getWasi: () => Wasi | null
  readonly stdio: Partial<Record<0 | 1 | 2, Stream | null>> | undefined
  readonly fs: FilesystemClient
}) {
  const { checkActive, hostOutput, postToHost, getWasi, stdio, fs } = options
  const output = (type: OutputStream, data: Uint8Array): number => {
    checkActive()
    const target = type === OutputStream.STDERR ? 2 : 1
    if (hostOutput) return hostOutput.write(target, [data])
    postToHost({ type, data }, [typedArrayBuffer(data) as ArrayBuffer])
    return typedArrayLength(data)
  }
  const write = (type: OutputStream, data: Uint8Array): number => {
    checkActive()
    const fd = type === OutputStream.STDERR ? 2 : 1
    const wasi = getWasi()
    if (!wasi) {
      const stream = stdio?.[fd]
      if (stream) return stream.write([data])
      return output(type, data)
    }
    const descriptor = wasi.descriptors.get(fd)
    if (!descriptor || (descriptor.rightsBase & RIGHT_FD_WRITE) === 0n) return -EBADF
    const resource = descriptor.resource
    if (resource.kind === NodeKinds.PATH) return -EBADF
    if (resource.kind === NodeKinds.DIRECTORY) return -EISDIR
    // Like preview1, an empty write neither appends nor moves the shared file cursor.
    if (!typedArrayLength(data)) return 0
    if (resource.kind !== NodeKinds.FILE) return writeAll([data], (rest) => resource.write(rest))
    return writeWorkerFile(fs, resource, data, false)
  }
  const post = (type: OutputStream, data: Uint8Array) =>
    write(type, data) === typedArrayLength(data)
  return { output, post }
}

/** Runs an instantiated guest: a secondary thread enters `wasi_thread_start`, a main image its command. */
export async function runWorkerGuest<R extends RuntimeWorkerRequest>(options: {
  readonly req: R
  readonly continuation: CommandContinuation | undefined
  readonly wasi: Wasi
  readonly instance: WebAssembly.Instance
  readonly executionContext: WorkerExecutionContext<R>
  readonly enter: () => void
  readonly launchGuest: () => { readonly completion: number | Promise<number> } | undefined
  readonly finish: (result: WorkerResult) => void
  readonly finishCommand: (completion: ContinuationCompletion) => void
  readonly postToHost: (message: RuntimeWorkerMessage, transfer?: Transferable[]) => void
  readonly checkActive: () => void
  readonly checkFatal: () => void
  readonly startClock: () => void
  readonly parkWhileJobStopped: () => void
}): Promise<void> {
  const {
    req,
    continuation,
    wasi,
    instance,
    enter,
    launchGuest,
    finish,
    postToHost,
    checkActive,
    checkFatal,
    startClock,
    parkWhileJobStopped,
  } = options
  if (req.threadEntry) {
    finish(
      runThreadEntry({
        continuation,
        wasi,
        instance,
        entry: req.threadEntry,
        parkLane: req.parkLane!,
        reportStarted: () => postToHost({ type: WorkerMessageType.THREAD_STARTED }),
        checkActive,
        entering: () => {
          startClock()
          parkWhileJobStopped()
          checkFatal()
        },
      }),
    )
    return
  }
  if (continuation) {
    options.finishCommand(continuation.complete(wasi.launch(instance, enter)))
    return
  }
  const launched = launchGuest()
  if (!launched) return
  const { completion } = launched
  // Synchronous commands claim their result before guest-scheduled microtasks can run.
  finish({ code: typeof completion === "number" ? completion : await completion })
}
