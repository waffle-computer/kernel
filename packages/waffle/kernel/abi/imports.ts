import { processors } from "./processors.ts"
import { BLOCK, type Calls, type ExecRequest, type StringBlock } from "./calls.ts"
import { readAnyExec, readAnySpawn } from "./today/exec-json.ts"
import {
  type BlockingImport,
  blockingImport,
  type Placement,
  Restart,
  type Seat,
  type SeldomWaits,
  type SystemCall,
} from "./placement.ts"
import type { ReleasedImports } from "./today/released.ts"
import { EFAULT, EINTR, EINVAL, ENOSYS, type GuestMemory, SignalMode } from "./wire.ts"

const KERNEL_CWD = 1
const nothing = (): void => undefined
const RANDOM_CHUNK = 65536
const RANDOM = new Uint8Array(RANDOM_CHUNK)

export interface GuestImport {
  readonly module: string
  readonly name: string
}
export type { StringBlock }

function writeStrings(
  guest: GuestMemory,
  block: StringBlock,
  pointers: number,
  at: number,
): number {
  const { bytes, count } = block
  if (!guest.holds(at, bytes.length) || !guest.holds(pointers, count * 4)) return EFAULT
  guest.bytes.set(bytes, at)
  const view = guest.view
  let start = 0
  for (let i = 0; i < count; i++) {
    view.setUint32(pointers + i * 4, at + start, true)
    start = bytes.indexOf(0, start) + 1
  }
  return 0
}

/** It asks whether a file may run, and ends as `exec` would while that file is on its way. */
const EXEC_ACCESS = "exec_access"
const LIKE_EXEC: SeldomWaits = { restart: Restart.DOWNLOAD, interrupted: () => -EINTR }
/** Stubs with fewer arguments than the guest passes. */
const UNMETERED = new Set(["fd_get_seals", "fd_add_seals", "start_status", "release_start_status"])
export type AnyImport = (...args: never[]) => unknown
/** An import that may wait, or a plain function. */
export type AddedImport = BlockingImport | AnyImport

const negativeIntr = (): number => -EINTR
const waits = (
  arity: number,
  call: SystemCall,
  restart: Restart,
  interrupted: SystemCall = negativeIntr,
): BlockingImport => ({ arity, call, restart, interrupted })

type HostCalls<P> = Pick<
  Calls<P>,
  | "tick"
  | "exit"
  | "exec"
  | "spawn"
  | "leaveSpawn"
  | "signal"
  | "wouldHoldBack"
  | "putMaskAside"
  | "preopen"
  | "argv"
  | "environ"
  | "forkReserve"
  | "forkResume"
  | "forkCall"
>

/**
 * The imports that a program asks for and the core leaves to the host, bound to `seat` and `guest`. Nothing here keeps state of its
 * own, so one import object serves every instance that uses the seat, one after the other.
 */
