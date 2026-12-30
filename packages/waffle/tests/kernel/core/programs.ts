/** The calls of a program, for the small kernels of `../world.ts`, which have none. */
import { setProcessWord } from "../processes.ts"
import { causeOf, parkPlacement, type Placement, type Seat } from "../../../kernel/abi/placement.ts"
import { TypeFlag } from "../../../kernel/abi/socket-wire.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"
import {
  Open,
  RIGHT_READ,
  RIGHT_READDIR,
  RIGHT_WRITE,
  SetTime,
  type SignalMode,
  WaitId,
  WaitOption,
  Whence,
} from "../../../kernel/abi/wire.ts"
import { App, APP_BASE } from "../../../kernel/tables/rows.ts"
import { Domain, SocketType } from "../../../kernel/tables/sockets.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { makePlace, type Place } from "../../../kernel/worker/program.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { FOLLOW, STAT_BYTES } from "../../../kernel/abi/file-calls.ts"
import { LockKind, LockMode } from "../../../kernel/tables/file-locks.ts"
import { P, type Signal } from "../../../kernel/tables/layout.ts"
import { STEP_LOOKS } from "../../../kernel/tables/store.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { StillWaits } from "../still-waits.ts"
import { AT_CWD, type World } from "../world.ts"
import { Command, Flock } from "./added.ts"
import { type Asked, putQuestions } from "./polling.ts"
import { putAddress, SOCKET_IMPORTS, type SocketName } from "./socket-steps.ts"
import "./sockets.ts"
import { putText } from "./put-text.ts"

const GUEST_PAGES = 3
const MEMORY = { initial: GUEST_PAGES, maximum: GUEST_PAGES } as const
/** `OUT` has room for what `fstat` tells. */
const [IOVS, OUT, PATH, QUESTIONS, ANSWERS, BUFFER] = [0, 256, 512, 1024, 2048, 4096] as const
/** Up to the texts. */
const BUFFER_BYTES = 61_440
/** Where the signals are that a call asks for, and a time that is over at once. */
const [SIGNALS, NO_TIME] = [384, 392] as const
/** The soft limit and the hard one: what they become, and what they were. */
const [LIMIT, LIMIT_BEFORE] = [416, 432] as const
/** No limit, as C writes it. */
export const INFINITE = 0xffff_ffff_ffff_ffffn
/** Where the texts of a call are. */
const TEXTS = [65536, 65536 + 8192] as const
const WASI = "wasi_snapshot_preview1"
const PROC = "runtime_proc"
const FS = "runtime_fs"
const WAIT = "__waffle_wait32"
const FOR_EVER = -1n
const WANTED = [
  [FS, "fd_filestat_ext"],
  [FS, "fd_filestat_set_mode"],
  [FS, "path_access"],
  [FS, "path_filestat_ext"],
  [FS, "path_filestat_set_mode"],
  [FS, "path_open_mode"],
  [FS, "path_truncate"],
  [FS, "sync"],
  [FS, "memfd_create"],
  [WASI, "fd_allocate"],
  [WASI, "fd_filestat_set_size"],
  [WASI, "fd_filestat_set_times"],
  [WASI, "fd_pread"],
  [WASI, "fd_pwrite"],
  [FS, "path_open_mode"],
  [FS, "fd_flock"],
  [FS, "fd_lock"],
  [FS, "path_mkfifo"],
  [WASI, "fd_read"],
  [WASI, "fd_readdir"],
  [WASI, "fd_seek"],
  [WASI, "fd_sync"],
  [WASI, "fd_write"],
  [WASI, "fd_fdstat_set_flags"],
  [WASI, "fd_renumber"],
  ["runtime_fs", "umask"],
  ["runtime_fs", "chdir"],
  ["runtime_fs", "fchdir"],
  [PROC, "fd_cloexec"],
  [PROC, "fd_dup"],
  [WASI, "path_create_directory"],
  [WASI, "path_filestat_set_times"],
  [WASI, "path_link"],
  [WASI, "path_readlink"],
  [WASI, "path_remove_directory"],
  [WASI, "path_rename"],
  [WASI, "path_symlink"],
  [WASI, "path_unlink_file"],
  [PROC, "pipe2"],
  [PROC, "waitid"],
  [WASI, "poll_oneoff"],
  [WASI, "fd_close"],
  [PROC, "tty_openpt"],
  [PROC, "tty_open_peer"],
  [PROC, "tty_ioctl"],
  [PROC, "kill"],
  [PROC, "kill_group"],
  [PROC, "setpgid"],
  [PROC, "setsid"],
  [PROC, "signal"],
  [PROC, "sigtimedwait"],
  [PROC, "prlimit"],
  [PROC, "thread_kill"],
  [PROC, "thread_exit"],
  // A program that can have threads keeps the files of its calls.
  ["wasi", "thread-spawn"],
  ...Object.values(SOCKET_IMPORTS).map(([module, name]) => [module, name] as const),
] as const

