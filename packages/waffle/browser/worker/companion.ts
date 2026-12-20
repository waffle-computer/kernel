import {
  COMPANION_PREPARE_DEADLINE_MS,
  COMPANION_TRANSFER_HEADER_BYTES,
  COMPANION_TRANSFER_HEADER_WORDS,
  COMPANION_TRANSFER_PAYLOAD_BYTES,
  CompanionTransferState,
  CompanionTransferWord,
  MAX_COMPANION_BYTES,
} from "../../core/control/companion-transfer.js"
import { EAGAIN, ENOMEM, ENOSYS } from "../../core/control/errno.js"
import {
  RestartClass,
  RestartError,
  runInterruptibleImport,
  type SignalDispatcherHandle,
} from "../../core/control/signal-restart.js"
import { ContinuationAbi as abi } from "../../interrupt/continuation-abi.js"
import {
  WASM_FATAL_IMPORT,
  WASM_MEMORY_NAME,
  WasmImportModule,
  WasmWaitImport,
} from "../../memory/wasm-format.js"
import { isOwnerFaulted } from "../../proc/control.js"
import {
  Int32ArrayConstructor,
  Uint8ArrayConstructor,
  WasmInstanceConstructor,
  WasmModuleConstructor,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsStore,
  atomicsWait,
  isFailedAllocation,
  objectCreate,
  objectFreeze,
  objectKeys,
  performanceNow,
  rethrowStackExhaustion,
  stringSlice,
  typedArrayCopy,
  wasmInstanceExports,
  wasmTableLength,
  wasmTableSet,
} from "../../proc/intrinsics.js"
import type { RuntimeWorkerHost } from "./contracts.js"
import { WorkerMessageType } from "./message-types.js"

/** A validated, instantiated companion module paired with its exact lazy copy ordinals. */
export interface BoundCompanion {
  readonly instance: WebAssembly.Instance
  readonly exports: WebAssembly.Instance["exports"]
  readonly ordinals: readonly number[]
}

/** Shared restricted boundary callbacks reused by both `main` and companion instances. */
export interface CompanionHostCallbacks {
  readonly memory: WebAssembly.Memory
  readonly fatal: (...args: number[]) => unknown
  readonly wait32?: (...args: number[]) => unknown
  readonly wait64?: (...args: number[]) => unknown
}

const RESERVED_PREFIX = abi.companion.reserved_export_prefix
const RESERVED_PREFIX_LEN = RESERVED_PREFIX.length
const COPY_EXPORT_PREFIX = abi.companion.copy_export_prefix

/** Build the companion's null-prototype import object from `main` and restricted host callbacks. */
export function buildCompanionImports(
  mainInstance: WebAssembly.Instance,
  host: CompanionHostCallbacks,
): WebAssembly.Imports {
  const imports: WebAssembly.Imports = objectCreate(null)
  const env: Record<string, WebAssembly.ImportValue> = objectCreate(null)
  env[WASM_MEMORY_NAME] = host.memory
  imports[WasmImportModule.Env] = env

  const proc: Record<string, WebAssembly.ImportValue> = objectCreate(null)
  proc[WASM_FATAL_IMPORT] = host.fatal
  if (host.wait32 && host.wait64) {
    proc[WasmWaitImport.Wait32] = host.wait32
    proc[WasmWaitImport.Wait64] = host.wait64
  }
  imports[WasmImportModule.RuntimeProc] = proc

  const mainNamespace: Record<string, WebAssembly.ImportValue> = objectCreate(null)
  const mainExports = wasmInstanceExports(mainInstance)
  const names = objectKeys(mainExports)
  for (let i = 0; i < names.length; i++) {
    const name = names[i]!
    if (stringSlice(name, 0, RESERVED_PREFIX_LEN) !== RESERVED_PREFIX) continue
    mainNamespace[name] = mainExports[name]!
  }
  imports[abi.companion.main_module] = mainNamespace
  return imports
}

/** Instantiate `module` and verify it exports a callable function for every ordinal in `ordinals`. */
export function instantiateBoundCompanion(
  module: WebAssembly.Module,
  imports: WebAssembly.Imports,
  ordinals: readonly number[],
): BoundCompanion {
  const instance = new WasmInstanceConstructor(module, imports)
  const exports = wasmInstanceExports(instance)
  for (let i = 0; i < ordinals.length; i++) {
    const ordinal = ordinals[i]!
    const fn = exports[`${COPY_EXPORT_PREFIX}${ordinal}`]
    if (typeof fn !== "function") {
      throw new TypeError(`companion missing copy export ${COPY_EXPORT_PREFIX}${ordinal}`)
    }
  }
  return { instance, exports, ordinals }
}

