/**
 * Canonical built-in Preview 1 default-launcher Wasm ABI inventory and static binary validator.
 * Imports only the pure wasm-format constants (no runtime/worker/linker code). The interrupt
 * loader inspects each compiled module and records the verdict in
 * `core/wasi/preview1-abi-summary.ts`, so the inspector loads with the loader rather than at the
 * first spawn.
 */

import {
  CWD_ROUTE_IMPORT,
  WASM_FATAL_IMPORT,
  WASM_MEMORY_NAME,
  WasiThreads,
  WasmForkImport,
  WasmSleepImport,
  WasmImportModule,
  WasmWaitImport,
} from "../memory/wasm-format.ts"
import { isFailedAllocation } from "../proc/intrinsics/allocation.ts"
import {
  type DefaultLauncherAbiSummary,
  rememberDefaultLauncherAbi,
} from "./wasi/preview1-abi-summary.ts"

const I32 = 0x7f
const I64 = 0x7e

const WASM_SECTION = {
  Type: 1,
  Import: 2,
  Function: 3,
  Memory: 5,
  Export: 7,
} as const

const WASM_IMPORT_KIND = {
  Function: 0,
  Table: 1,
  Memory: 2,
  Global: 3,
  Tag: 4,
} as const

const WASM_EXPORT_KIND = {
  Function: 0,
  Memory: 2,
} as const

const WASM_TYPE_FUNC = 0x60
/** Memory limits flags of a private memory with a maximum. */
const WASM_LIMITS_WITH_MAXIMUM = 0x01
/** The same of a shared memory (the threads proposal's only shared form). */
const WASM_LIMITS_SHARED_WITH_MAXIMUM = 0x03
const WASM_HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00] as const
const START_EXPORT = "_start"

const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

export interface WasmFunctionSignature {
  readonly params: readonly number[]
  readonly results: readonly number[]
}

const fn = (params: readonly number[], results: readonly number[] = [I32]): WasmFunctionSignature =>
  Object.freeze({ params, results })

/** @public The program build tools read it. */
export const WASI_PREVIEW1_SIGNATURES: ReadonlyMap<string, WasmFunctionSignature> = new Map([
  ["args_sizes_get", fn([I32, I32])],
  ["args_get", fn([I32, I32])],
  ["environ_sizes_get", fn([I32, I32])],
  ["environ_get", fn([I32, I32])],
  ["clock_res_get", fn([I32, I32])],
  ["clock_time_get", fn([I32, I64, I32])],
  ["fd_advise", fn([I32, I64, I64, I32])],
  ["fd_allocate", fn([I32, I64, I64])],
  ["fd_close", fn([I32])],
  ["fd_datasync", fn([I32])],
  ["fd_sync", fn([I32])],
  ["fd_fdstat_get", fn([I32, I32])],
  ["fd_fdstat_set_flags", fn([I32, I32])],
  ["fd_fdstat_set_rights", fn([I32, I64, I64])],
  ["fd_filestat_get", fn([I32, I32])],
  ["fd_filestat_set_size", fn([I32, I64])],
  ["fd_filestat_set_times", fn([I32, I64, I64, I32])],
  ["fd_pread", fn([I32, I32, I32, I64, I32])],
  ["fd_pwrite", fn([I32, I32, I32, I64, I32])],
  ["fd_prestat_get", fn([I32, I32])],
  ["fd_prestat_dir_name", fn([I32, I32, I32])],
  ["fd_read", fn([I32, I32, I32, I32])],
  ["fd_readdir", fn([I32, I32, I32, I64, I32])],
  ["fd_renumber", fn([I32, I32])],
  ["fd_seek", fn([I32, I64, I32, I32])],
  ["fd_tell", fn([I32, I32])],
  ["fd_write", fn([I32, I32, I32, I32])],
  ["path_create_directory", fn([I32, I32, I32])],
  ["path_filestat_get", fn([I32, I32, I32, I32, I32])],
  ["path_filestat_set_times", fn([I32, I32, I32, I32, I64, I64, I32])],
  ["path_link", fn([I32, I32, I32, I32, I32, I32, I32])],
  ["path_open", fn([I32, I32, I32, I32, I32, I64, I64, I32, I32])],
  ["path_readlink", fn([I32, I32, I32, I32, I32, I32])],
  ["path_remove_directory", fn([I32, I32, I32])],
  ["path_rename", fn([I32, I32, I32, I32, I32, I32])],
  ["path_symlink", fn([I32, I32, I32, I32, I32])],
  ["path_unlink_file", fn([I32, I32, I32])],
  ["poll_oneoff", fn([I32, I32, I32, I32])],
  ["proc_exit", fn([I32], [])],
  ["proc_raise", fn([I32])],
  ["random_get", fn([I32, I32])],
  ["sched_yield", fn([])],
  ["sock_accept", fn([I32, I32, I32])],
  ["sock_recv", fn([I32, I32, I32, I32, I32, I32])],
  ["sock_send", fn([I32, I32, I32, I32, I32])],
  ["sock_shutdown", fn([I32, I32])],
])