/** The process `task` is the only one left of app number `app`, which the process `owner` has started. */
export function joinApp(
  { task: caller, world: { kernel, words } }: Hand,
  { task = caller, app = task.pid, owner = 0 }: { task?: Task; app?: number; owner?: number } = {},
): void {
  words[APP_BASE + App.First] = app
  words[APP_BASE + App.Owner] = owner
  words[APP_BASE + App.Left] = 1
  setProcessWord(kernel, task.slot, P.App, 1)
}

/** What happens where a program would sleep. Its call goes on afterwards. Without it, the call is over for the test. */
export const parking: { park?: (() => void) | undefined } = {}

const placementOf = ({ calls }: World, seat: () => Seat<Task>): Placement<Task> =>
  parkPlacement(calls, () => {
    if (!parking.park) throw new StillWaits(seat())
    parking.park()
  })
const places = new WeakMap<World, Place>()
/** For the programs of Workers that make one call. They run one after the other. */
let forOneCall: WebAssembly.Memory | undefined
function memoryFor({ isForOneCall }: World): WebAssembly.Memory {
  if (!isForOneCall) return new WebAssembly.Memory(MEMORY)
  forOneCall ??= new WebAssembly.Memory(MEMORY)
  new Uint8Array(forOneCall.buffer).fill(0)
  return forOneCall
}
export function placeOf(world: World): Place {
  const known = places.get(world)
  if (known) return known
  const memory = memoryFor(world)
  const place: Place = makePlace(
    { wanted: WANTED.map(([module, name]) => ({ module, name })) },
    world.calls,
    placementOf(world, () => place.seat),
    world.kernel.core as RustCore | undefined,
    memory,
  )
  place.guest.bind(memory)
  places.set(world, place)
  return place
}
/** The memory of a program with threads is of another kind. All words of this one stay 0. */
const threadsMemory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true })
const threadsPlaces = new WeakMap<World, Place>()
function threadsPlaceOf(world: World): Place {
  const known = threadsPlaces.get(world)
  if (known) return known
  const place: Place = makePlace(
    { wanted: [{ module: PROC, name: WAIT }] },
    world.calls,
    placementOf(world, () => place.seat),
    world.kernel.core as RustCore | undefined,
    threadsMemory,
  )
  place.guest.bind(threadsMemory)
  threadsPlaces.set(world, place)
  return place
}
type Arg = number | bigint
export const made = (h: Hand, module: string, name: string, ...args: readonly Arg[]): number =>
  madeIn(placeOf(h.world), h, module, name, ...args)
function madeIn(
  place: Place,
  h: Hand,
  module: string,
  name: string,
  ...args: readonly Arg[]
): number {
  place.seat.proc = h.task
  place.beside?.enter(h.task.slot)
  const call = place.imports[module]![name] as unknown as (...args: readonly Arg[]) => number
  return withCause(place, () => call(...args))
}
/** What breaks off a call in Rust reaches its caller as a trap. */
function withCause(place: Place, call: () => number): number {
  try {
    return call()
  } catch (error) {
    throw causeOf(place.seat, error)
  }
}
/** Waits while the word at `address` is 0, for so many nanoseconds or for ever. */
export const waitAt = (h: Hand, address: number, timeout = FOR_EVER): number =>
  madeIn(threadsPlaceOf(h.world), h, PROC, WAIT, address, 0, timeout, 0)