export function hostImports<P>(
  wanted: readonly GuestImport[],
  seat: Seat<P>,
  guest: GuestMemory,
  calls: HostCalls<P>,
  placement: Placement<P>,
  jobs: () => ReleasedImports,
): WebAssembly.Imports {
  const store = (ptr: number, result: number): number => {
    if (result < 0) return -result
    if (!guest.holds(ptr >>> 0, 4)) return EFAULT
    guest.view.setUint32(ptr >>> 0, result, true)
    return 0
  }
  function random(ptr: number, len: number): number {
    ptr >>>= 0
    len >>>= 0
    if (!guest.holds(ptr, len)) return EFAULT
    while (seat.progress < len) {
      const chunk = RANDOM.subarray(0, len - seat.progress)
      guest.bytes.set(crypto.getRandomValues(chunk), ptr + seat.progress)
      seat.progress += chunk.length
      // Making one chunk takes an engine about as long as moving a megabyte.
      const turn = chunk.length === RANDOM_CHUNK ? calls.tick(seat.proc) : 0
      if (turn !== 0) return turn
    }
    seat.progress = 0
    return 0
  }
  /** Read the request when the call is first made. Later calls find it on the seat. */
  function starting<R extends ExecRequest>(
    read: (guest: GuestMemory, ptr: number, len: number) => R | number,
    call: (proc: P, request: R) => number,
  ): SystemCall {
    return (ptr, len) => {
      const request = (seat.request as R | undefined) ?? read(guest, ptr >>> 0, len >>> 0)
      if (typeof request === "number") return request
      const result = call(seat.proc, request)
      seat.request = result === BLOCK ? request : undefined
      return result
    }
  }
  /** Whether something comes before a call that holds back all signals. */
  const isHeld = (): boolean => calls.wouldHoldBack?.(seat.proc) === true
  /** From here on the C library puts signals off, also for good when its thread is about to end. */
  const putsOff = (signal: number, mode: number): boolean =>
    signal === 0 && (mode & SignalMode.MASK) === (SignalMode.CRITICAL_ENTER as number) && isHeld()
  /**
   * An engine asks whether to stop where a prepared program has a loop check. So this is one too, or an engine that computes
   * would keep everybody else in its Worker waiting.
   */
  const signalCall = (signal: number, mode: number): number =>
    signal === 0 && mode === (SignalMode.CHECK_FATAL as number)
      ? calls.tick(seat.proc)
      : calls.signal(seat.proc, signal, mode)
  const isPreopen = (fd: number): boolean => calls.preopen(seat.proc, fd) !== undefined
  seat.notes.push({
    putAside: () => calls.putMaskAside?.(seat.proc) ?? nothing,
    // Whoever waits with a mask puts the old one back, also after the wait of a call that then goes on.
    forget: nothing,
    // After a jump out of a handler nobody does, and the program has the mask that it has set itself.
    leave: () => void calls.putMaskAside?.(seat.proc),
  })
  const blocking: Record<string, BlockingImport> = {
    "wasi_snapshot_preview1.random_get": waits(2, random, Restart.NOINTR),
    "wasi_snapshot_preview1.sched_yield": waits(0, () => calls.tick(seat.proc), Restart.NOINTR),
    "runtime_proc.__waffle_fatal": {
      ...waits(0, () => calls.tick(seat.proc), Restart.NOINTR),
      fromHost: true,
    },
    "wasi_snapshot_preview1.proc_exit": {
      ...waits(1, (status) => calls.exit(seat.proc, status), Restart.NOINTR),
      holdsBack: isHeld,
      isVoid: true,
    },
    "runtime_proc.exec": {
      ...waits(
        2,
        starting(readAnyExec, (proc, request) => calls.exec(proc, request)),
        Restart.DOWNLOAD,
      ),
      holdsBack: isHeld,
    },
    "runtime_proc.spawn": waits(
      2,
      starting(
        (from, ptr, len) => readAnySpawn(from, ptr, len, isPreopen),
        (proc, request) => calls.spawn(proc, request),
      ),
      Restart.NOINTR,
      () => {
        calls.leaveSpawn?.(seat.proc)
        return -EINTR
      },
    ),
    "runtime_proc.signal": {
      ...waits(2, signalCall, Restart.NOINTR),
      holdsBack: putsOff,
      settled: (result, restarts, signal, mode) =>
        signal === 0 && mode === (SignalMode.CRITICAL_EXIT_DISPATCH as number) && !restarts
          ? 0
          : result,
    },
    "runtime_proc.fork_reserve": waits(
      0,
      () => calls.forkReserve(seat.proc),
      Restart.NOINTR,
      () => EINTR,
    ),
    "runtime_proc.fork_call": {
      ...waits(1, () => -ENOSYS, Restart.NOINTR),
      apart: (record) => calls.forkCall(seat.proc, record),
    },
  }

  const plain: Record<string, AnyImport> = {
    "wasi_snapshot_preview1.args_sizes_get": (count: number, size: number) =>
      sizes(calls.argv(seat.proc), count, size),
    "wasi_snapshot_preview1.args_get": (pointers: number, at: number) =>
      writeStrings(guest, calls.argv(seat.proc), pointers >>> 0, at >>> 0),
    "wasi_snapshot_preview1.environ_sizes_get": (count: number, size: number) =>
      sizes(calls.environ(seat.proc), count, size),
    "wasi_snapshot_preview1.environ_get": (pointers: number, at: number) =>
      writeStrings(guest, calls.environ(seat.proc), pointers >>> 0, at >>> 0),
    "runtime_fs.cwd_route": () => KERNEL_CWD,
    "runtime_fs.nprocessors": (out: number) => store(out, processors()),
    "runtime_fs.fd_get_seals": () => EINVAL,
    "runtime_fs.fd_add_seals": () => EINVAL,
    "runtime_proc.fork_resume": () => calls.forkResume(seat.proc),
    "runtime_proc.start_status": () => 0,
    "runtime_proc.release_start_status": () => 0,
  }

  function sizes(block: StringBlock, count: number, size: number): number {
    return store(count, block.count) || store(size, block.bytes.length)
  }

  const metered = (name: string, call: WebAssembly.ImportValue): WebAssembly.ImportValue => {
    if (UNMETERED.has(name)) return call
    const signature = "i".repeat((call as AnyImport).length)
    return placement.plain(seat, call, signature, name === EXEC_ACCESS ? LIKE_EXEC : undefined)
  }
  /** Made only for a program that still has them. */
  let old: ReleasedImports | undefined
  // The names are the program's own. In a plain object, `__proto__` would lead to what all objects of this Worker share.
  const imports = Object.create(null) as Record<string, Record<string, WebAssembly.ImportValue>>
  for (const { module, name } of wanted) {
    const key = `${module}.${name}`
    const space = (imports[module] ??= Object.create(null) as Record<
      string,
      WebAssembly.ImportValue
    >)
    const wait = blocking[key]
    const call = plain[key]
    const known = wait ?? call
    if (!known && module === "runtime_proc") old ??= jobs()
    const spec = wait ?? old?.blocking[key]
    const direct = call ?? old?.plain[key]
    if (spec) space[name] = blockingImport(placement, seat, spec)
    else if (direct) space[name] = metered(name, direct as WebAssembly.ImportValue)
    else if (module === "runtime_proc") space[name] = () => -ENOSYS
    else space[name] = () => ENOSYS
  }
  return imports
}
