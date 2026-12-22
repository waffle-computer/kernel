import { sinceBootNs, unixNowNs } from "../control/boot-clock.js"
import { type ControlCells } from "../control/cells.js"
import type { CpuClock } from "../control/cpu-clock.js"
import {
  OpenDescription,
  type Descriptor,
  type DescriptorTable,
  type Readiness,
  type Resource,
  type Stream,
} from "../descriptors.js"
import {
  ROOT_HANDLE,
  FilesystemError,
  fileTimeNow,
  PROBE_PATH_LIMIT,
  type FileHandle,
  type FileSystem,
  type FileTime,
  type ProbeKind,
  type TtyDeviceIdentity,
  type TtyDeviceKind,
} from "../filesystem.js"
import { type GuestWatchTable } from "./guest-watch.js"
import { type MemoryViews } from "../memory-views.js"
import type { SignalDispatcherHandle } from "../control/signal-restart.js"
import { decodePathBytes, snapshotPathBytes } from "../path-bytes.js"

import { EFAULT, EINVAL, EPERM, SUCCESS } from "../control/errno.js"
import { NodeKinds } from "../node-kinds.js"
import { LOOKUP_SYMLINK_FOLLOW } from "./preview1-flags.js"
import { WasiSize } from "./layout.js"
import { EventRecord, SubscriptionRecord } from "./poll-layout.js"
export {
  EACCES,
  EBADF,
  EEXIST,
  EFAULT,
  EFBIG,
  EINTR,
  EINVAL,
  EIO,
  EISDIR,
  ENOBUFS,
  ENOENT,
  ENOLCK,
  ENOSYS,
  ENOTCAPABLE,
  ENOTDIR,
  ENOTSOCK,
  ENOTSUP,
  EPIPE,
  ERANGE,
  EROFS,
  ESPIPE,
  SUCCESS,
} from "../control/errno.js"

/** Unsigned 32-bit encoding of wasi-libc's `AT_FDCWD` (`-2`), reserved above `MAX_DESCRIPTOR`. */
export const WASI_AT_FDCWD = 0xffff_fffe

const MAX_FILE_SIZE = BigInt(Number.MAX_SAFE_INTEGER)
export function isSupportedFileSize(size: bigint): boolean {
  return size >= 0n && size <= MAX_FILE_SIZE
}

// filetype, oflags / fdflags
export {
  FT_UNKNOWN,
  FT_CHAR,
  FT_DIR,
  FT_FILE,
  FT_SOCKET,
  FT_SOCKET_DGRAM,
  FT_SYMLINK,
  LOOKUP_SYMLINK_FOLLOW,
  O_CREAT,
  O_DIRECTORY,
  O_EXCL,
  O_TRUNC,
  PREVIEW1_OFLAGS,
} from "./preview1-flags.js"
/** Waffle libc-profile open flag bit (carried by `path_open_mode` and `path_open_cooperative`). */
export const O_NOCTTY = 16
/**
 * Waffle libc-profile open flag bit carried by `path_open_mode`: the open is for writing
 * (`O_WRONLY` or `O_RDWR`), so a directory fails EISDIR in the same lookup, as Linux's `may_open`
 * refuses it. Preview 1 rights carry no access mode.
 */
export const O_WRITE = 32
/** Private path_open_mode flag: install the binding with FD_CLOEXEC. */
export const O_CLOEXEC = 64
/**
 * Private path_open_mode flag: open a path-only description (Linux `O_PATH`). It names the inode
 * without opening it, so every other bit but `O_DIRECTORY` and close-on-exec, and a lookup flag's
 * `O_NOFOLLOW`, is dropped. See docs/host-abi.md#path-only-descriptors.
 */
export const O_PATH = 128

/** A pseudoterminal slave, named by `/dev/pts/N` or, for the boot console, `/dev/console`. */
export type TtySlaveDeviceIdentity = Extract<
  TtyDeviceIdentity,
  { kind: typeof TtyDeviceKind.PTS | typeof TtyDeviceKind.CONSOLE }
>

/** The process's terminal devices, which the terminal owner serves. */
export interface TtyDevices {
  /** Open a checked devfs identity (`ptmx`, `tty`, `console` or `pts`): a `Stream`, or a positive
   * WASI errno. */
  open(device: TtyDeviceIdentity, flags: number): Stream | number
  /** Change a slave's mode (`chmod`/`fchmod` of `/dev/pts/N` or `/dev/console`): `SUCCESS` or a
   * positive WASI errno. */
  setMode(device: TtySlaveDeviceIdentity, mode: number): number
}

export { RIGHTS_TTY } from "../rights.js"

