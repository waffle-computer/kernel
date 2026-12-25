/** Instructions and imports that only the programs of these tests use. */
import { I32, Op, VOID } from "../../../kernel/worker/wasm-code.ts"
import { constant, type Import } from "../worker/module.ts"

export enum More {
  I32_LOAD = 0x28,
  I64_LOAD = 0x29,
  I32_STORE = 0x36,
  I32_LT_S = 0x48,
  I64_EQ = 0x51,
  I32_AND = 0x71,
  I32_XOR = 0x73,
  I64_OR = 0x84,
  I64_SHL = 0x86,
  I64_EXTEND_I32_S = 0xac,
}
export const FLOAT_32 = [Op.F32_CONST, 0, 0, 0, 0]
export const FLOAT_64 = [Op.F64_CONST, 0, 0, 0, 0, 0, 0, 0, 0]
export const load = (address: readonly number[], at = 0): number[] =>
  address.concat(More.I32_LOAD, 2, at)
export const store = (address: readonly number[], value: readonly number[]): number[] =>
  address.concat(value, More.I32_STORE, 2, 0)
export const forever = (code: readonly number[] = []): number[] =>
  [Op.LOOP, VOID].concat(code, Op.BR, 0, Op.END)
export const when = (condition: readonly number[], code: readonly number[]): number[] =>
  condition.concat(Op.IF, VOID, code, Op.END)
/** Runs `code` so many times. The local counts down. */
export const times = (count: number, local: number, code: readonly number[]): number[] =>
  constant(count).concat(
    [Op.LOCAL_SET, local, Op.LOOP, VOID],
    code,
    [Op.LOCAL_GET, local],
    constant(1),
    [Op.I32_SUB, Op.LOCAL_TEE, local, Op.BR_IF, 0, Op.END],
  )

export const WASI = "wasi_snapshot_preview1"
export const PROC = "runtime_proc"
export const FS = "runtime_fs"
export const NET = "runtime_net"
const words = (count: number): number[] => Array.from({ length: count }, () => I32)
const answers = (module: string, name: string, count: number): Import => ({
  module,
  name,
  params: words(count),
  results: [I32],
})
export const EXIT: Import = { module: WASI, name: "proc_exit", params: [I32], results: [] }
export const SPAWN_THREAD = answers("wasi", "thread-spawn", 1)
export const YIELD = answers(WASI, "sched_yield", 0)
export const READ = answers(WASI, "fd_read", 4)
export const WRITE = answers(WASI, "fd_write", 4)
export const CLOSE = answers(WASI, "fd_close", 1)
export const PIPE = answers(PROC, "pipe2", 2)
export const KILL = answers(PROC, "kill", 2)
export const SPAWN = answers(PROC, "spawn", 2)
export const WAITID = answers(PROC, "waitid", 4)
export const SIGNAL = answers(PROC, "signal", 2)
export const SIGNAL_MASK = answers(PROC, "signal_mask", 3)
export const MASKED_POLL = answers(PROC, "ppoll", 5)
export const CLAIM = answers(PROC, "claim_signal", 1)
export const TIMER = answers(PROC, "itimer_set", 3)
export const SETSID = answers(PROC, "setsid", 0)
export const SOCKETPAIR = answers(NET, "socketpair", 4)
export const EPOLL = answers(PROC, "epoll_create1", 1)
export const EVENTFD = answers(PROC, "eventfd", 2)
export const TIMERFD = answers(PROC, "timerfd_create", 2)
export const MEMFD = answers(FS, "memfd_create", 4)
export const MKFIFO = answers(FS, "path_mkfifo", 4)
export const POLL = answers(WASI, "poll_oneoff", 4)

export const bytesOf = (...values: readonly number[]): Uint8Array =>
  new Uint8Array(Uint32Array.from(values).buffer)
export const text = (value: string): Uint8Array => new TextEncoder().encode(value)