/** Read `main`'s exported `__wafflify_copies` table via captured intrinsics. */
export function copiesTableOf(mainInstance: WebAssembly.Instance): WebAssembly.Table | undefined {
  const candidate = wasmInstanceExports(mainInstance)[abi.exports.copies_table]
  if (!candidate || typeof candidate !== "object") return undefined
  return candidate as WebAssembly.Table
}

const EMPTY_ORDINALS: readonly number[] = objectFreeze([])

/** Tracks the installed prefix of a validated lazy ordinal list without array growth. */
export interface InstalledLazySlots {
  ordinals: readonly number[]
  count: number
}

export function emptyInstalledLazySlots(): InstalledLazySlots {
  return { ordinals: EMPTY_ORDINALS, count: 0 }
}

/**
 * Install every lazy slot in `bound` into `table` via captured `WebAssembly.Table.prototype.set`.
 * Tracks the installed prefix by count before each write so rollback clears every written slot
 * without allocating or growing an array across repeated forks.
 */
export function installLazySlots(
  table: WebAssembly.Table,
  bound: BoundCompanion,
  installed: InstalledLazySlots,
): void {
  const length = wasmTableLength(table)
  const ordinals = bound.ordinals
  for (let i = 0; i < ordinals.length; i++) {
    const ordinal = ordinals[i]!
    if (ordinal < 0 || ordinal >= length) {
      throw new RangeError(`lazy ordinal ${ordinal} outside copies table`)
    }
  }
  if (installed.count > 0) clearLazySlots(table, installed)
  const exports = bound.exports
  installed.ordinals = ordinals
  installed.count = 0
  try {
    for (let i = 0; i < ordinals.length; i++) {
      const ordinal = ordinals[i]!
      const fn = exports[`${COPY_EXPORT_PREFIX}${ordinal}`]!
      installed.count = i + 1
      wasmTableSet(table, ordinal, fn)
    }
  } catch (error) {
    clearLazySlots(table, installed)
    throw error
  }
}

/** Clear every currently installed lazy slot back to `null` (never touching eager slots). */
export function clearLazySlots(
  table: WebAssembly.Table | undefined,
  installed: InstalledLazySlots,
): void {
  const count = installed.count
  const ordinals = installed.ordinals
  if (!table || count === 0) {
    installed.count = 0
    return
  }
  const length = wasmTableLength(table)
  for (let i = count - 1; i >= 0; i--) {
    const ordinal = ordinals[i]!
    if (ordinal >= 0 && ordinal < length) wasmTableSet(table, ordinal, null)
  }
  installed.count = 0
}

const ReceiveKind = objectFreeze({
  BYTES: "bytes",
  ERRNO: "errno",
  INTERRUPTED: "interrupted",
  WAIT: "wait",
  CONTINUE: "continue",
} as const)

const ChunkStepKind = objectFreeze({
  ERRNO: "errno",
  OK: "ok",
} as const)

type ReceiveResult =
  | { readonly kind: typeof ReceiveKind.BYTES; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly kind: typeof ReceiveKind.ERRNO; readonly errno: number }
  | { readonly kind: typeof ReceiveKind.INTERRUPTED }

interface ReceiveParams {
  readonly sab: SharedArrayBuffer
  readonly parkLane: SharedArrayBuffer
  readonly post: RuntimeWorkerHost["postMessage"]
  readonly requestId: number
  readonly deadlineMs: number
  readonly checkActive: () => void
  readonly ownerFault?: SharedArrayBuffer
  readonly threaded: boolean
  readonly shouldInterruptWait: (park: Int32Array) => boolean
}

interface ReceiveProgress {
  expectedSeq: number
  totalLen: number
  received: number
  output: Uint8Array<ArrayBuffer> | undefined
}

type PollOutcome =
  | { readonly kind: typeof ReceiveKind.WAIT }
  | { readonly kind: typeof ReceiveKind.CONTINUE }
  | ReceiveResult

function cancelTransfer(
  header: Int32Array,
  post: RuntimeWorkerHost["postMessage"],
  requestId: number,
): void {
  if (atomicsLoad(header, CompanionTransferWord.REQUEST_ID) === requestId) {
    atomicsStore(header, CompanionTransferWord.STATE, CompanionTransferState.CANCELLED)
  }
  post({ type: WorkerMessageType.COMPANION_CANCEL, requestId })
}