/** @public Base `runtime_fs` plus the extensions the C library uses. */
export const RUNTIME_FS_SIGNATURES: ReadonlyMap<string, WasmFunctionSignature> = new Map([
  ["path_open_cooperative", fn([I32, I32, I32, I32, I32, I64, I64, I32, I64, I32])],
  ["fd_reopen_alias", fn([I32, I32, I32, I64, I32])],
  ["path_permissions_get", fn([I32, I32, I32, I32, I32])],
  ["path_filestat_set_mode", fn([I32, I32, I32, I32, I32])],
  ["fd_filestat_set_mode", fn([I32, I32])],
  ["path_realpath", fn([I32, I32, I32, I32, I32, I32])],
  ["path_probe", fn([I32, I32, I32, I32, I32])],
  ["watch_open", fn([I32, I32, I32])],
  ["watch_ready", fn([])],
  ["watch_read", fn([I32, I32, I32, I32])],
  ["watch_next", fn([I32, I32, I32, I32])],
  ["watch_close", fn([I32])],
  ["inotify_init1", fn([I32])],
  ["inotify_add_watch", fn([I32, I32, I32, I32])],
  ["inotify_rm_watch", fn([I32, I32])],
  ["fd_flock", fn([I32, I32])],
  ["fd_lock", fn([I32, I32, I32, I32, I64, I64, I32])],
  // The extensions the C library uses:
  ["path_filestat_ext", fn([I32, I32, I32, I32, I32, I32])],
  ["fd_filestat_ext", fn([I32, I32, I32])],
  ["path_access", fn([I32, I32, I32, I32, I32])],
  ["path_open_mode", fn([I32, I32, I32, I32, I32, I64, I64, I32, I32, I32])],
  ["path_create_directory_mode", fn([I32, I32, I32, I32])],
  ["path_mkfifo", fn([I32, I32, I32, I32])],
  ["path_truncate", fn([I32, I32, I32, I64])],
  ["nprocessors", fn([I32])],
  ["fd_statfs", fn([I32, I32, I32])],
  ["path_statfs", fn([I32, I32, I32, I32, I32, I32])],
  ["sysinfo", fn([I32, I32])],
  ["uname_release", fn([I32, I32])],
  ["umask", fn([I32, I32])],
  ["chdir", fn([I32, I32])],
  ["fchdir", fn([I32])],
  [CWD_ROUTE_IMPORT, fn([])],
  ["getcwd", fn([I32, I32, I32])],
  ["memfd_create", fn([I32, I32, I32, I32])],
  ["fd_get_seals", fn([I32, I32])],
  ["fd_add_seals", fn([I32, I32])],
  ["mmap_shared", fn([I32, I32, I64, I32, I32, I32, I32, I32, I32, I32, I32])],
  ["sem_attach", fn([I32, I32])],
  ["sem_detach", fn([I32])],
  ["sem_wait", fn([I32, I32, I64])],
  ["sem_post", fn([I32])],
  ["sem_getvalue", fn([I32, I32])],
  ["sync", fn([])],
])

