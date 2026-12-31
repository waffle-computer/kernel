/** The Rust module for tests: it can be made to stop at any step, and it counts. A page needs nothing of this. */
import { type Around, type CoreModules, type Imports, RustCore } from "../../../kernel/core/core.ts"
import type { InSteps, KernelExports, WithoutLock } from "../../../kernel/core/host-calls.ts"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import type { Question } from "../../../kernel/worker/task/questions.ts"
import type { Unfinished } from "../../../kernel/worker/task/unfinished.ts"
import { stepped } from "../../../kernel/worker/stepped.ts"
import { ownWork } from "../../../../../lab/combined/core/mishap.ts"
import { type Sim, transparent } from "./sim.ts"

/** The calls of a program, by the numbers that `bridge` tells. */
export const CALLS = [
  "path_open_mode",
  "path_open",
  "fd_close",
  "dup",
  "fd_dup",
  "path_filestat_ext",
  "signal_mask",
  "fd_read",
  "fd_write",
  "pipe2",
  "waitid",
  "clock_nanosleep",
  "path_create_directory_mode",
  "path_create_directory",
  "path_link",
  "path_remove_directory",
  "path_rename",
  "path_symlink",
  "path_unlink_file",
  "path_filestat_get",
  "fd_filestat_ext",
  "fd_filestat_get",
  "path_filestat_set_mode",
  "fd_filestat_set_mode",
  "path_filestat_set_times",
  "fd_filestat_set_times",
  "path_access",
  "fd_readdir",
  "path_readlink",
  "fd_seek",
  "fd_tell",
  "fd_filestat_set_size",
  "path_truncate",
  "fd_pread",
  "fd_pwrite",
  "fd_sync",
  "fd_datasync",
  "sync",
  "kill",
  "kill_group",
  "probe_process",
  "getpid",
  "parent_process_id",
  "getpgid",
  "getsid",
  "setpgid",
  "setsid",
  "signal",
  "thread_id",
  "thread_id_of",
  "thread_kill",
  "thread_exit",
  "__waffle_wait32",
  "__waffle_wait64",
  "wake",
  "fd_cloexec",
  "fd_fdstat_get",
  "fd_fdstat_set_flags",
  "fd_renumber",
  "umask",
  "sigsuspend",
  "signal_pending",
  "thread-spawn",
  "sigtimedwait",
  "claim_signal",
  "prlimit",
  "fd_flock",
  "fd_lock",
  "path_mkfifo",
  "poll_oneoff",
  "socketpair",
  "socket",
  "bind",
  "listen",
  "connect",
  "accept4",
  "getsockname",
  "getpeername",
  "getsockopt",
  "setsockopt",
  "shutdown",
  "send",
  "sendto",
  "sendmsg",
  "recv",
  "recvfrom",
  "recvmsg",
  "eventfd",
  "timerfd_create",
  "timerfd_settime",
  "timerfd_gettime",
  "signalfd",
  "epoll_create1",
  "epoll_ctl",
  "epoll_pwait",
  "inotify_init1",
  "inotify_add_watch",
  "inotify_rm_watch",
  "pidfd_open",
  "chdir",
  "fchdir",
  "getcwd",
  "tty_ioctl",
  "tty_openpt",
  "path_statfs",
  "fd_statfs",
  "itimer_get",
  "itimer_set",
  "sysinfo",
  "reboot",
  "fd_advise",
  "fd_prestat_get",
  "fd_prestat_dir_name",
  "children_cpu_time",
  "memfd_create",
  "fd_get_seals",
  "fd_add_seals",
  "fd_allocate",
  "mmap_shared",
] as const
export interface Counted {
  /** Answered without JavaScript. */
  taken: number
  /** Went on to TypeScript. */
  missed: number
}
/** What the calls of one Worker needed. */
export class Tally {
  /** Those of programs, and what the hosts ask for. */
  readonly calls: Record<string, Counted> = Object.fromEntries(
    CALLS.map((name) => [name, { taken: 0, missed: 0 }]),
  )
  /** The paths of those that went on. */
  readonly paths = new Map<string, number>()
  tell(
    memory: WebAssembly.Memory,
    call: number,
    isMissed: boolean,
    at: number,
    bytes: number,
  ): void {
    const name = CALLS[call]!
    this.calls[name]![isMissed ? "missed" : "taken"]++
    if (!isMissed || bytes === 0) return
    // A program can give any number, up to 4 GiB.
    const start = at >>> 0
    const text = new Uint8Array(memory.buffer).slice(start, start + Math.min(bytes >>> 0, 200))
    const path = `${name} ${String.fromCharCode(...text)}`
    this.paths.set(path, (this.paths.get(path) ?? 0) + 1)
  }
  count(name: string, isTaken: boolean): void {
    const counted = (this.calls[name] ??= { taken: 0, missed: 0 })
    counted[isTaken ? "taken" : "missed"]++
  }
  /** One line per call, and the paths that went on most. */
  report(): string {
    const calls = Object.entries(this.calls).filter(([, { taken, missed }]) => taken + missed > 0)
    const paths = Array.from(this.paths)
      .toSorted(([, a], [, b]) => b - a)
      .slice(0, 40)
    return calls
      .map(([name, { taken, missed }]) => `${name}: ${taken} in Rust, ${missed} in TypeScript`)
      .concat(paths.map(([path, count]) => `  ${count} ${path}`))
      .join("\n")
  }
  clear(): void {
    this.paths.clear()
    for (const counted of Object.values(this.calls)) counted.taken = counted.missed = 0
  }
  get taken(): number {
    return Object.values(this.calls).reduce((sum, { taken }) => sum + taken, 0)
  }
}