export function wakeAt(h: Hand, address: number, count: number): number {
  const place = threadsPlaceOf(h.world)
  const { seat, beside, wake } = place
  seat.proc = h.task
  beside?.enter(h.task.slot)
  return withCause(place, () => (beside?.wake ?? wake)(address, count, 0))
}
function put(h: Hand, lengths: readonly number[]): void {
  const {
    guest: { view },
  } = placeOf(h.world)
  lengths.forEach((length, i) => {
    view.setUint32(IOVS + i * 8, BUFFER, true)
    view.setUint32(IOVS + i * 8 + 4, length, true)
  })
}
function moves(h: Hand, name: "fd_read" | "fd_write", fd: number, ...lengths: number[]): number {
  put(h, lengths)
  return made(h, WASI, name, fd, IOVS, lengths.length, OUT)
}
/** The word at an address of the program. With `value` it becomes that first. */
export function wordAt(h: Hand, address: number, value?: number): number {
  const { view } = placeOf(h.world).guest
  if (value !== undefined) view.setInt32(address, value, true)
  return view.getInt32(address, true)
}
/** Where the next `write` takes its first piece from. Answers its length. */
export function fillText(h: Hand, text: string): number {
  const { bytes } = placeOf(h.world).guest
  return new TextEncoder().encodeInto(text, bytes.subarray(BUFFER)).written
}
function movesAt(
  h: Hand,
  name: "fd_pread" | "fd_pwrite",
  fd: number,
  position: number,
  ...lengths: number[]
): number {
  put(h, lengths)
  return made(h, WASI, name, fd, IOVS, lengths.length, BigInt(position), OUT)
}
/** A read of two steps, where the bytes of the first go over the list. So the second finds no place for its own. */
export function readOverList(h: Hand, fd: number, step: number): number {
  put(h, [step, step])
  placeOf(h.world).guest.view.setUint32(IOVS, IOVS, true)
  return made(h, WASI, "fd_read", fd, IOVS, 2, OUT)
}
/** Bytes that are not zero. */
function someBytes(h: Hand, length: number): void {
  const {
    guest: { bytes },
  } = placeOf(h.world)
  for (let i = 0; i < length; i++) bytes[BUFFER + i] = 1 + (i % 251)
}
/** Writes `length` bytes that are not zero. */
export function fill(h: Hand, fd: number, length: number): number {
  someBytes(h, length)
  return write(h, fd, length)
}
/** So many pages of a file have their places in one page of its map, and the first of these pages is behind so many others. */
const [PAGE_BYTES, PAGE_WORDS, FIRST_MAPPED] = [4096, 1024, 7 + 1024]
/** Makes a file that takes several steps to empty. Nearly all of it is holes. */
export function makeFarApart(h: Hand, path: string): void {
  const { by, five } = h.world
  for (let i = 0; i <= STEP_LOOKS / PAGE_WORDS; i++) {
    const fd = h.open(path, { flags: Open.CREAT, write: true })
    by.seek(h.task, fd, (FIRST_MAPPED + i * PAGE_WORDS) * PAGE_BYTES, Whence.SET)
    fill(h, fd, 1)
    five.close(fd)
  }
}
export function fillAt(h: Hand, fd: number, position: number, length: number): number {
  someBytes(h, length)
  return movesAt(h, "fd_pwrite", fd, position, length)
}
export const readAt = (h: Hand, fd: number, position: number, ...lengths: number[]): number =>
  movesAt(h, "fd_pread", fd, position, ...lengths)
export const writeAt = (h: Hand, fd: number, position: number, ...lengths: number[]): number =>
  movesAt(h, "fd_pwrite", fd, position, ...lengths)