export const RUNTIME_PROC_SIGNATURES: ReadonlyMap<string, WasmFunctionSignature> = new Map([
  ["getpid", fn([])],
  ["process_id", fn([])],
  ["thread_id", fn([])],
  ["thread_id_of", fn([I32])],
  ["thread_kill", fn([I32, I32])],
  ["thread_exit", fn([])],
  ["parent_process_id", fn([])],
  ["exec_access", fn([I32, I32, I32, I32])],
  ["spawn", fn([I32, I32])],
  ["exec", fn([I32, I32])],
  [WasmForkImport.Begin, fn([])],
  [WasmForkImport.Exit, fn([I32])],
  [WasmForkImport.Restore, fn([])],
  [WasmForkImport.Reserve, fn([])],
  [WasmForkImport.Resume, fn([])],
  [WasmForkImport.Call, fn([I32])],
  [WasmSleepImport.READ, fn([I32, I32, I32, I32])],
  [WasmSleepImport.PPOLL, fn([I32, I32, I32, I32, I32])],
  [WasmSleepImport.RESERVE, fn([I32, I32])],
  [WasmSleepImport.RESUME, fn([])],
  ["spawn_error", fn([I32, I32, I32])],
  ["job_of", fn([I32])],
  ["pipe", fn([I32])],
  ["pipe2", fn([I32, I32])],
  ["tty_openpt", fn([I32, I32])],
  ["tty_open_peer", fn([I32, I32, I32])],
  ["tty_ioctl", fn([I32, I32, I32])],
  ["dup", fn([I32])],
  ["fd_dup", fn([I32, I32, I32])],
  ["fd_cloexec", fn([I32, I32])],
  ["fill_stdio", fn([I32])],
  ["fd_kind", fn([I32])],
  ["inherited_fd", fn([I32])],
  ["fd_reopen", fn([I32, I32, I32, I64, I32])],
  ["read", fn([I32, I32, I32])],
  ["write", fn([I32, I32, I32])],
  ["waitid", fn([I32, I32, I32, I32])],
  ["wait_job", fn([I32, I32, I32])],
  ["children_cpu_time", fn([I32])],
  ["kill", fn([I32, I32])],
  ["sigqueue", fn([I32, I32, I32])],
  ["kill_job", fn([I32, I32])],
  ["setpgid", fn([I32, I32])],
  ["setsid", fn([])],
  ["getpgid", fn([I32])],
  ["getsid", fn([I32])],
  ["kill_group", fn([I32, I32])],
  ["probe_process", fn([I32])],
  ["start_status", fn([I32])],
  ["release_start_status", fn([I32])],
  ["poll", fn([I32, I32, I32, I32])],
  ["interrupted", fn([])],
  ["signal", fn([I32, I32])],
  ["default_signal", fn([I32])],
  ["signal_mask", fn([I32, I32, I32])],
  ["signal_pending", fn([I32])],
  ["claim_signal", fn([I32])],
  ["sigsuspend", fn([I32, I32])],
  ["sigtimedwait", fn([I32, I32, I32, I32])],
  ["prlimit", fn([I32, I32, I32, I32])],
  ["itimer_get", fn([I32, I32])],
  ["itimer_set", fn([I32, I32, I32])],
  ["timer_create", fn([I32, I32, I32, I32, I32, I32])],
  ["timer_settime", fn([I32, I32, I32, I32])],
  ["timer_gettime", fn([I32, I32])],
  ["timer_getoverrun", fn([I32])],
  ["timer_delete", fn([I32])],
  ["clock_nanosleep", fn([I32, I32, I32, I32])],
  ["reboot", fn([I32])],
  ["eventfd", fn([I32, I32])],
  ["timerfd_create", fn([I32, I32])],
  ["timerfd_settime", fn([I32, I32, I32, I32])],
  ["timerfd_gettime", fn([I32, I32])],
  ["signalfd", fn([I32, I32, I32])],
  ["pidfd_open", fn([I32, I32])],
  ["epoll_create1", fn([I32])],
  ["epoll_ctl", fn([I32, I32, I32, I32])],
  ["epoll_pwait", fn([I32, I32, I32, I64, I32, I32])],
  ["ppoll", fn([I32, I32, I32, I32, I32])],
])

