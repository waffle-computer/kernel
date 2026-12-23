/** Imports for the handmade programs with a second thread. */
import { I32 } from "../combined/wasm-code.ts"
import { I64, type Import } from "./module.ts"

const WASI = "wasi_snapshot_preview1"
const PROC = "runtime_proc"
const FS = "runtime_fs"
const words = (count: number): number[] => new Array<number>(count).fill(I32)
const answers = (module: string, name: string, params: readonly number[]): Import => ({ module, name, params, results: [I32] })
export const WRITE = answers(WASI, "fd_write", words(4))
export const READ = answers(WASI, "fd_read", words(4))
export const PREAD = answers(WASI, "fd_pread", [I32, I32, I32, I64, I32])
export const PIPE = answers(PROC, "pipe2", words(2))
export const OPEN = answers(FS, "path_open_mode", [I32, I32, I32, I32, I32, I64, I64, I32, I32, I32])
export const STAT = answers(FS, "path_filestat_ext", words(6))
export const CLOSE = answers(WASI, "fd_close", words(1))
export const POLL = answers(WASI, "poll_oneoff", words(4))
export const SPAWN = answers(PROC, "spawn", words(2))
export const KILL = answers(PROC, "kill", words(2))
export const SIGNAL = answers(PROC, "signal", words(2))
export const CLAIM = answers(PROC, "claim_signal", words(1))
export const TIMER = answers(PROC, "itimer_set", words(3))