/** What the last read brought, of one piece. */
export function bytesOf(h: Hand): Uint8Array {
  const {
    guest: { view },
  } = placeOf(h.world)
  return new Uint8Array(view.buffer, BUFFER, view.getUint32(OUT, true)).slice()
}
/** The number that `fstat` has told, of the file and of the file system. */
export function identityOf(h: Hand): string {
  const {
    guest: { view },
  } = placeOf(h.world)
  return [OUT, OUT + 8].map((at) => view.getBigUint64(at, true)).join()
}
/** The mode of a file, as `stat` or `fstat` has told it. */
export const modeOf = (h: Hand): number => placeOf(h.world).guest.view.getUint32(OUT + 68, true)
/** Its user and group. */
export const ownerOf = (h: Hand): string => {
  const {
    guest: { view },
  } = placeOf(h.world)
  return [OUT + 72, OUT + 76].map((at) => view.getUint32(at, true)).join()
}
/** Where `stat` tells how much room a file takes, in units of 512 bytes. */
const BLOCKS = 80
export const blocksOf = (h: Hand): number =>
  Number(placeOf(h.world).guest.view.getBigUint64(OUT + BLOCKS, true))
/** Everything that they have told. */
export const toldOf = (h: Hand): string =>
  placeOf(h.world)
    .guest.bytes.subarray(OUT, OUT + STAT_BYTES)
    .join()
/** All of that but for its blocks. */
export const besideBlocks = (h: Hand): string => {
  const { bytes } = placeOf(h.world).guest
  return [
    bytes.subarray(OUT, OUT + BLOCKS),
    bytes.subarray(OUT + BLOCKS + 8, OUT + STAT_BYTES),
  ].join()
}
/** How many bytes the last call has moved. */
export const moved = (h: Hand): number => placeOf(h.world).guest.view.getUint32(OUT, true)
/** From now on `moved` doesn't tell of the call before any more. */
export const forgetMoved = (h: Hand): void => void wordAt(h, OUT, 0)
/** What a program wants to do with a file, as `open` gets it. */
export enum Rights {
  NONE = 0,
  READ = RIGHT_READ,
  /** All that Go and Zig ask for when they list a directory. */
  LIST = RIGHT_READDIR,
  WRITE = RIGHT_WRITE,
  BOTH = RIGHT_READ | RIGHT_WRITE,
}
/** Opens a file that is there. The descriptor, or minus an errno. */
export function openAs(h: Hand, path: string, rights: Rights, fdFlags = 0): number {
  const {
    guest: { view, bytes },
  } = placeOf(h.world)
  const length = putText(bytes, PATH, path)
  const how = [0, BigInt(rights), 0n, fdFlags, 0o666] as const
  const errno = made(h, FS, "path_open_mode", AT_CWD, FOLLOW, PATH, length, ...how, OUT)
  return errno === 0 ? view.getInt32(OUT, true) : -errno
}
export function newMemfd(h: Hand): number {
  const size = fillText(h, "waiting for a row")
  wordAt(h, OUT, -1)
  const errno = made(h, FS, "memfd_create", BUFFER, size, 0, OUT)
  return errno === 0 ? wordAt(h, OUT) : -errno
}
export const flock = (h: Hand, fd: number, operation: number): number =>
  made(h, FS, "fd_flock", fd, operation)
/** A lock on the bytes from `start` on. With the length 0 it has no end. */
export function lock(
  h: Hand,
  fd: number,
  command: Command,
  mode: LockMode,
  [start, length]: readonly [start: number, length: number],
): number {
  const range = [BigInt(start), BigInt(length)] as const
  return made(h, FS, "fd_lock", fd, command, mode, Whence.SET, ...range, OUT)
}
/** From now on a handler of the program takes the signal, and the call that it runs in ends with that. */
export function handles(h: Hand, signal: Signal): void {
  placeOf(h.world).seat.dispatch = () =>
    h.world.signals.claimSignal(h.task.slot) === signal ? 1 : 0
}
export const pipe = (h: Hand, flags = 0): number => made(h, PROC, "pipe2", OUT, flags)
export const read = (h: Hand, fd: number, ...lengths: number[]): number =>
  moves(h, "fd_read", fd, ...lengths)
export const write = (h: Hand, fd: number, ...lengths: number[]): number =>
  moves(h, "fd_write", fd, ...lengths)
export const wait = (h: Hand, events: number = WaitOption.EXITED, options = 0): number =>
  made(h, PROC, "waitid", WaitId.ALL, 0, events | options | WaitOption.NOHANG, OUT)