/** @public The socket imports of `runtime_net`. */
export const RUNTIME_NET_SIGNATURES: ReadonlyMap<string, WasmFunctionSignature> = new Map([
  ["socket", fn([I32, I32, I32, I32])],
  ["socketpair", fn([I32, I32, I32, I32])],
  ["bind", fn([I32, I32, I32])],
  ["listen", fn([I32, I32])],
  ["connect", fn([I32, I32, I32])],
  ["accept4", fn([I32, I32, I32, I32, I32])],
  ["getsockname", fn([I32, I32, I32])],
  ["getpeername", fn([I32, I32, I32])],
  ["getsockopt", fn([I32, I32, I32, I32, I32])],
  ["setsockopt", fn([I32, I32, I32, I32, I32])],
  ["send", fn([I32, I32, I32, I32, I32])],
  ["recv", fn([I32, I32, I32, I32, I32])],
  ["sendto", fn([I32, I32, I32, I32, I32, I32, I32])],
  ["sendmsg", fn([I32, I32, I32, I32, I32, I32, I32, I32, I32])],
  ["recvmsg", fn([I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32])],
  ["recvfrom", fn([I32, I32, I32, I32, I32, I32, I32, I32])],
  ["shutdown", fn([I32, I32])],
])

/** The imports of a memory group. A program without one may have them too, and a call then says that they aren't there. */
const RUNTIME_SHM_SIGNATURES: ReadonlyMap<string, WasmFunctionSignature> = new Map([
  ["group_grow", fn([I32])],
  ["shm_create", fn([I32, I32, I32])],
  ["shm_attach", fn([I32, I32])],
  ["shm_detach", fn([I32])],
  ["shm_pin", fn([I32, I32])],
  ["shm_route", fn([I32, I32])],
  ["shm_route_group", fn([I32])],
  ["shm_accept", fn([I32, I32])],
  ["shm_unpin", fn([I32])],
  ["shm_publish", fn([I32, I32, I32, I32, I32])],
  ["shm_publication_open", fn([I32, I32, I32])],
  ["shm_withdraw", fn([I32])],
  ["futex_wait32", fn([I32, I32, I64])],
  ["futex_wait64", fn([I32, I64, I64])],
  ["futex_wake", fn([I32, I32])],
  ["futex_watch", fn([I32, I32, I32])],
  ["futex_unwatch", fn([I32])],
  ["parallelism", fn([])],
])

/** `wasi.thread-spawn(start_arg) -> tid`, served only to a threaded image. */
const WASI_THREADS_SIGNATURES: ReadonlyMap<string, WasmFunctionSignature> = new Map([
  [WasiThreads.Spawn, fn([I32])],
])

