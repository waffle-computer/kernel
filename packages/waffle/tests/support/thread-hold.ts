import { dlopen, FFIType } from "bun:ffi"
import { readdirSync } from "node:fs"

const PTRACE_SEIZE = 0x4206
/** `waitpid` options: do not block, and wait for a thread as well as a process. */
const WNOHANG = 1
const WALL = 0x40000000

function openLibc() {
  return dlopen("libc.so.6", {
    ptrace: {
      args: [FFIType.i64, FFIType.i64, FFIType.u64, FFIType.u64],
      returns: FFIType.i64_fast,
    },
    waitpid: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  })
}
let libc: ReturnType<typeof openLibc> | undefined

/**
 * Keeps a killed process from finishing its exit. This process traces one of its threads, and the
 * kernel keeps a traced thread that died until its tracer collects it. Until `release()` the
 * process is a zombie with a thread left, which `ps` shows as `Zl`: the state a killed browser
 * passes through while the kernel ends its threads. The target must be our descendant.
 */
export class ThreadHold {
  private released = false
  private constructor(
    readonly pid: number,
    private readonly thread: number,
  ) {}
  /** Holds a thread of `pid` other than its main one. */
  static any(pid: number): ThreadHold {
    const thread = readdirSync(`/proc/${pid}/task`)
      .map(Number)
      .find((id) => id !== pid)
    if (thread === undefined) throw new Error(`${pid} has no second thread to hold`)
    libc ??= openLibc()
    if (Number(libc.symbols.ptrace(PTRACE_SEIZE, thread, 0, 0)) !== 0)
      throw new Error(`cannot trace thread ${thread} of ${pid}`)
    return new ThreadHold(pid, thread)
  }
  /** Collects the held thread. Returns false while that thread has yet to die. */
  release(): boolean {
    if (!this.released && libc)
      this.released = libc.symbols.waitpid(this.thread, null, WNOHANG | WALL) === this.thread
    return this.released
  }
}