function pollTransferHeader(
  header: Int32Array,
  payload: Uint8Array,
  requestId: number,
  progress: ReceiveProgress,
  post: RuntimeWorkerHost["postMessage"],
): PollOutcome {
  if (atomicsLoad(header, CompanionTransferWord.REQUEST_ID) !== requestId)
    return { kind: ReceiveKind.WAIT }
  const state = atomicsLoad(header, CompanionTransferWord.STATE)
  if (state === CompanionTransferState.FAILED) {
    const errno = atomicsLoad(header, CompanionTransferWord.ERRNO)
    return { kind: ReceiveKind.ERRNO, errno: errno > 0 ? errno : EAGAIN }
  }
  if (state === CompanionTransferState.CANCELLED) return { kind: ReceiveKind.ERRNO, errno: EAGAIN }
  if (state !== CompanionTransferState.CHUNK_READY) return { kind: ReceiveKind.WAIT }
  const step = consumeChunk(header, payload, requestId, progress)
  if (step.kind === ChunkStepKind.ERRNO) return { kind: ReceiveKind.ERRNO, errno: step.errno }
  post({
    type: WorkerMessageType.COMPANION_ACK,
    requestId,
    chunkSeq: progress.expectedSeq - 1,
  })
  if (step.done) return { kind: ReceiveKind.BYTES, bytes: progress.output! }
  return { kind: ReceiveKind.CONTINUE }
}

function receiveCompanionOnce(params: ReceiveParams): ReceiveResult {
  const header = new Int32ArrayConstructor(params.sab, 0, COMPANION_TRANSFER_HEADER_WORDS)
  const payload = new Uint8ArrayConstructor(
    params.sab,
    COMPANION_TRANSFER_HEADER_BYTES,
    COMPANION_TRANSFER_PAYLOAD_BYTES,
  )
  const park = new Int32ArrayConstructor(params.parkLane, 0, 1)
  const requestId = params.requestId
  const deadline = performanceNow() + params.deadlineMs
  const progress: ReceiveProgress = { expectedSeq: 0, totalLen: 0, received: 0, output: undefined }
  let transferDone = false

  params.post({ type: WorkerMessageType.COMPANION_PREPARE, requestId })
  try {
    for (;;) {
      const parkSeq = atomicsLoad(park, 0)
      params.checkActive()
      if (params.ownerFault && isOwnerFaulted(params.ownerFault))
        return { kind: ReceiveKind.ERRNO, errno: EAGAIN }
      if (!params.threaded && params.shouldInterruptWait(park))
        return { kind: ReceiveKind.INTERRUPTED }
      const polled = pollTransferHeader(header, payload, requestId, progress, params.post)
      if (polled.kind === ReceiveKind.BYTES) {
        transferDone = true
        return polled
      }
      if (polled.kind === ReceiveKind.ERRNO || polled.kind === ReceiveKind.INTERRUPTED)
        return polled
      if (polled.kind === ReceiveKind.CONTINUE) continue
      const remaining = deadline - performanceNow()
      if (remaining <= 0) return { kind: ReceiveKind.ERRNO, errno: EAGAIN }
      atomicsWait(park, 0, parkSeq, remaining)
    }
  } finally {
    if (!transferDone) cancelTransfer(header, params.post, requestId)
  }
}

type ChunkStep =
  | { readonly kind: typeof ChunkStepKind.ERRNO; readonly errno: number }
  | { readonly kind: typeof ChunkStepKind.OK; readonly done: boolean }

function consumeChunk(
  header: Int32Array,
  payload: Uint8Array,
  requestId: number,
  progress: ReceiveProgress,
): ChunkStep {
  const seq = atomicsLoad(header, CompanionTransferWord.CHUNK_SEQ)
  const chunkLen = atomicsLoad(header, CompanionTransferWord.CHUNK_LEN)
  const declaredTotal = atomicsLoad(header, CompanionTransferWord.TOTAL_LEN)
  if (
    seq !== progress.expectedSeq ||
    declaredTotal <= 0 ||
    declaredTotal > MAX_COMPANION_BYTES ||
    chunkLen <= 0 ||
    chunkLen > COMPANION_TRANSFER_PAYLOAD_BYTES
  )
    return { kind: ChunkStepKind.ERRNO, errno: EAGAIN }
  if (progress.expectedSeq === 0) {
    progress.totalLen = declaredTotal
    try {
      progress.output = new Uint8ArrayConstructor(declaredTotal)
    } catch (error) {
      rethrowStackExhaustion(error)
      return { kind: ChunkStepKind.ERRNO, errno: isFailedAllocation(error) ? ENOMEM : EAGAIN }
    }
  } else if (declaredTotal !== progress.totalLen || !progress.output) {
    return { kind: ChunkStepKind.ERRNO, errno: EAGAIN }
  }
  if (progress.received + chunkLen > progress.totalLen)
    return { kind: ChunkStepKind.ERRNO, errno: EAGAIN }
  typedArrayCopy(progress.output, progress.received, payload, 0, chunkLen)
  const nextReceived = progress.received + chunkLen
  const done = nextReceived === progress.totalLen
  const nextState = done ? CompanionTransferState.DONE : CompanionTransferState.CHUNK_ACK
  if (
    atomicsLoad(header, CompanionTransferWord.REQUEST_ID) !== requestId ||
    atomicsCompareExchange(
      header,
      CompanionTransferWord.STATE,
      CompanionTransferState.CHUNK_READY,
      nextState,
    ) !== CompanionTransferState.CHUNK_READY
  )
    return { kind: ChunkStepKind.ERRNO, errno: EAGAIN }
  progress.received = nextReceived
  progress.expectedSeq += 1
  return { kind: ChunkStepKind.OK, done }
}