const DEFAULT_NAMESPACES: ReadonlyMap<string, ReadonlyMap<string, WasmFunctionSignature>> = new Map(
  [
    [WasmImportModule.WasiPreview1, WASI_PREVIEW1_SIGNATURES],
    [WasmImportModule.RuntimeFs, RUNTIME_FS_SIGNATURES],
    [WasmImportModule.RuntimeProc, RUNTIME_PROC_SIGNATURES],
    [WasmImportModule.RuntimeNet, RUNTIME_NET_SIGNATURES],
    [WasmImportModule.RuntimeShm, RUNTIME_SHM_SIGNATURES],
    [
      WasmImportModule.RuntimeAudio,
      new Map([
        ["open", fn([I32, I32])],
        ["write", fn([I32, I32, I32])],
        ["read", fn([I32, I32, I32])],
        ["wait", fn([I32, I32, I64, I32])],
        ["status", fn([I32, I32])],
        ["control", fn([I32, I32, I32])],
        ["close", fn([I32])],
      ]),
    ],
    [
      WasmImportModule.RuntimeMedia,
      new Map([
        ["open", fn([I32, I32])],
        ["append", fn([I32, I32, I32])],
        ["completions", fn([I32, I32, I32, I64, I32])],
        ["arena_write", fn([I32, I32, I32, I32])],
        ["arena_read", fn([I32, I32, I32, I32])],
        ["close", fn([I32])],
      ]),
    ],
    [
      WasmImportModule.RuntimeGpu,
      new Map([
        ["open", fn([I32, I32])],
        ["append", fn([I32, I32, I32])],
        ["completions", fn([I32, I32, I32, I64, I32])],
        ["payload", fn([I32, I32, I32, I32])],
        ["close", fn([I32])],
      ]),
    ],
    [WasiThreads.Module, WASI_THREADS_SIGNATURES],
  ],
)
export { DEFAULT_NAMESPACES }

const MAPPED_ATOMIC_IMPORT = "__waffle_atomic"

/** Supervised waits: `(address, expected, timeout_ns, offset) -> result`. */
const WAIT_SIGNATURES: ReadonlyMap<string, WasmFunctionSignature> = new Map([
  [WasmWaitImport.Wait32, fn([I32, I32, I64, I32])],
  [WasmWaitImport.Wait64, fn([I32, I64, I64, I32])],
])

/** `runtime_proc` imports only the interrupt rewriter adds; a source module never declares them. */
const REWRITER_SIGNATURES: ReadonlyMap<string, WasmFunctionSignature> = new Map([
  [WASM_FATAL_IMPORT, fn([], [I32])],
  [MAPPED_ATOMIC_IMPORT, fn([I32, I32, I64, I64], [I64])],
  ...WAIT_SIGNATURES,
])

const START_SIGNATURE = fn([], [])
/** The wasi-threads entry of every image after the first: `wasi_thread_start(tid, start_arg)`. */
const THREAD_START_SIGNATURE = fn([I32, I32], [])

export interface DefaultLauncherAbiOptions {
  /**
   * The bytes are the interrupt rewriter's output. Only then may they import what the rewriter
   * adds: `__waffle_fatal`, supervised waits and mapped atomics.
   */
  readonly rewritten: boolean
  /** Refuses what only the kernel has. */
  readonly privateCommand?: boolean
  /** The host makes the private memory that a packed program imports. Without it, only a shared one may be imported. */
  readonly hostMemory?: boolean
}

/** What one pass over the sections found; the module's shape is judged once it ends. */
interface AbiScan {
  types: WasmFunctionSignature[]
  readonly funcTypeIndices: number[]
  hasStart: boolean
  exportsMemory: boolean
  definesMemory: boolean
  /** Imported memories; each one was checked to be the shared `env.memory`. */
  importedMemories: number
  audio?: boolean
  media?: boolean
  gpu?: boolean
  cwdRoute?: boolean
  mappedAtomics?: boolean
  threadSpawn: boolean
  readonly waits: Set<string>
  /** The type of the exported `wasi_thread_start` function, if any. */
  threadStart: WasmFunctionSignature | undefined
}

export function recordDefaultLauncherAbi(
  module: WebAssembly.Module,
  bytes: Uint8Array,
  rewritten: boolean,
): DefaultLauncherAbiSummary {
  const summary = inspectDefaultLauncherAbi(bytes, { rewritten })
  rememberDefaultLauncherAbi(module, summary)
  return summary
}

