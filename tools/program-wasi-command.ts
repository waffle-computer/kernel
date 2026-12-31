import { stockPoll, type StockClock } from "./program-wasi-clock.ts"
import { readFileSync, realpathSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { WASI } from "node:wasi"
import {
  DispatchFlags,
  MAX_SIGNAL_NESTING,
  RAW_SIGINFO_BYTES,
  RuntimeSigmaskFlags,
  RuntimeSignalFlags,
  RuntimeSignalMode,
  SIGSET_BYTES,
} from "../packages/waffle/core/control/signal-restart.ts"
import {
  applySignalDisposition,
  blockedPendingSignals,
  CATCHABLE_SIGNALS_MASK,
  changeSignalMask,
  createSignalState,
  publishSignal,
  SignalAction,
  SignalDispositionOutcome,
  signalDisposition,
  signalMask,
  SignalMaskHow,
  takeMaskedPendingSignalWithInfo,
  takeSignal,
} from "../packages/waffle/proc/signals.ts"
import { RAW_TIMESPEC_BYTES } from "../packages/waffle/proc/owner/timer-codec.ts"
import { ProcessError, Signal } from "../packages/waffle/proc/types.ts"
import { RIGHT_FD_FILESTAT_SET_SIZE, RIGHT_FD_WRITE } from "../packages/waffle/core/rights.ts"
import {
  CwdRoute,
  LOOKUP_SYMLINK_FOLLOW,
  PREVIEW1_OFLAGS,
} from "../packages/waffle/core/wasi/preview1-flags.ts"
import { inspectDefaultLauncherAbi } from "../packages/waffle/core/preview1-abi.ts"
import {
  SUCCESS,
  EAGAIN,
  ENOTSUP,
  EFAULT,
  EINTR,
  EINVAL,
  ENOSYS,
  ENOTTY,
} from "../packages/waffle/core/control/errno.ts"
import { answerProgram, ASK_TABLE, memoryForProgram, memoryLimits } from "./program-wasi-ask.ts"
import { loadStockLocks, type StockLockPreview1, type StockLocks } from "./program-wasi-locks.ts"
import {
  CANNOT_EXECUTE,
  guestPathOf,
  runKernelCommand,
  type DirectoryGrant,
} from "./program-wasi-kernel.ts"
import { StockPaths } from "./program-wasi-paths.ts"
import * as wasmFormat from "../packages/waffle/memory/wasm-format.ts"

export { CANNOT_EXECUTE, ENOSYS, memoryForProgram }
const unsupported = () => ENOSYS

/** The Preview 1 calls a stock host serves the profile's opens and truncates with. */
export interface StockPreview1 {
  path_open(
    fd: number,
    dirflags: number,
    path: number,
    pathLength: number,
    oflags: number,
    rightsBase: bigint,
    rightsInheriting: bigint,
    fdflags: number,
    opened: number,
  ): number
  fd_filestat_set_size(fd: number, size: bigint): number
  fd_close(fd: number): number
}

const FD_BYTES = 4

/**
 * The `runtime_fs` imports of Waffle's libc profile (`waffle-process.o`) for a stock host,
 * which keeps no modes, owners or umask. The open and truncate hooks' answers are final, so the
 * host serves them through its own Preview 1: `path_open_mode` drops the mode and the profile's
 * private flag bits, and `path_truncate` opens the file for writing and sets its size, as libc
 * does without the profile. `paths` keeps the working directory. Optional metadata calls report
 * ENOSYS for the stock defaults.
 */
export function stockRuntimeFs(paths: StockPaths<StockPreview1>) {
  const { memory } = paths
  const preview1 = (): StockPreview1 => ({ ...paths.host(), ...paths.calls })
  return {
    nprocessors: unsupported,
    uname_release: unsupported,
    umask: unsupported,
    path_open_mode: (
      fd: number,
      dirflags: number,
      path: number,
      pathLength: number,
      oflags: number,
      rightsBase: bigint,
      rightsInheriting: bigint,
      fdflags: number,
      _mode: number,
      opened: number,
    ) =>
      preview1().path_open(
        fd,
        dirflags,
        path,
        pathLength,
        oflags & PREVIEW1_OFLAGS,
        rightsBase,
        rightsInheriting,
        fdflags,
        opened,
      ),
    path_create_directory_mode: unsupported,
    path_mkfifo: unsupported,
    path_truncate: (fd: number, path: number, pathLength: number, size: bigint) =>
      stockTruncate(preview1(), memory(), fd, path >>> 0, pathLength, size),
    fd_filestat_ext: unsupported,
    path_filestat_ext: unsupported,
    path_access: unsupported,
    inotify_init1: noSystem,
    inotify_add_watch: noSystem,
    inotify_rm_watch: noSystem,
    fd_filestat_set_mode: unsupported,
    path_filestat_set_mode: unsupported,
    chdir: (path: number, length: number) => paths.chdir(path, length),
    fchdir: unsupported,
    memfd_create: unsupported,
    fd_get_seals: unsupported,
    fd_add_seals: unsupported,
    mmap_shared_attach: unsupported,
    mmap_shared_detach: unsupported,
    sem_attach: unsupported,
    sem_detach: unsupported,
    sem_wait: unsupported,
    sem_post: unsupported,
    sem_getvalue: unsupported,
    sync: unsupported,
    fd_statfs: unsupported,
    path_statfs: unsupported,
    sysinfo: unsupported,
    cwd_route: () => CwdRoute.PREOPENS,
    getcwd: (buf: number, capacity: number, used: number) => paths.getcwd(buf, capacity, used),
    inotify_init1: noSystem,
    inotify_add_watch: noSystem,
    inotify_rm_watch: noSystem,
  }
}

/**
 * Truncate by path through Preview 1, which has no such call: open, set the size, close. The
 * opened descriptor is written over the first bytes of the guest's own path, which Preview 1 has
 * read by then, and those bytes are put back; the guest is blocked in this call meanwhile.
 */
function stockTruncate(
  preview1: StockPreview1,
  memory: WebAssembly.Memory,
  dirfd: number,
  path: number,
  pathLength: number,
  size: bigint,
): number {
  if (path + Math.max(pathLength, FD_BYTES) > memory.buffer.byteLength) return EFAULT
  const view = new DataView(memory.buffer)
  const saved = view.getUint32(path, true)
  const rights = RIGHT_FD_WRITE | RIGHT_FD_FILESTAT_SET_SIZE
  const opened = preview1.path_open(
    dirfd,
    LOOKUP_SYMLINK_FOLLOW,
    path,
    pathLength,
    0,
    rights,
    0n,
    0,
    path,
  )
  const fd = view.getUint32(path, true)
  view.setUint32(path, saved, true)
  if (opened !== 0) return opened
  const resized = preview1.fd_filestat_set_size(fd, size)
  const closed = preview1.fd_close(fd)
  return resized === 0 ? closed : resized
}

/**
 * The `runtime_net` imports of Waffle's sockets object (`waffle-sockets.o`) for a stock host,
 * which has no kernel sockets. Each returns the positive WASI errno `ENOSYS`, as the `runtime_net`
 * ABI does, so `socket()` and every other socket call fail with `ENOSYS`.
 */
export const stockRuntimeNet = Object.fromEntries(
  [
    "socket",
    "socketpair",
    "bind",
    "listen",
    "connect",
    "accept4",
    "getsockname",
    "getpeername",
    "getsockopt",
    "setsockopt",
    "send",
    "recv",
    "sendto",
    "recvfrom",
    "sendmsg",
    "recvmsg",
    "shutdown",
  ].map((name) => [name, unsupported]),
)

/** A command ended by a signal's default action. Its shell status is `128 + signal`. */
export class CommandSignalExit extends Error {
  readonly signal: number
  readonly status: number
  constructor(signal: number) {
    super(`terminated by signal ${signal}`)
    this.signal = signal
    this.status = 128 + signal
  }
}

function signalResult(run: () => number): number {
  try {
    return run()
  } catch (error) {
    if (error instanceof ProcessError) return -error.errno
    throw error
  }
}

function dispatchStandaloneSignals(
  getDispatch: (() => unknown) | undefined,
  counters: { criticalDepth: number; hostDepth: number },
): void {
  const fn = getDispatch?.()
  if (typeof fn !== "function" || counters.criticalDepth > 0) return
  const dispatch = fn as () => number
  while (counters.criticalDepth === 0 && counters.hostDepth < MAX_SIGNAL_NESTING) {
    const savedCritical = counters.criticalDepth
    counters.criticalDepth = savedCritical + 1
    counters.hostDepth++
    let flags = 0
    try {
      flags = dispatch() | 0
    } finally {
      counters.hostDepth--
      counters.criticalDepth = savedCritical
    }
    if ((flags & DispatchFlags.RAN) === 0) break
  }
}

const SIGNO_BYTES = 4
const NS_PER_SEC = 1_000_000_000

const CommandTimeout = {
  ZERO: "zero",
  POSITIVE: "positive",
  INVALID: "invalid",
} as const
type CommandTimeoutKind = (typeof CommandTimeout)[keyof typeof CommandTimeout]

function zeroRawSiginfo(view: DataView): void {
  for (let offset = 0; offset < RAW_SIGINFO_BYTES; offset += 4) {
    view.setInt32(offset, 0, true)
  }
}

function parseCommandTimeout(view: DataView): CommandTimeoutKind {
  const sec = view.getBigInt64(0, true)
  const nsec = view.getInt32(8, true)
  if (sec < 0n || nsec < 0 || nsec >= NS_PER_SEC) return CommandTimeout.INVALID
  return sec === 0n && nsec === 0 ? CommandTimeout.ZERO : CommandTimeout.POSITIVE
}

/** `changeSignalMask` for a command: a terminating signal the change makes due ends it. */
function changeCommandMask(
  state: ReturnType<typeof createSignalState>,
  how: number,
  set: bigint,
): { readonly previous: bigint; readonly stopped: boolean } {
  const change = changeSignalMask(state, how, set)
  if (change.fatal) throw new CommandSignalExit(change.fatal)
  return { previous: change.previous, stopped: Boolean(change.stop) }
}

/**
 * `runtime_proc` signal imports (`signal`, `signal_mask`, `signal_pending`, `claim_signal`,
 * `sigsuspend`, `sigtimedwait`) for one command outside Waffle, over the kernel's own signal
 * cells. Waffle's libc links them for `abort()` and the POSIX signal calls. A default action that
 * ends the command throws `CommandSignalExit`. One that stops it returns `-ENOTSUP`, as the kernel
 * does for a process without job control: nothing here could continue the command. The call's
 * other effects stay, so an unblocked signal stays unblocked.
 */
export function commandSignalImports(
  memory: () => WebAssembly.Memory,
  getDispatch?: () => unknown,
) {
  const state = createSignalState()
  const counters = { criticalDepth: 0, hostDepth: 0 }
  const view = (ptr: number, length = SIGSET_BYTES) => {
    ptr >>>= 0
    const buffer = memory().buffer
    if (ptr + length > buffer.byteLength) return undefined
    return new DataView(buffer, ptr, length)
  }
  return {
    signal(signal: number, mode: number): number {
      if (signal === 0) {
        if (mode === RuntimeSignalMode.DEFAULT) return takeSignal(state)
        if (mode === RuntimeSignalMode.CHECK_FATAL) return 0
        if (mode === RuntimeSignalMode.CRITICAL_ENTER) {
          counters.criticalDepth++
          return 0
        }
        if (mode === RuntimeSignalMode.CRITICAL_EXIT) {
          if (counters.criticalDepth > 0) counters.criticalDepth--
          return 0
        }
        if (mode === RuntimeSignalMode.CRITICAL_EXIT_DISPATCH) {
          if (counters.criticalDepth > 0) counters.criticalDepth--
          dispatchStandaloneSignals(getDispatch, counters)
          return 0
        }
        return -EINVAL
      }
      return signalResult(() => {
        if (mode === RuntimeSignalMode.ABORT) {
          if (signal !== Signal.SIGABRT) return -EINVAL
          throw new CommandSignalExit(Signal.SIGABRT)
        }
        if (mode === RuntimeSignalMode.QUERY) return signalDisposition(state, signal)
        const chldFlags = mode & RuntimeSignalFlags.CHLD_MASK
        const baseMode = mode & ~RuntimeSignalFlags.CHLD_MASK
        if (baseMode < RuntimeSignalMode.DEFAULT || baseMode > RuntimeSignalMode.RAISE) {
          return -EINVAL
        }
        if (
          chldFlags !== 0 &&
          (signal !== Signal.SIGCHLD || baseMode === RuntimeSignalMode.RAISE)
        ) {
          return -EINVAL
        }
        if (baseMode === RuntimeSignalMode.RAISE) {
          const action = publishSignal(state, signal)
          if (action === SignalAction.DEFAULT) throw new CommandSignalExit(signal)
          if (action === SignalAction.STOP) return -ENOTSUP
          dispatchStandaloneSignals(getDispatch, counters)
          return 0
        }
        if (baseMode > RuntimeSignalMode.HANDLE) return -EINVAL
        const outcome = applySignalDisposition(state, signal, baseMode)
        if (outcome === SignalDispositionOutcome.FATAL) throw new CommandSignalExit(signal)
        return outcome === SignalDispositionOutcome.STOP ? -ENOTSUP : 0
      })
    },
    signal_mask(how: number, setPtr: number, oldPtr: number): number {
      const noDispatch = (how & RuntimeSigmaskFlags.NO_DISPATCH) !== 0
      const baseHow = how & ~RuntimeSigmaskFlags.NO_DISPATCH
      const old = oldPtr === 0 ? undefined : view(oldPtr)
      const set = setPtr === 0 ? undefined : view(setPtr)
      if ((oldPtr !== 0 && !old) || (setPtr !== 0 && !set)) return -EFAULT
      return signalResult(() => {
        const change = set
          ? changeCommandMask(state, baseHow, set.getBigUint64(0, true))
          : { previous: signalMask(state), stopped: false }
        old?.setBigUint64(0, change.previous, true)
        if (set && !noDispatch) dispatchStandaloneSignals(getDispatch, counters)
        return change.stopped ? -ENOTSUP : 0
      })
    },
    signal_pending(ptr: number): number {
      const target = view(ptr)
      if (!target) return -EFAULT
      target.setBigUint64(0, blockedPendingSignals(state), true)
      return 0
    },
    claim_signal(infoPtr: number): number {
      const target = view(infoPtr, RAW_SIGINFO_BYTES)
      if (!target) return -EFAULT
      const sig = takeSignal(state)
      if (sig === 0) return 0
      zeroRawSiginfo(target)
      return sig
    },
    sigsuspend(maskPtr: number, maskLen: number): number {
      const len = maskLen >>> 0
      if (len !== 0 && len !== SIGSET_BYTES) return -EINVAL
      const maskView = len === SIGSET_BYTES ? view(maskPtr, SIGSET_BYTES) : undefined
      if (len === SIGSET_BYTES && !maskView) return -EFAULT
      return signalResult(() => {
        if (!maskView) {
          dispatchStandaloneSignals(getDispatch, counters)
          return -EINTR
        }
        const waiting = changeCommandMask(
          state,
          SignalMaskHow.SETMASK,
          maskView.getBigUint64(0, true),
        )
        dispatchStandaloneSignals(getDispatch, counters)
        const restored = changeCommandMask(state, SignalMaskHow.SETMASK, waiting.previous)
        dispatchStandaloneSignals(getDispatch, counters)
        return waiting.stopped || restored.stopped ? -ENOTSUP : -EINTR
      })
    },
    sigtimedwait(setPtr: number, signoPtr: number, infoPtr: number, timeoutPtr: number): number {
      if (setPtr === 0 || signoPtr === 0) return -EFAULT
      const setView = view(setPtr, SIGSET_BYTES)
      const signoView = view(signoPtr, SIGNO_BYTES)
      const infoView = infoPtr === 0 ? undefined : view(infoPtr, RAW_SIGINFO_BYTES)
      const timeoutView = timeoutPtr === 0 ? undefined : view(timeoutPtr, RAW_TIMESPEC_BYTES)
      if (
        !setView ||
        !signoView ||
        (infoPtr !== 0 && !infoView) ||
        (timeoutPtr !== 0 && !timeoutView)
      ) {
        return -EFAULT
      }
      const timeoutKind = timeoutView ? parseCommandTimeout(timeoutView) : undefined
      if (timeoutKind === CommandTimeout.INVALID) return -EINVAL
      const waitMask = setView.getBigUint64(0, true) & CATCHABLE_SIGNALS_MASK
      const claimed = takeMaskedPendingSignalWithInfo(state, waitMask)
      if (claimed.signal !== 0) {
        signoView.setInt32(0, claimed.signal, true)
        if (infoView) zeroRawSiginfo(infoView)
        return 0
      }
      return timeoutKind === CommandTimeout.ZERO ? -EAGAIN : -ENOSYS
    },
  }
}

const CLOEXEC_QUERY = 2
const FD_CLOEXEC = 1
const EMULATED_PID = 42
const noSupport = () => -ENOTSUP
const noSystem = () => -ENOSYS

/**
 * The interval and POSIX timer imports libc.a's `alarm`, `setitimer` and `timer_*` link. Outside
 * Waffle no timer can deliver a signal, so each reports `ENOSYS`.
 */
const unsupportedTimers = {
  itimer_get: noSystem,
  itimer_set: noSystem,
  timer_create: noSystem,
  timer_settime: noSystem,
  timer_gettime: noSystem,
  timer_getoverrun: noSystem,
  timer_delete: noSystem,
}

/**
 * The `runtime_proc` namespace a Waffle command needs outside Waffle: its process calls, signals, the
 * prepared program's interrupt checkpoint, and TTY and timer stubs.
 */
export function commandProcessImports(
  memory: () => WebAssembly.Memory,
  getDispatch?: () => unknown,
) {
  return {
    fd_cloexec: (_fd: number, mode: number) => (mode === CLOEXEC_QUERY ? FD_CLOEXEC : 0),
    dup: noSupport,
    fd_dup: noSupport,
    pipe2: noSupport,
    clock_nanosleep: noSystem,
    children_cpu_time: unsupported,
    process_id: () => EMULATED_PID,
    parent_process_id: noSystem,
    thread_id: noSystem,
    kill: noSystem,
    kill_group: noSystem,
    probe_process: noSystem,
    sigqueue: noSystem,
    waitid: noSystem,
    // The library takes the error for no time, and the command has no children.
    children_cpu_time: noSystem,
    spawn: noSystem,
    exec: noSystem,
    start_status: noSystem,
    release_start_status: noSystem,
    setsid: noSystem,
    setpgid: noSystem,
    getpgid: noSystem,
    getsid: noSystem,
    fill_stdio: noSystem,
    prlimit: noSystem,
    ...commandSignalImports(memory, getDispatch),
    // Nothing outside Waffle can end the command between calls. A raised signal dispatches at
    // once, or stays pending while the guest is in a critical section or blocks it and dispatches
    // when the guest leaves the section or changes its mask, so a checkpoint never has an outcome
    // to report.
    [wasmFormat.WASM_FATAL_IMPORT]: () => 0,
    ...unsupportedTimers,
    tty_openpt: noSystem,
    tty_open_peer: noSystem,
    tty_ioctl: () => -ENOTTY,
    reboot: noSystem,
    eventfd: noSystem,
    timerfd_create: noSystem,
    timerfd_settime: noSystem,
    timerfd_gettime: noSystem,
    signalfd: noSystem,
    pidfd_open: noSystem,
    epoll_create1: noSystem,
    epoll_ctl: noSystem,
    epoll_pwait: noSystem,
    ppoll: noSystem,
  }
}

const CLOCK_REALTIME = 0
const MAX_TIMESTAMP = 0xffff_ffff_ffff_ffffn
const ClockFlag = { realtime: "clock-realtime-ns", requireRead: "require-clock-read" } as const

function parseRealtime(value?: string): bigint | undefined {
  if (value === undefined) return undefined
  if (!/^\d+$/.test(value) || BigInt(value) > MAX_TIMESTAMP)
    throw new Error(`--${ClockFlag.realtime} expects unsigned 64-bit nanoseconds`)
  return BigInt(value)
}

function commandClock(host: StockClock, memory: () => WebAssembly.Memory, realtime?: bigint) {
  let read = false
  const clock: StockClock = {
    poll_oneoff: host.poll_oneoff,
    clock_time_get(id, precision, output) {
      if (id !== CLOCK_REALTIME || realtime === undefined)
        return host.clock_time_get(id, precision, output)
      const view = new DataView(memory().buffer)
      output >>>= 0
      if (output + BigUint64Array.BYTES_PER_ELEMENT > view.byteLength) return EFAULT
      view.setBigUint64(output, realtime, true)
      return SUCCESS
    },
  }
  return {
    // A poll deadline uses the same time base but isn't a guest clock_time_get call.
    poll_oneoff: stockPoll(clock, memory),
    clock_time_get(id: number, precision: bigint, output: number) {
      const status = clock.clock_time_get(id, precision, output)
      if (id === CLOCK_REALTIME && status === SUCCESS) read = true
      return status
    },
    wasRead: () => read,
  }
}

interface WasiCommandOptions {
  readonly realtime?: bigint
  readonly requireClockRead?: boolean
  readonly cwd?: string
  readonly args: string[]
  readonly env: Readonly<Record<string, string>>
  readonly preopens: Readonly<Record<string, string>>
  /** The lock table from `loadStockLocks`, loaded once before the first command runs. */
  readonly locks: StockLocks
}

function instantiateCommand(
  module: WebAssembly.Module,
  imports: WebAssembly.Imports,
  route: () => number,
) {
  let ready = false
  let violation: Error | undefined
  for (const [namespace, bindings] of Object.entries(imports)) {
    for (const [name, fn] of Object.entries(bindings)) {
      if (typeof fn !== "function" || fn === route) continue
      bindings[name] = (...args: unknown[]) => {
        if (ready) return fn(...args)
        violation ??= new Error(
          `Wasm start section called ${namespace}.${name} before command entry`,
        )
        throw violation
      }
    }
  }
  const instance = new WebAssembly.Instance(module, imports)
  if (violation) throw violation
  ready = true
  return instance
}

/**
 * The stock host needs Node's `node:wasi`. Bun's ignores `returnOnExit`: `start()` returns
 * nothing and `proc_exit` ends the whole process, so the guest's status and every check made
 * after it, such as `--require-clock-read`, would be lost.
 */
export class StockHostUnavailableError extends Error {
  override name = "StockHostUnavailableError"
  constructor() {
    super(
      "The stock Preview 1 host needs Node 26: Bun's node:wasi does not return the guest's exit status",
    )
  }
}

export function runWasiCommand(bytes: Uint8Array, options: WasiCommandOptions): number {
  const own = memoryForProgram(bytes)
  const abi = inspectDefaultLauncherAbi(bytes, {
    rewritten: true,
    privateCommand: true,
    hostMemory: own !== undefined,
  })
  if (!abi.valid) throw new TypeError(abi.reason)
  if (process.versions.bun !== undefined) throw new StockHostUnavailableError()
  const module = new WebAssembly.Module(bytes as Uint8Array<ArrayBuffer>)
  const { args, env, preopens, cwd } = options
  const wasi = new WASI({ version: "preview1", args, env, preopens, returnOnExit: true })
  // A Wasm start section can call an import before the instance exposes its exports.
  const guest: { memory?: WebAssembly.Memory; dispatch?: unknown } = {}
  const guestMemory = () => {
    if (!guest.memory) throw new Error("WASI command memory is required before a Waffle import")
    return guest.memory
  }
  const preview1 = wasi.wasiImport as unknown as StockPreview1 & StockLockPreview1 & StockClock
  const locks = options.locks(() => preview1, guestMemory)
  const paths = new StockPaths(() => preview1, guestMemory, cwd, Object.keys(preopens))
  const fs = stockRuntimeFs(paths)
  const clock = commandClock(preview1, guestMemory, options.realtime)
  const instance = instantiateCommand(
    module,
    {
      wasi_snapshot_preview1: {
        ...wasi.wasiImport,
        ...paths.calls,
        ...locks.preview1,
        poll_oneoff: clock.poll_oneoff,
        clock_time_get: clock.clock_time_get,
      },
      runtime_proc: commandProcessImports(guestMemory, () => guest.dispatch),
      runtime_fs: { ...fs, ...locks.runtimeFs },
      runtime_net: { ...stockRuntimeNet },
      ...(own && { env: { memory: own } }),
    },
    fs.cwd_route,
  )
  if (!(instance.exports.memory instanceof WebAssembly.Memory))
    throw new Error("Expected a WASI command exporting memory")
  guest.memory = instance.exports.memory
  guest.dispatch = instance.exports.__waffle_signal_dispatch
  // Only a packed program has it.
  const ask = instance.exports[ASK_TABLE]
  if (ask instanceof WebAssembly.Table) answerProgram(ask, guest.memory)
  try {
    const status = wasi.start(instance)
    if (status === SUCCESS && options.requireClockRead && !clock.wasRead())
      throw new Error("Guest did not read the realtime clock")
    return status
  } catch (error) {
    if (error instanceof CommandSignalExit) return error.status
    throw error
  }
}

function assignments(values: readonly string[], option: string): Record<string, string> {
  return Object.fromEntries(
    values.map((pair) => {
      const separator = pair.indexOf("=")
      if (separator < 1) throw new Error(`Expected ${option} NAME=VALUE`)
      return [pair.slice(0, separator), pair.slice(separator + 1)]
    }),
  )
}

/** Without `--cwd`, the guest starts where the host does if a `--dir` covers it, else at `/`. */
function commandCwd(cwd: string | undefined, directories: readonly DirectoryGrant[]): string {
  return cwd ?? guestPathOf(process.cwd(), directories) ?? "/"
}

function directoryGrants(values: readonly string[]): DirectoryGrant[] {
  return Object.entries(assignments(values, "--dir")).map(([guest, host]) => ({ guest, host }))
}

/** A guest that shares its memory with threads or other images is the kernel's job. */
const sharesMemory = (bytes: Uint8Array): boolean => memoryLimits(bytes)?.isShared ?? false

/** A host that cannot run the stock path is the runner's "cannot execute" status, not a crash. */
function stockStatus(run: () => number): number {
  try {
    return run()
  } catch (error) {
    if (!(error instanceof StockHostUnavailableError)) throw error
    process.stderr.write(`${error.name}: ${error.message}\n`)
    return CANNOT_EXECUTE
  }
}

/** Options only the stock host serves; the kernel path refuses them instead of ignoring them. */
const StockOnlyFlag = { argv0: "argv0", ...ClockFlag } as const

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      [ClockFlag.realtime]: { type: "string" },
      [ClockFlag.requireRead]: { type: "boolean" },
      cwd: { type: "string" },
      [StockOnlyFlag.argv0]: { type: "string" },
      env: { type: "string", multiple: true, default: [] },
      dir: { type: "string", multiple: true, default: [] },
    },
  })
  const [path, ...args] = positionals
  if (!path) throw new Error("Pass -- COMMAND.wasm [ARG ...]")
  const bytes = readFileSync(path)
  const directories = directoryGrants(values.dir)
  const env = assignments(values.env, "--env")
  if (sharesMemory(bytes)) {
    const stockOnly = Object.values(StockOnlyFlag).filter((flag) => values[flag] !== undefined)
    if (stockOnly.length)
      throw new Error(
        `--${stockOnly.join(", --")} applies only to guests with a memory of their own`,
      )
    const [directory] = directories
    if (!directory || values.dir.length !== 1)
      throw new Error("A shared-memory program requires exactly one --dir host directory on Linux")
    process.exitCode = await runKernelCommand({
      program: path,
      args,
      cwd: values.cwd,
      env,
      directory,
    })
  } else {
    const options = {
      realtime: parseRealtime(values[ClockFlag.realtime]),
      requireClockRead: values[ClockFlag.requireRead],
      cwd: commandCwd(values.cwd, directories),
      args: [values.argv0 ?? path].concat(args),
      env,
      preopens: Object.fromEntries(directories.map(({ guest, host }) => [guest, host])),
      locks: await loadStockLocks(),
    }
    process.exitCode = stockStatus(() => runWasiCommand(bytes, options))
  }
}