export function poll(h: Hand, ...asked: readonly Asked[]): number {
  putQuestions(placeOf(h.world).guest.view, QUESTIONS, asked)
  return made(h, WASI, "poll_oneoff", QUESTIONS, ANSWERS, asked.length, OUT)
}
export const close = (h: Hand, fd: number): number => made(h, WASI, "fd_close", fd)
/** The two descriptors are the first that are free. With `quick` they close with `exec`, and no call waits for them. */
export function socketPair(h: Hand, quick = false): number {
  const ways = quick ? TypeFlag.CLOEXEC | TypeFlag.NONBLOCK : 0
  return net(h, "socketpair", Domain.UNIX, SocketType.STREAM | ways, 0, OUT)
}
/** A call of `runtime_net`, with `address` where `socket-steps.ts` puts one. */
export function net(h: Hand, name: SocketName, ...args: number[]): number {
  return made(h, SOCKET_IMPORTS[name][0], name, ...args)
}
export function netWith(
  h: Hand,
  name: SocketName,
  fd: number,
  address: Uint8Array,
  ...before: number[]
): number {
  const there = putAddress(placeOf(h.world).memory!, address)
  return net(h, name, fd, ...before, ...there, ...(before.length > 0 ? [OUT] : []))
}
/** Locks all of an open file, for the process or for whoever has that file. */
export function lockAll({ by }: World, owner: Task, fd: number, kind: LockKind): void {
  const errno =
    kind === LockKind.FLOCK
      ? by.call(owner, "fd_flock", fd, Flock.EXCLUSIVE)
      : by.call(owner, "fd_lock", fd, Command.SET, LockMode.WRITE, Whence.SET, 0n, 0n, null)
  if (errno !== 0) throw new Error(`no lock: ${errno}`)
}
/** The caller locks all of a file, with a lock of its process and with one of the open file. */
export function locksAll(h: Hand, fd: number): void {
  for (const kind of [LockKind.FLOCK, LockKind.PROCESS])
    lockAll(h.world, h.world.seat.proc, fd, kind)
}
export const kill = (h: Hand, pid: number, signal: number): number =>
  made(h, PROC, "kill", pid, signal)
export const killGroup = (h: Hand, group: number, signal: number): number =>
  made(h, PROC, "kill_group", group, signal)
export const setpgid = (h: Hand, pid: number, group: number): number =>
  made(h, PROC, "setpgid", pid, group)
export const setsid = (h: Hand): number => made(h, PROC, "setsid")
export const signal = (h: Hand, number: number, mode: SignalMode): number =>
  made(h, PROC, "signal", number, mode)
/** Takes one of these signals if it waits already. */
export function takeSignal(h: Hand, ...signals: readonly number[]): number {
  const { view } = placeOf(h.world).guest
  const set = signals.reduce((bits, one) => bits | (1n << BigInt(one - 1)), 0n)
  view.setBigUint64(SIGNALS, set, true)
  view.setBigInt64(NO_TIME, 0n, true)
  view.setBigInt64(NO_TIME + 8, 0n, true)
  return made(h, PROC, "sigtimedwait", SIGNALS, OUT, 0, NO_TIME)
}
/** The soft limit and the hard one of a process, or a negative errno. 0 stands for the caller. */
export function limitsOf(h: Hand, resource: number, pid = 0): readonly bigint[] | number {
  const { view } = placeOf(h.world).guest
  const result = made(h, PROC, "prlimit", pid, resource, 0, LIMIT_BEFORE)
  if (result < 0) return result
  return [LIMIT_BEFORE, LIMIT_BEFORE + 8].map((at) => view.getBigUint64(at, true))
}
export function setLimits(
  h: Hand,
  resource: number,
  [soft, hard]: readonly [bigint, bigint],
  pid = 0,
): number {
  const { view } = placeOf(h.world).guest
  view.setBigUint64(LIMIT, soft, true)
  view.setBigUint64(LIMIT + 8, hard, true)
  return made(h, PROC, "prlimit", pid, resource, LIMIT, 0)
}
export const threadKill = (h: Hand, thread: number, number: number): number =>
  made(h, PROC, "thread_kill", thread, number)
export const closeAtExec = (h: Hand, fd: number, mode = 1): number =>
  made(h, PROC, "fd_cloexec", fd, mode)