/**
 * Inspect Wasm Type, Import, Function, Memory and Export sections against the built-in Preview 1
 * default-launcher contract: `_start: () -> ()` and supported function imports with exact
 * parameter and result signatures. A process image exports its linear memory. A threaded image
 * (one that imports `wasi.thread-spawn`) instead imports one shared `env.memory`, defines none,
 * and exports `wasi_thread_start: (i32, i32) -> ()`.
 */
export function inspectDefaultLauncherAbi(
  bytes: Uint8Array,
  options: DefaultLauncherAbiOptions,
): DefaultLauncherAbiSummary {
  if (bytes.byteLength < WASM_HEADER.length) {
    return { valid: false, reason: "truncated wasm header" }
  }
  for (let i = 0; i < WASM_HEADER.length; i++) {
    if (bytes[i] !== WASM_HEADER[i]) return { valid: false, reason: "invalid wasm header" }
  }
  const reader = new SectionReader(bytes, WASM_HEADER.length)
  const scan: AbiScan = {
    types: [],
    funcTypeIndices: [],
    hasStart: false,
    exportsMemory: false,
    definesMemory: false,
    importedMemories: 0,
    threadSpawn: false,
    waits: new Set(),
    threadStart: undefined,
  }
  try {
    const err = scanAbiSections(reader, bytes.byteLength, options, scan)
    if (err !== undefined) return { valid: false, reason: err }
  } catch (error) {
    // Without memory nobody knows yet whether it is valid.
    if (isFailedAllocation(error)) throw error
    return {
      valid: false,
      reason: error instanceof Error ? error.message : "malformed wasm binary",
    }
  }
  if (options.privateCommand && (scan.threadSpawn || scan.importedMemories))
    return { valid: false, reason: "stock commands require private, defined memory" }
  if (options.privateCommand && (scan.audio || scan.media))
    return { valid: false, reason: "Audio and media require the kernel launcher" }
  if (scan.gpu && options.privateCommand)
    return { valid: false, reason: "WebGPU requires a graphics launch" }
  const reason = shapeFailure(scan)
  return reason === undefined ? { valid: true } : { valid: false, reason }
}

function shapeFailure(scan: AbiScan): string | undefined {
  if (!scan.hasStart) return "guest does not export _start: () -> ()"
  if (scan.mappedAtomics && scan.waits.size !== WAIT_SIGNATURES.size)
    return "mapped atomics require supervised waits"
  if (scan.threadSpawn) return threadedShapeFailure(scan)
  if (scan.importedMemories) return sharedMemoryShapeFailure(scan)
  return processShapeFailure(scan)
}

function processShapeFailure(scan: AbiScan): string | undefined {
  if (scan.waits.size) return "supervised waits require a shared-memory guest"
  if (!scan.exportsMemory) return "guest does not export a linear memory"
  return undefined
}

function sharedMemoryShapeFailure(scan: AbiScan): string | undefined {
  if (scan.importedMemories !== 1 || scan.definesMemory)
    return "shared-memory guest must import one shared env.memory and define no memory"
  if (scan.threadStart !== undefined)
    return "non-threaded shared-memory guest must not export wasi_thread_start"
  if (scan.waits.size && scan.waits.size !== WAIT_SIGNATURES.size)
    return "supervised waits are imported as a pair"
  return undefined
}

function threadedShapeFailure(scan: AbiScan): string | undefined {
  if (scan.importedMemories !== 1 || scan.definesMemory)
    return "threaded guest must import one shared env.memory and define no memory"
  if (!wasmSignatureMatches(scan.threadStart, THREAD_START_SIGNATURE))
    return "threaded guest must export wasi_thread_start: (i32, i32) -> ()"
  if (scan.waits.size && scan.waits.size !== WAIT_SIGNATURES.size)
    return "supervised waits are imported as a pair"
  return undefined
}