export const CLOCK_REALTIME = 0
export const CLOCK_MONOTONIC = 1
export type SupportedClock = typeof CLOCK_REALTIME | typeof CLOCK_MONOTONIC
export function isSupportedClock(id: number): id is SupportedClock {
  return id === CLOCK_REALTIME || id === CLOCK_MONOTONIC
}
/** The process's and the calling thread's CPU time. They can be read, but no timer waits on them. */
export const CLOCK_PROCESS_CPUTIME_ID = 2
export const CLOCK_THREAD_CPUTIME_ID = 3
export { SUBCLOCK_ABSTIME, EVENTTYPE_CLOCK } from "./poll-layout.js"
export const EVENTTYPE_FD_READ = 1
export const EVENTTYPE_FD_WRITE = 2
/**
 * Waffle's subscription to a descriptor's state alone, as Linux's `poll` watches a `pollfd` whose
 * events are 0: it fires only on `ERR`, `HUP` or `NVAL`. Preview 1 defines tags 0 to 2, so a stock
 * host refuses this one. See docs/host-abi.md#poll-state.
 */
export const EVENTTYPE_FD_STATE = 3
/**
 * Waffle's subscription to `POLLRDHUP` alone (used when a `pollfd` asks for `POLLRDHUP` without
 * `POLLIN`, keeping every `pollfd` within two subscriptions). Fires on `POLLRDHUP`, `POLLERR`,
 * `POLLHUP`, or `POLLNVAL`. See docs/host-abi.md#poll-state.
 */
export const EVENTTYPE_FD_RDHUP = 4
export const EVENTRWFLAGS_HANGUP = 1

export function pollHangup(kind: Resource["kind"], type: number, state: Readiness): boolean {
  return state.hangup && (kind !== NodeKinds.SOCKET || type === EVENTTYPE_FD_READ)
}

export interface WasiOptions {
  /** Logical process PID reported in advisory lock queries (F_GETLK). Defaults to 1. */
  pid?: number
  args: readonly string[]
  env: Record<string, string>
  fs: FileSystem
  /** Optional explicit 32-char lowercase hex machine-id(5) override for synthetic `/etc/machine-id`. */
  machineId?: string
  /** Explicit guest adapter namespaces; unknown imports fail before instantiation. */
  namespaces?: WebAssembly.Imports
  /**
   * Reserved socket number used by a guest adapter, not an ordinary descriptor. The kernel keeps
   * it out of its allocator for the process's lifetime.
   */
  hostCallFd?: number
  /** Preopened directories: guest name -> absolute path in `fs`. */
  preopens: Record<string, string>
  /** Child descriptor targets reserved before preopens are placed. */
  reservedFds?: readonly number[]
  /** Optional blocking stdin for subprocess pipes; absent means EOF. */
  stdin?(cap: number): Uint8Array | number
  /** Bound endpoints replace the default terminal descriptions (for example child pipes). */
  stdio?: Partial<Record<0 | 1 | 2, Stream | null>>
  stdout(data: Uint8Array): void
  stderr(data: Uint8Array): void
  /** Host diagnostics may follow live stderr independently of a terminal destination callback. */
  diagnostic?(data: Uint8Array): void
  /** Blocks the calling thread for `ms` milliseconds when no shared notification exists. */
  sleep(ms: number): void
  /**
   * Selects the process's exit `status` before `proc_exit` drops watches, releases locks and
   * closes descriptors. A terminal result selected earlier keeps winning.
   */
  exiting?(status: number): void
  /**
   * The image is one of several threads of its process. Its `proc_exit` ends the process without
   * releasing locks or closing descriptors here: sibling threads still share them until they
   * stop, and the kernel releases them when the process exits.
   */
  threaded?: boolean
  /** Checked before blocking waits so fatal signals unwind instead of returning EINTR. */
  checkActive?(): void
  /** Fatal-only check (never parks on job stop); used while a service request is live. */
  checkFatal?(): void
  /** Returns true when this process image is job-stopped; used to cancel-before-park while live. */
  isJobStopped?(): boolean
  /** Parks while job-stopped once no service request is live. */
  parkIfJobStopped?(): void
  /** Per-thread park word woken by signals, sockets, VFS, TTY, and owner loss. */
  park?: Int32Array
  /** Process-directory wake word shared by same-root pipes, child/job events, and signals. */
  directoryWake?: Int32Array
  /** Checked before every WASI / runtime_fs import (e.g. post-landing restore-only trap). */
  guardImport?(name: string): void
  /**
   * Called before an import returns an error to the guest. It throws when the guest must not see the
   * error, because the request was refused for an exec that replaces this image or because the
   * process has ended.
   */
  checkRefusal?(): void
  /** Wake word; without interruptPending, a nonzero value is ready. Poll never consumes it. */
  interrupt?: ControlCells
  /** Nonconsuming readiness when interrupt is advisory (for example handled process signals). */
  interruptPending?(): boolean
  /** Shared readiness wait. Preserve expected, observed before the readiness scan, to avoid
   * losing a publication. Embedders may check process liveness before and after this wait. */
  wait?(word: ControlCells, expected: number, milliseconds: number): void
  /** Per-image signal dispatcher for interruptible blocking WASI / `runtime_fs` imports. */
  signalDispatcher?: SignalDispatcherHandle
  /** Canonical `SIGPIPE` publisher for a socket write, or a non-empty pipe write, returning `EPIPE`. */
  raiseSigpipe?(): void
  /** The terminal devices backing `/dev/ptmx`, `/dev/tty`, `/dev/console` and `/dev/pts/N`. */
  ttyDevices?: TtyDevices
  /** This image's CPU clocks, once it runs in a process. Without them clocks 2 and 3 are `EINVAL`. */
  cpuClock?(): CpuClock | undefined
  trace?: (line: string) => void
}