/** The new descriptor, or an errno below 0. */
export const dupTo = (h: Hand, fd: number, target: number, flags: number): number =>
  made(h, PROC, "fd_dup", fd, target, flags)
export const closesAtExec = (h: Hand, fd: number): number => made(h, PROC, "fd_cloexec", fd, 2)
export const setFlags = (h: Hand, fd: number, flags: number): number =>
  made(h, WASI, "fd_fdstat_set_flags", fd, flags)
export const renumber = (h: Hand, from: number, to: number): number =>
  made(h, WASI, "fd_renumber", from, to)
export const umask = (h: Hand, mask: number): number => made(h, "runtime_fs", "umask", mask, OUT)
export const threadExit = (h: Hand): number => made(h, PROC, "thread_exit")
// ---- Names ----

/** Where the paths of a call start: with descriptors, as those of `openat` and `renameat`. */
export const startsAt = { from: AT_CWD, to: AT_CWD }
/** Which text of a call ends where the memory of the program ends, as long as it says one. */
export const atTheEnd: { text?: 0 | 1 | undefined } = {}
/** Puts a text into the memory of the program, and answers what a call says of it. */
function text(h: Hand, place: 0 | 1, value: string): [at: number, bytes: number] {
  const bytes = new TextEncoder().encode(value)
  const at = place === atTheEnd.text ? GUEST_PAGES * 65536 - bytes.length : TEXTS[place]
  placeOf(h.world).guest.bytes.set(bytes, at)
  return [at, bytes.length]
}
const withPath =
  (name: "path_create_directory" | "path_remove_directory" | "path_unlink_file") =>
  (h: Hand, path: string): number =>
    made(h, WASI, name, startsAt.from, ...text(h, 0, path))
export const mkdir = withPath("path_create_directory")
export const rmdir = withPath("path_remove_directory")
/** The mode has more bits than a FIFO keeps. */
export const mkfifo = (h: Hand, path: string): number =>
  made(h, FS, "path_mkfifo", startsAt.from, ...text(h, 0, path), 0o7666)
export const unlink = withPath("path_unlink_file")
export const symlink = (h: Hand, target: string, path: string): number =>
  made(h, WASI, "path_symlink", ...text(h, 1, target), startsAt.from, ...text(h, 0, path))
export const link = (h: Hand, from: string, to: string, flags = 0): number =>
  made(
    h,
    WASI,
    "path_link",
    startsAt.from,
    flags,
    ...text(h, 0, from),
    startsAt.to,
    ...text(h, 1, to),
  )
export const rename = (h: Hand, from: string, to: string): number =>
  made(h, WASI, "path_rename", startsAt.from, ...text(h, 0, from), startsAt.to, ...text(h, 1, to))

// ---- With places that are not in the memory ----

const OUTSIDE = 0xffff_fff0
/** Behind the last byte. */
const TOO_LATE = GUEST_PAGES * 65536 - 2
export const placeless: Readonly<Record<string, (h: Hand, fd: number) => number>> = {
  "a read without a place for its count": (h, fd) =>
    made(h, WASI, "fd_read", fd, IOVS, 1, TOO_LATE),
  "a read at a place without one": (h, fd) => made(h, WASI, "fd_pread", fd, IOVS, 1, 0n, TOO_LATE),
  "a write without one": (h, fd) => made(h, WASI, "fd_write", fd, IOVS, 1, OUTSIDE),
  "a write at a place without one": (h, fd) =>
    made(h, WASI, "fd_pwrite", fd, IOVS, 1, 0n, TOO_LATE),
  "readlink without one": (h) =>
    made(h, WASI, "path_readlink", AT_CWD, ...text(h, 0, "/l1"), BUFFER, 100, TOO_LATE),
  "readlink without a place for the text": (h) =>
    made(h, WASI, "path_readlink", AT_CWD, ...text(h, 0, "/l1"), OUTSIDE, 100, OUT),
  "a link to a text that ends too late": (h) =>
    made(h, WASI, "path_symlink", TOO_LATE, 3, AT_CWD, ...text(h, 0, "/open/c")),
  "a link to a text outside": (h) =>
    made(h, WASI, "path_symlink", OUTSIDE, 5, AT_CWD, ...text(h, 0, "/open/c")),
}

// ---- What a file is ----