function scanAbiSections(
  reader: SectionReader,
  totalLength: number,
  options: DefaultLauncherAbiOptions,
  scan: AbiScan,
): string | undefined {
  while (reader.remaining > 0) {
    const id = reader.byte()
    const size = reader.u32()
    const end = reader.position + size
    if (end > totalLength) return "truncated wasm section"
    const err = parseAbiSection(id, reader, options, scan)
    if (err !== undefined) return err
    reader.position = end
  }
  return undefined
}

function parseAbiSection(
  id: number,
  reader: SectionReader,
  options: DefaultLauncherAbiOptions,
  scan: AbiScan,
): string | undefined {
  if (id === WASM_SECTION.Type) {
    scan.types = parseTypeSection(reader)
    return undefined
  }
  if (id === WASM_SECTION.Import) return validateImportSection(reader, scan, options)
  if (id === WASM_SECTION.Function) {
    const count = reader.u32()
    for (let i = 0; i < count; i++) scan.funcTypeIndices.push(reader.u32())
    return undefined
  }
  if (id === WASM_SECTION.Memory) {
    scan.definesMemory = reader.u32() > 0
    return undefined
  }
  if (id === WASM_SECTION.Export) return validateExportSection(reader, scan)
  return undefined
}

class SectionReader {
  position: number
  readonly bytes: Uint8Array

  constructor(bytes: Uint8Array, start: number) {
    this.bytes = bytes
    this.position = start
  }

  get remaining(): number {
    return this.bytes.byteLength - this.position
  }

  byte(): number {
    const value = this.bytes[this.position++]
    if (value === undefined) throw new Error("truncated wasm section")
    return value
  }

  u32(): number {
    let result = 0
    let multiplier = 1
    for (let i = 0; i < 5; i++) {
      const value = this.byte()
      if (i === 4 && value > 15) throw new Error("u32 LEB overflow")
      result += (value & 0x7f) * multiplier
      if ((value & 0x80) === 0) return result
      multiplier *= 128
    }
    throw new Error("u32 LEB overflow")
  }

  name(): string {
    const length = this.u32()
    const end = this.position + length
    if (end > this.bytes.byteLength) throw new Error("truncated wasm name")
    const slice = this.bytes.subarray(this.position, end)
    this.position = end
    return textDecoder.decode(slice)
  }
}

function parseTypeSection(reader: SectionReader): WasmFunctionSignature[] {
  const count = reader.u32()
  const types: WasmFunctionSignature[] = []
  for (let i = 0; i < count; i++) {
    if (reader.byte() !== WASM_TYPE_FUNC) throw new Error("unsupported non-function wasm type")
    const paramCount = reader.u32()
    const params: number[] = []
    for (let p = 0; p < paramCount; p++) params.push(reader.byte())
    const resultCount = reader.u32()
    const results: number[] = []
    for (let r = 0; r < resultCount; r++) results.push(reader.byte())
    types.push({ params, results })
  }
  return types
}

function sameValTypes(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((type, index) => type === b[index])
}

export function wasmSignatureMatches(
  actual: WasmFunctionSignature | undefined,
  expected: WasmFunctionSignature,
): boolean {
  return (
    actual !== undefined &&
    sameValTypes(actual.params, expected.params) &&
    sameValTypes(actual.results, expected.results)
  )
}

function validateImportSection(
  reader: SectionReader,
  scan: AbiScan,
  { rewritten, hostMemory = false }: DefaultLauncherAbiOptions,
): string | undefined {
  const count = reader.u32()
  for (let i = 0; i < count; i++) {
    const mod = reader.name()
    const name = reader.name()
    const kind = reader.byte()
    const err =
      kind === WASM_IMPORT_KIND.Memory
        ? validateMemoryImport(reader, scan, { mod, name, hostMemory })
        : validateFunctionImport(reader, scan, { mod, name, kind, rewritten })
    if (err !== undefined) return err
  }
  return undefined
}