// The host's own RNG, taken before anything runs: the browser engine (engine-host.js) replaces
// globalThis.crypto with the runtime's polyfill, which calls back into bun.wasm, which calls
// random_get here. `core/control/boot-clock.ts` takes the host's clock the same way.
export const encoder = new TextEncoder()
export const getRandomValues = crypto.getRandomValues.bind(crypto)

/**
 * How a path call treats its final component.
 * - `STRICT` never follows a final symlink (unlink, rename, rmdir: `link/` there is ENOTDIR).
 * - `CREATE` is `STRICT` for a call that creates the final component (mkdir, mkfifo, symlink, the
 *   new name of link). An existing entry is EEXIST even behind a trailing slash, as Linux's
 *   `filename_create` reports it, where a lookup alone would say ENOTDIR.
 * - `NOFOLLOW` follows only when a trailing slash demands a directory, as Linux lookups with the
 *   follow flag clear do.
 * - `FOLLOW` always follows.
 */
export const FinalLookup = Object.freeze({
  STRICT: "strict",
  CREATE: "create",
  NOFOLLOW: "nofollow",
  FOLLOW: "follow",
} as const)
export type FinalLookup = (typeof FinalLookup)[keyof typeof FinalLookup]
export function followsFinal(final: FinalLookup, path: string): boolean {
  return final === FinalLookup.FOLLOW || (final === FinalLookup.NOFOLLOW && path.endsWith("/"))
}
/** The lookup a Preview1 lookupflags word asks for. */
export function lookupFlags(flags: number): FinalLookup {
  return flags & LOOKUP_SYMLINK_FOLLOW ? FinalLookup.FOLLOW : FinalLookup.NOFOLLOW
}

export function guestPathname(bytes: Uint8Array, ptr: number, len: number): string {
  const path = decodePathBytes(bytes.subarray(ptr, ptr + len))
  if (path.includes("\0")) throw new FilesystemError(EINVAL)
  return path
}

/** `runtime_fs.path_probe` kinds: 1 a regular file, 2 a directory. */
export const PROBE_KINDS: readonly (ProbeKind | undefined)[] = [undefined, "file", "directory"]

function probePathEnds(input: Uint8Array): number[] | undefined {
  if (input[input.length - 1] !== 0) return undefined
  const ends: number[] = []
  for (let at = 0; at < input.length; at++) {
    if (input[at] !== 0) continue
    if (ends.length === PROBE_PATH_LIMIT) return undefined
    ends.push(at)
  }
  return ends.at(-1) === input.length - 1 ? ends : undefined
}

/** Frame the list before copying guest memory. Recheck framing in each private snapshot. */
export function probePathnames(input: Uint8Array): string[] | undefined {
  const ends = probePathEnds(input)
  if (!ends) return undefined
  const paths: string[] = []
  let start = 0
  for (const end of ends) {
    const frame = snapshotPathBytes(input.subarray(start, end + 1))
    if (frame[frame.length - 1] !== 0) return undefined
    const path = decodePathBytes(frame.subarray(0, frame.length - 1))
    if (path.includes("\0")) return undefined
    paths.push(path)
    start = end + 1
  }
  return paths
}

/** `CLOCK_MONOTONIC` counts from runtime boot in every process (`core/control/boot-clock.ts`). */
export function nowNs(clock: SupportedClock): bigint {
  return clock === CLOCK_REALTIME ? unixNowNs() : sinceBootNs()
}

function resolveRequestedTime(
  value: bigint,
  flags: number,
  setMask: number,
  nowMask: number,
  now: FileTime,
): FileTime | null {
  if (flags & setMask) return BigInt.asUintN(64, value)
  if (flags & nowMask) return now
  return null
}

