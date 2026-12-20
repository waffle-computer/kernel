import { WasmImportModule } from "../../memory/wasm-format.js"

// The calls that the import depth test makes, with arguments that get far into each import.

/** Where the calls keep their arguments and results in the guest's memory. */
export const DepthMemory = {
  BYTES_DONE: 64,
  FIRST_PIPE: 72,
  EMPTY_PIPE: 80,
  OPENED: 96,
  IOVEC: 128,
  REQUEST: 192,
  OUT: 1024,
  OUT_BYTES: 512,
  MISSING: 2048,
  NAME: 2112,
  BUFFER: 4096,
  BUFFER_BYTES: 16,
} as const
export const MISSING_PATH = "missing/entry"
export const FILE_NAME = "depths"
const M = DepthMemory
const ROOT = 3
const NO_DESCRIPTOR = 99
const NO_PROCESS = 999_999
const AF_UNIX = 1
const SOCK_STREAM = 1
const O_CREAT = 1
const RIGHTS = 0x1fffffffn
const missing = [M.MISSING, MISSING_PATH.length]

/** Descriptors that the fixture opens before it starts. */
export interface DepthDescriptors {
  readonly pipeWriter: number
  /** The read end of an empty pipe, nonblocking. */
  readonly emptyReader: number
}

export interface DepthCall {
  readonly module: string
  readonly name: string
  /** One letter per parameter: `i` for an `i32`, `l` for an `i64`. */
  readonly params: string
  readonly args: (open: DepthDescriptors) => readonly (number | bigint)[]
  /** How many descriptors a successful call leaves at `DepthMemory.OPENED`. */
  readonly opens?: number
}

const wasi = (
  name: string,
  params: string,
  args: DepthCall["args"],
  opens?: number,
): DepthCall => ({ module: WasmImportModule.WasiPreview1, name, params, args, opens })
const runtime =
  (module: string) =>
  (name: string, params: string, args: DepthCall["args"], opens?: number): DepthCall => ({
    module,
    name,
    params,
    args,
    opens,
  })
const proc = runtime(WasmImportModule.RuntimeProc)
const fs = runtime(WasmImportModule.RuntimeFs)
const net = runtime(WasmImportModule.RuntimeNet)
const gpu = runtime(WasmImportModule.RuntimeGpu)

export const depthCalls: readonly DepthCall[] = [
  wasi("fd_write", "iiii", ({ pipeWriter }) => [pipeWriter, M.IOVEC, 1, M.BYTES_DONE]),
  wasi("fd_read", "iiii", ({ emptyReader }) => [emptyReader, M.IOVEC, 1, M.BYTES_DONE]),
  wasi("fd_fdstat_get", "ii", () => [ROOT, M.OUT]),
  wasi("fd_filestat_get", "ii", () => [ROOT, M.OUT]),
  wasi("fd_readdir", "iiili", () => [ROOT, M.OUT, M.OUT_BYTES, 0n, M.BYTES_DONE]),
  wasi("fd_close", "i", () => [NO_DESCRIPTOR]),
  wasi(
    "path_open",
    "iiiiillii",
    () => [ROOT, 0, M.NAME, FILE_NAME.length, O_CREAT, RIGHTS, 0n, 0, M.OPENED],
    1,
  ),
  wasi("path_filestat_get", "iiiii", () => [ROOT, 0, ...missing, M.OUT]),
  wasi("path_unlink_file", "iii", () => [ROOT, ...missing]),
  wasi("path_rename", "iiiiii", () => [ROOT, ...missing, ROOT, ...missing]),
  wasi("path_create_directory", "iii", () => [ROOT, ...missing]),
  wasi("clock_time_get", "ili", () => [0, 1n, M.OUT]),
  wasi("random_get", "ii", () => [M.OUT, M.BUFFER_BYTES]),
  proc("pipe2", "ii", () => [M.OPENED, 0], 2),
  proc("spawn", "ii", () => [M.REQUEST, M.OUT]),
  proc("exec", "ii", () => [M.REQUEST, M.OUT]),
  proc("kill", "ii", () => [NO_PROCESS, 0]),
  proc("getpgid", "i", () => [0]),
  proc("signal_mask", "iii", () => [0, 0, M.OUT]),
  proc("fd_kind", "i", () => [ROOT]),
  fs("getcwd", "iii", () => [M.OUT, M.OUT_BYTES, M.BYTES_DONE]),
  fs("path_access", "iiiii", () => [ROOT, ...missing, 0, 0]),
  fs("path_realpath", "iiiiii", () => [ROOT, ...missing, M.OUT, M.OUT_BYTES, M.BYTES_DONE]),
  fs("fd_statfs", "iii", () => [ROOT, M.OUT, M.OUT_BYTES]),
  net("socketpair", "iiii", () => [AF_UNIX, SOCK_STREAM, 0, M.OPENED], 2),
  net("connect", "iii", ({ pipeWriter }) => [pipeWriter, M.BUFFER, M.BUFFER_BYTES]),
  gpu("open", "ii", () => [0, M.OUT]),
]

/** What one process reports on the test's channel. */
export interface DepthReport {
  readonly call: number
  /** Depths at which the stack ended inside the import, and at which the call came back. */
  readonly ended: number
  readonly returned: number
  /** Answers that the same call does not give with a whole stack. */
  readonly wrong: readonly { readonly free: number; readonly answer: string }[]
  /** Where the next process goes on, after an overflow that left this one's lane unusable. */
  readonly next?: number
}