function validateMemoryImport(
  reader: SectionReader,
  scan: AbiScan,
  { mod, name, hostMemory }: { mod: string; name: string; hostMemory: boolean },
): string | undefined {
  if (mod !== WasmImportModule.Env || name !== WASM_MEMORY_NAME)
    return `unsupported memory import ${mod}.${name}`
  const flags = reader.byte()
  if (hostMemory && flags <= WASM_LIMITS_WITH_MAXIMUM) {
    reader.u32()
    if (flags === WASM_LIMITS_WITH_MAXIMUM) reader.u32()
    return undefined
  }
  if (flags !== WASM_LIMITS_SHARED_WITH_MAXIMUM)
    return `imported ${mod}.${name} must be shared with a maximum`
  reader.u32()
  reader.u32()
  scan.importedMemories++
  return undefined
}

function validateFunctionImport(
  reader: SectionReader,
  scan: AbiScan,
  entry: { mod: string; name: string; kind: number; rewritten: boolean },
): string | undefined {
  const { mod, name, kind } = entry
  if (kind !== WASM_IMPORT_KIND.Function) {
    return `unsupported non-function import ${mod}.${name} (kind ${kind})`
  }
  const typeIndex = reader.u32()
  scan.funcTypeIndices.push(typeIndex)
  const expected = resolveExpectedImport(mod, name, entry.rewritten)
  if (!expected) return `unsupported import ${mod}.${name}`
  if (!wasmSignatureMatches(scan.types[typeIndex], expected)) {
    return `invalid import signature for ${mod}.${name}`
  }
  if (mod === WasmImportModule.RuntimeFs && name === CWD_ROUTE_IMPORT) {
    if (scan.cwdRoute) return "duplicate runtime_fs.cwd_route"
    scan.cwdRoute = true
  }
  if (mod === WasmImportModule.RuntimeAudio) scan.audio = true
  if (mod === WasmImportModule.RuntimeMedia) scan.media = true
  if (mod === WasmImportModule.RuntimeGpu) scan.gpu = true
  if (mod === WasiThreads.Module) scan.threadSpawn = true
  if (mod === WasmImportModule.RuntimeProc) {
    if (WAIT_SIGNATURES.has(name)) scan.waits.add(name)
    if (name === MAPPED_ATOMIC_IMPORT) scan.mappedAtomics = true
  }
  return undefined
}

function resolveExpectedImport(
  mod: string,
  name: string,
  rewritten: boolean,
): WasmFunctionSignature | undefined {
  const added = mod === WasmImportModule.RuntimeProc ? REWRITER_SIGNATURES.get(name) : undefined
  if (added) return rewritten ? added : undefined
  return DEFAULT_NAMESPACES.get(mod)?.get(name)
}

function validateExportSection(reader: SectionReader, scan: AbiScan): string | undefined {
  const count = reader.u32()
  for (let i = 0; i < count; i++) {
    const name = reader.name()
    const kind = reader.byte()
    const index = reader.u32()
    if (kind === WASM_EXPORT_KIND.Memory) {
      if (name === WASM_MEMORY_NAME) scan.exportsMemory = true
      continue
    }
    const signature = exportedSignature(scan, kind, index)
    if (name === WasiThreads.Start) scan.threadStart = signature
    if (name !== START_EXPORT) continue
    if (kind !== WASM_EXPORT_KIND.Function) return "exported _start is not a function"
    if (!wasmSignatureMatches(signature, START_SIGNATURE))
      return "exported _start must have signature () -> ()"
    scan.hasStart = true
  }
  return undefined
}

function exportedSignature(
  scan: AbiScan,
  kind: number,
  index: number,
): WasmFunctionSignature | undefined {
  if (kind !== WASM_EXPORT_KIND.Function) return undefined
  const typeIndex = scan.funcTypeIndices[index]
  return typeIndex === undefined ? undefined : scan.types[typeIndex]
}
