import { RestoreKind } from "./contracts.js"
import { moduleNeedsFilesystemExtension } from "../../core/wasi.js"
import { startWorkerLifetime, type WorkerLifetimeReply } from "../../core/worker-exit-lock.js"
import { WasiThreads, WasmImportModule, WasmWaitImport } from "../../memory/wasm-format.js"
import { ExecutableFormatError } from "../../proc/start-failure.js"
import type {
  HostProgramExecutor,
  RuntimeWorkerHost,
  RuntimeWorkerRequest,
  WorkerBootstrapLoads,
  WorkerExecutor,
} from "./contracts.js"
import { holdGuest } from "./held-guest.js"
import { captureWorkerHost } from "./host-hooks.js"
import { WorkerMessageType } from "./message-types.js"
import type { ImagePreload } from "./preload.js"
import { canResumeCommand } from "./preview1.js"
import type { SupervisedWaitImage } from "./supervised-waits.js"

export type LibcProfileModule = typeof import("../../core/wasi/libc-profile.js")

export function loadWorkerLibcProfile(
  module: WebAssembly.Module,
): Promise<LibcProfileModule> | undefined {
  if (!moduleNeedsFilesystemExtension(module)) return undefined
  const loading = import("../../core/wasi/libc-profile.js")
  loading.catch(() => {})
  return loading
}

/**
 * Kick off all lazy Worker bootstrap modules concurrently alongside `processModules` and
 * `relays`, while keeping programs that never fork, sleep or use the libc profile free of those
 * chunks.
 */
export function loadBootstrapModules<R extends RuntimeWorkerRequest>(
  req: R,
  executor: WorkerExecutor<R> | HostProgramExecutor<R>,
  loads: WorkerBootstrapLoads,
  background: (Promise<unknown> | undefined)[],
) {
  const processModules = requestedProcessModules(req, loads.loadProcessClient)
  const supervisedWaits = loadSupervisedWaits(req)
  const continuation = canResumeCommand(req, executor) ? import("./continuation.js") : undefined
  const restore = req.continuation?.restore && continuation ? import("./restore.js") : undefined
  const sleep = req.sleepControl && continuation ? import("./sleep.js") : undefined
  const libcProfile = executor.kind !== "host" ? loadWorkerLibcProfile(req.module) : undefined
  continuation?.catch(() => {})
  restore?.catch(() => {})
  sleep?.catch(() => {})
  background.push(
    processModules?.client,
    processModules?.host,
    supervisedWaits,
    continuation,
    restore,
    sleep,
    libcProfile,
  )
  return { processModules, supervisedWaits, continuation, restore, sleep, libcProfile }
}

/**
 * Whether this Worker runs a threaded process image (as opposed to an ordinary process or a
 * non-threaded shared-memory image). Prefer the broker's explicit flag when present.
 */
export function isThreadedWorkerRequest(req: RuntimeWorkerRequest): boolean {
  if (req.threaded !== undefined) return req.threaded
  if (req.threadEntry !== undefined) return true
  if (req.sharedMemory === undefined) return false
  return WebAssembly.Module.imports(req.module).some(
    (entry) => entry.module === WasiThreads.Module && entry.name === WasiThreads.Spawn,
  )
}

/** Lifetime handshake and process modules started by a preload and consumed by bootstrap. */
let preloadedLifetime: Promise<void> | undefined
let preloadedModules:
  | { readonly ttyRelay: boolean; readonly loading: ReturnType<typeof loadProcessModulesFor> }
  | undefined

function armPreloadedLifetime(
  lifetime: RuntimeWorkerRequest["lifetime"],
  send: (reply: WorkerLifetimeReply) => void,
): void {
  if (lifetime === undefined || preloadedLifetime !== undefined) return
  preloadedLifetime = startWorkerLifetime(lifetime, send)
}

/**
 * Start an unassigned Worker's lifetime handshake and process-module fetches without awaiting them
 * here so a failed speculative fetch reaches the accepted bootstrap's own startup error path.
 * `shared` says whether its image will be a threaded one.
 */
function startPreload(
  lifetime: RuntimeWorkerRequest["lifetime"],
  send: (reply: WorkerLifetimeReply) => void,
  shared: boolean,
  loadModules: (
    shared: boolean,
  ) => ReturnType<typeof loadProcessModulesFor> = loadProcessModulesFor,
): void {
  armPreloadedLifetime(lifetime, send)
  preloadedModules = { ttyRelay: shared, loading: loadModules(shared) }
}

/**
 * Clean built-in main Worker spare: starts only the private lifetime handshake without selecting
 * process modules or committing to a guest mode ahead of assignment.
 */
export function preloadMain(
  lifetime: RuntimeWorkerRequest["lifetime"],
  send?: (reply: WorkerLifetimeReply) => void,
): void {
  const post = send ?? captureWorkerHost(globalThis as unknown as RuntimeWorkerHost).postToHost
  armPreloadedLifetime(lifetime, post)
}