export const stat = (h: Hand, path: string, lookup: number = FOLLOW): number =>
  made(h, FS, "path_filestat_ext", startsAt.from, lookup, ...text(h, 0, path), OUT, STAT_BYTES)
export const fstat = (h: Hand, fd: number): number =>
  made(h, FS, "fd_filestat_ext", fd, OUT, STAT_BYTES)
/** What a program may do with a file that it opens to read, or for both. */
const [READS, READS_AND_WRITES] = [0x2n, 0x42n] as const
/** The same with the flags of `open`, and the rights that go with them. */
export function open(h: Hand, path: string, flags = 0): number {
  const rights = flags === 0 ? READS : READS_AND_WRITES
  const how = [...text(h, 0, path), flags, rights, 0n, 0, 0o666, OUT] as const
  const errno = made(h, FS, "path_open_mode", startsAt.from, FOLLOW, ...how)
  return errno === 0 ? placeOf(h.world).guest.view.getUint32(OUT, true) : -errno
}
export const chdir = (h: Hand, path: string): number => made(h, FS, "chdir", ...text(h, 0, path))
export const fchdir = (h: Hand, fd: number): number => made(h, FS, "fchdir", fd)
export const chmod = (h: Hand, path: string, mode: number, flags: number = FOLLOW): number =>
  made(h, FS, "path_filestat_set_mode", startsAt.from, ...text(h, 0, path), flags, mode)
export const fchmod = (h: Hand, fd: number, mode: number): number =>
  made(h, FS, "fd_filestat_set_mode", fd, mode)
export const access = (h: Hand, path: string, mode: number, flags: number = FOLLOW): number =>
  made(h, FS, "path_access", startsAt.from, ...text(h, 0, path), mode, flags)
const TIMES = [1_234_567_890_123n, 9_876_543_210_987n] as const
const BOTH_TIMES: number = SetTime.ATIME | SetTime.MTIME
/** `which` has the bits of `SetTime`. */
export const setTimes = (h: Hand, path: string, which = BOTH_TIMES, lookup = FOLLOW): number =>
  made(
    h,
    WASI,
    "path_filestat_set_times",
    startsAt.from,
    lookup,
    ...text(h, 0, path),
    ...TIMES,
    which,
  )
export const setTimesOpen = (h: Hand, fd: number, which: number = BOTH_TIMES): number =>
  made(h, WASI, "fd_filestat_set_times", fd, ...TIMES, which)
export const seek = (h: Hand, fd: number, offset: number, whence: number = Whence.SET): number =>
  made(h, WASI, "fd_seek", fd, BigInt(offset), whence, OUT)
export const allocate = (h: Hand, fd: number, offset: number, length: number): number =>
  made(h, WASI, "fd_allocate", fd, BigInt(offset), BigInt(length))
export const resize = (h: Hand, fd: number, size: number): number =>
  made(h, WASI, "fd_filestat_set_size", fd, BigInt(size))
export const truncate = (h: Hand, path: string, size: number): number =>
  made(h, FS, "path_truncate", startsAt.from, ...text(h, 0, path), BigInt(size))
export const readlink = (h: Hand, path: string, from: number = startsAt.from): number =>
  made(h, WASI, "path_readlink", from, ...text(h, 0, path), BUFFER, BUFFER_BYTES, OUT)
export const save = (h: Hand, fd: number): number => made(h, WASI, "fd_sync", fd)
export const saveAll = (h: Hand): number => made(h, FS, "sync")
/** Lists what is behind `cookie`. */
export const list = (h: Hand, fd: number, cookie = 0): number =>
  made(h, WASI, "fd_readdir", fd, BUFFER, BUFFER_BYTES, BigInt(cookie), OUT)

/** Makes a call that ends the program. */
export function leaves(call: () => number): void {
  try {
    call()
  } catch (error) {
    if (error === LEAVE) return
    throw error
  }
  throw new Error("the program goes on")
}
/** Makes a call that has to wait, and leaves it there. */
export function waits(call: () => number): void {
  try {
    call()
  } catch (error) {
    if (!(error instanceof StillWaits)) throw error
    error.over()
    return
  }
  throw new Error("it didn't have to wait")
}