/** A change that needs a timestamp reads it just before taking the lock, even in the plain build. */
export class TimedCore extends RustCore {
  beforeTime: (() => void) | undefined
  /** Run once before the second step of a change. */
  afterFirstStep(act: () => void): void {
    this.beforeTime = () => {
      this.beforeTime = () => {
        this.beforeTime = undefined
        act()
      }
    }
  }
  protected override now(): number {
    this.beforeTime?.()
    return super.now()
  }
}

export class CheckedCore extends TimedCore {
  readonly tally = new Tally()
  /** JavaScript itself has taken the lock, and makes a call that needs none. */
  private isOurs = false
  /** What the module hears when it asks for the time. A test may let something happen meanwhile. */
  readMoment: () => number = () => super.moment()
  /** `before` runs before every store and every atomic access. It may throw, and nothing in the module can catch that. */
  constructor(
    modules: CoreModules,
    around: Around,
    before: () => void = stepped,
    sim: Sim = transparent(modules.tables, before),
  ) {
    super(modules, around, { sim: sim as unknown as Record<string, WebAssembly.ImportValue> })
  }
  protected override test(memory: WebAssembly.Memory): Imports {
    const tell = (call: number, missed: number, at: number, bytes: number): void => {
      this.mustBeFree(CALLS[call]!)
      this.tally.tell(memory, call, missed !== 0, at, bytes)
    }
    return { test: { tell } }
  }
  private get hasLock(): boolean {
    return this.around.mutex.holder === this.worker + 1
  }
  /** No JavaScript runs while the module has the lock, unless a call before trapped with it. */
  private mustBeFree(what: string): void {
    if (ownWork.traps > 0 || this.isOurs) return
    if (this.hasLock) throw new Error(`${what} calls JavaScript with the lock held`)
  }
  protected override now(): number {
    this.mustBeFree("now")
    return super.now()
  }
  protected override moment(): number {
    this.mustBeFree("moment")
    return this.readMoment()
  }
  protected override woken(slot: number): void {
    this.mustBeFree("woken")
    super.woken(slot)
  }
  protected override ring(): void {
    this.mustBeFree("ring")
    super.ring()
  }
  protected override notes(): void {
    this.mustBeFree("notes")
    super.notes()
  }
  protected override measure(slot: number): void {
    this.mustBeFree("measure")
    super.measure(slot)
  }
  protected override request(
    slot: number,
    ino: number,
    what: number,
    hash: number,
    more: Pick<Question, "name" | "source">,
  ): number {
    this.mustBeFree("request")
    return super.request(slot, ino, what, hash, more)
  }
  /** For what the host asks for by itself. No call that a program makes in Wasm comes here. */
  private byHost<T>(work: () => T): T {
    ownWork.depth++
    try {
      return work()
    } finally {
      ownWork.depth--
    }
  }
  override whole<T>(work: () => T): T {
    return this.byHost(() => super.whole(work))
  }
  override locked<Name extends keyof KernelExports>(
    name: Name,
    ...given: Parameters<KernelExports[Name]>
  ): number {
    const answer = super.locked(name, ...given)
    this.mustBeFree(name)
    this.tally.count(name, answer !== Answer.NOT_HERE)
    return answer
  }
  protected override lockedWithParts(
    name: keyof KernelExports | keyof InSteps,
    ...given: [by: Unfinished, attempt: () => number, write: boolean]
  ): number {
    const answer = super.lockedWithParts(name, ...given)
    this.mustBeFree(name)
    this.tally.count(name, answer !== Answer.NOT_HERE)
    return answer
  }
  override withoutLock<Name extends keyof WithoutLock>(
    name: Name,
    ...given: Parameters<WithoutLock[Name]>
  ): number | undefined {
    const before = this.isOurs
    this.isOurs = this.hasLock
    try {
      const answer = this.byHost(() => super.withoutLock(name, ...given))
      this.tally.count(name, true)
      return answer
    } finally {
      this.isOurs = before
    }
  }
}