/** The entry has no process or allocation grant until its bootstrap arrives. */
export function preloadThread(
  lifetime: RuntimeWorkerRequest["lifetime"],
  loadModules: (
    shared: boolean,
  ) => ReturnType<typeof loadProcessModulesFor> = loadProcessModulesFor,
): void {
  const { postToHost } = captureWorkerHost(globalThis as unknown as RuntimeWorkerHost)
  startPreload(lifetime, postToHost, true, loadModules)
}

/**
 * Give the program of an `exec` its memory while the old one can still carry on. The bootstrap that
 * follows enters this instance.
 */
export function preloadImage(
  { lifetime, module }: ImagePreload,
  options?: {
    readonly send?: (message: unknown) => void
    readonly loadModules?: (shared: boolean) => ReturnType<typeof loadProcessModulesFor>
  },
): void {
  const post =
    options?.send ?? captureWorkerHost(globalThis as unknown as RuntimeWorkerHost).postToHost
  startPreload(lifetime, post, false, options?.loadModules)
  post({ type: WorkerMessageType.IMAGE_PRELOADED, errno: holdGuest(module) })
}

export function takeLifetimeReady(
  lifetime: RuntimeWorkerRequest["lifetime"],
  send: (reply: WorkerLifetimeReply) => void,
): Promise<void> | undefined {
  const inherited = preloadedLifetime
  preloadedLifetime = undefined
  if (inherited !== undefined) return inherited
  return startWorkerLifetime(lifetime, send)
}

export function requestedProcessModules(
  req: RuntimeWorkerRequest,
  loadClient?: () => Promise<typeof import("../../proc/worker-client.js")>,
  loadFallback: typeof loadProcessModules = loadProcessModules,
) {
  const preloaded = preloadedModules
  preloadedModules = undefined
  if (!req.runtimeProcess) return null
  if (preloaded && preloaded.ttyRelay === needsTtyRelay(req) && !loadClient)
    return preloaded.loading
  return loadFallback(req, loadClient)
}
/**
 * The modules a runtime process needs, all requested at once: awaiting them one by one costs a
 * fetch round trip each. All resolve before the synchronous binding step. A restore can then
 * bind the live image inside fork_resume without yielding or re-entering the command.
 */
export function loadProcessModulesFor(
  ttyRelay: boolean,
  loadClient = () => import("../../proc/worker-client.js"),
) {
  const client = loadClient()
  const host = Promise.all([
    ttyRelay ? import("../../proc/tty/relayed.js") : undefined,
    import("../../proc/filesystem-codec.js"),
    import("../../proc/worker-pipes.js"),
    import("../../proc/abi.js"),
    import("../runtime-terminals.js"),
  ])
  client.catch(() => {})
  host.catch(() => {})
  return { client, host }
}

function needsTtyRelay(req: RuntimeWorkerRequest): boolean {
  return req.continuation?.restore?.kind === RestoreKind.SLEEP || isThreadedWorkerRequest(req)
}

function loadProcessModules(
  req: RuntimeWorkerRequest,
  loadClient = () => import("../../proc/worker-client.js"),
) {
  if (!req.runtimeProcess) return null
  return loadProcessModulesFor(needsTtyRelay(req), loadClient)
}

/**
 * The supervised-wait front-end, loaded only for a module the interrupt rewriter gave
 * `__waffle_wait32/64`, and bound to the image's park lane.
 */
export function loadSupervisedWaits(req: RuntimeWorkerRequest) {
  const imported = WebAssembly.Module.imports(req.module).some(
    (entry) =>
      entry.module === WasmImportModule.RuntimeProc && entry.name === WasmWaitImport.Wait32,
  )
  if (!imported) return undefined
  const parkLane = req.parkLane
  if (!parkLane) throw new ExecutableFormatError("supervised waits require the image's park lane")
  const loading = import("./supervised-waits.js").then(
    ({ createFrontEndWaitImports }) =>
      (image: Omit<SupervisedWaitImage, "parkLane">) =>
        createFrontEndWaitImports({ ...image, parkLane }),
  )
  loading.catch(() => {})
  return loading
}

/** `runtime_proc` functions: i32 and i64 parameters, and an i32 result or none. */
type ProcessImportTarget = Record<string, (...args: never[]) => number | void>

/** Add the loaded supervised waits to the image's `runtime_proc` imports, before linking. */
export function installSupervisedWaits(
  loading: Awaited<ReturnType<typeof loadSupervisedWaits>>,
  processImports: ProcessImportTarget,
  image: Omit<SupervisedWaitImage, "parkLane">,
): void {
  if (!loading) return
  const waits = loading(image)
  processImports[WasmWaitImport.Wait32] = waits[WasmWaitImport.Wait32]
  processImports[WasmWaitImport.Wait64] = waits[WasmWaitImport.Wait64]
}