export interface PrepareCompanionParams {
  readonly mainInstance: WebAssembly.Instance
  readonly table: WebAssembly.Table
  readonly host: CompanionHostCallbacks
  readonly ordinals: readonly number[]
  readonly installed: InstalledLazySlots
  readonly warmModule?: WebAssembly.Module
  readonly transferSab?: SharedArrayBuffer
  readonly parkLane: SharedArrayBuffer
  readonly post: RuntimeWorkerHost["postMessage"]
  readonly nextRequestId: () => number
  readonly deadlineMs?: number
  readonly checkActive: () => void
  readonly ownerFault?: SharedArrayBuffer
  readonly threaded: boolean
  readonly dispatcher: SignalDispatcherHandle & {
    shouldInterruptWait(park: Int32Array): boolean
  }
}

export type PrepareCompanionOutcome =
  | { readonly ok: true; readonly bound: BoundCompanion }
  | { readonly ok: false; readonly errno: number }

/**
 * Compile (if cold), instantiate, validate, and install complete lazy slot bindings for the
 * parent Worker before `client.continuationReserve()` and before `wafflify.suspend` unwinds.
 */
export function prepareParentCompanion(params: PrepareCompanionParams): PrepareCompanionOutcome {
  if (params.warmModule) {
    return bindAndInstallModule(
      params.warmModule,
      params.mainInstance,
      params.table,
      params.host,
      params.ordinals,
      params.installed,
    )
  }
  if (!params.transferSab) return { ok: false, errno: EAGAIN }
  const sab = params.transferSab
  const deadlineMs = params.deadlineMs ?? COMPANION_PREPARE_DEADLINE_MS
  let receivedBytes: Uint8Array<ArrayBuffer> | undefined
  const attempt = (): number => {
    const result = receiveCompanionOnce({
      sab,
      parkLane: params.parkLane,
      post: params.post,
      requestId: params.nextRequestId(),
      deadlineMs,
      checkActive: params.checkActive,
      ownerFault: params.ownerFault,
      threaded: params.threaded,
      shouldInterruptWait: (park) => params.dispatcher.shouldInterruptWait(park),
    })
    if (result.kind === ReceiveKind.INTERRUPTED) throw new RestartError(RestartClass.NOINTR)
    if (result.kind === ReceiveKind.ERRNO) return -result.errno
    receivedBytes = result.bytes
    return 0
  }
  const rc = params.threaded
    ? attempt()
    : runInterruptibleImport(params.dispatcher, attempt, () => -ENOSYS, { postEffect: false })
  if (rc < 0) {
    if (!params.threaded) params.dispatcher.dispatchAfterEffect()
    return { ok: false, errno: -rc }
  }
  if (!receivedBytes) return { ok: false, errno: EAGAIN }
  // Transfer is now DONE; compile, instantiate, validate, and install slots separately so any
  // post-transfer link failure still cleans up installed slots and returns -ENOMEM / -EAGAIN.
  let compiled: WebAssembly.Module
  try {
    compiled = new WasmModuleConstructor(receivedBytes)
  } catch (error) {
    rethrowStackExhaustion(error)
    return { ok: false, errno: isFailedAllocation(error) ? ENOMEM : EAGAIN }
  }
  return bindAndInstallModule(
    compiled,
    params.mainInstance,
    params.table,
    params.host,
    params.ordinals,
    params.installed,
  )
}

function bindAndInstallModule(
  module: WebAssembly.Module,
  mainInstance: WebAssembly.Instance,
  table: WebAssembly.Table,
  host: CompanionHostCallbacks,
  ordinals: readonly number[],
  installed: InstalledLazySlots,
): PrepareCompanionOutcome {
  try {
    const imports = buildCompanionImports(mainInstance, host)
    const bound = instantiateBoundCompanion(module, imports, ordinals)
    installLazySlots(table, bound, installed)
    return { ok: true, bound }
  } catch (error) {
    rethrowStackExhaustion(error)
    clearLazySlots(table, installed)
    return { ok: false, errno: isFailedAllocation(error) ? ENOMEM : EAGAIN }
  }
}