/** WASI fst_flags: ATIM 1, ATIM_NOW 2, MTIM 4, MTIM_NOW 8. A time and its NOW flag together are
 * EINVAL, as in wasmtime. Null leaves that time alone; an i64 argument carries an unsigned time. */
export function requestedTimes(
  atim: bigint,
  mtim: bigint,
  flags: number,
): readonly [FileTime | null, FileTime | null] | number {
  if (flags & ~15 || (flags & 3) === 3 || (flags & 12) === 12) return EINVAL
  const now = flags & 10 ? fileTimeNow() : 0n
  return [
    resolveRequestedTime(atim, flags, 1, 2, now),
    resolveRequestedTime(mtim, flags, 4, 8, now),
  ]
}

export interface WasiState {
  readonly opts: WasiOptions
  readonly descriptors: DescriptorTable
  memory: MemoryViews
  watches?: GuestWatchTable
  readonly posixLockedHandles: Set<FileHandle>
  rootedSnapshot?: boolean
  profiledRoot?: boolean
  literalRoot?: number
  ttyDevices?: TtyDevices
  readonly explicitMachineId?: string
}

export function wasiMachineId(state: WasiState): string | undefined {
  return state.explicitMachineId ?? state.opts.fs.machineId
}

export function wasiRootNamespace(state: WasiState, profile = false): boolean {
  const fs = state.opts.fs
  const root = profile ? state.descriptors.placementRoot() : state.descriptors.cachedRoot()
  if (root?.resource.kind !== NodeKinds.DIRECTORY) return false
  const handle = root.resource.handle
  if (!profile && handle === state.literalRoot) return true
  const identity = fs.isRootDirectory?.(handle)
  if (typeof identity === "boolean") return identity
  if (profile) throw new TypeError("unknown root preopen identity")
  return false
}

export function wasiRooted(state: WasiState): boolean {
  return (state.rootedSnapshot ??= wasiRootNamespace(state))
}

/** A non-owning directory view. Its sentinel never occupies a descriptor slot. */
const rootDescription = new OpenDescription({ kind: NodeKinds.DIRECTORY, handle: ROOT_HANDLE })

export function resolveRootAuthority(state: WasiState): Descriptor | undefined {
  if (state.profiledRoot !== true) return undefined
  const root = state.descriptors.rootPreopen()
  try {
    if (
      root &&
      (root.resource.kind !== NodeKinds.DIRECTORY ||
        !state.opts.fs.isRootDirectory?.(root.resource.handle))
    )
      return undefined
  } catch (error) {
    if (error instanceof FilesystemError) return undefined
    throw error
  }
  if (root) return rootView(root.rightsBase, root.rightsInheriting)
  const grant = state.descriptors.readRootGrant()
  return grant && rootView(grant.base, grant.inheriting)
}

function rootView(rightsBase: bigint, rightsInheriting: bigint): Descriptor {
  return {
    description: rootDescription,
    resource: rootDescription.resource,
    rightsBase,
    rightsInheriting,
  }
}

/** An explicit fd reopen also works on plain Preview 1 with a live root preopen. */
export function reopenRoot(state: WasiState): Descriptor | undefined {
  return state.profiledRoot ? resolveRootAuthority(state) : state.descriptors.rootPreopen()
}

function allowsAbsolute(state: WasiState, fd: number): boolean {
  return fd >>> 0 === WASI_AT_FDCWD && state.profiledRoot === true
}

export function checkPathOperand(state: WasiState, fd: number, name: string): void {
  if (name.startsWith("/") && !allowsAbsolute(state, fd))
    throw new FilesystemError(EPERM, "Absolute path requires an admitted process root")
}

export function readPathOperand(state: WasiState, fd: number, ptr: number, len: number): string {
  const path = wasiReadPathname(state, ptr, len)
  checkPathOperand(state, fd, path)
  return path
}

export function wasiReadPathname(state: WasiState, ptr: number, len: number): string {
  ptr >>>= 0
  len >>>= 0
  const bytes = state.memory.bytes()
  if (ptr > bytes.length || len > bytes.length - ptr) throw new FilesystemError(EFAULT)
  return guestPathname(bytes, ptr, len)
}

export function wasiWriteResult(state: WasiState, result: number, out: number): number {
  if (result < 0) return -result
  state.memory.view().setUint32(out >>> 0, result, true)
  return SUCCESS
}

export function pollMemoryError(
  byteLength: number,
  input: number,
  output: number,
  count: number,
  events: number,
): number {
  if (count === 0 || count * SubscriptionRecord.Bytes > byteLength - input) return EINVAL
  if (output + count * EventRecord.Bytes > byteLength || events + WasiSize.Bytes > byteLength)
    return EFAULT
  return SUCCESS
}
