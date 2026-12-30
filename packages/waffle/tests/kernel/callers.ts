/**
 * What a test makes happen in a system beside the call that it tries. Each of these is a call of a program, by the name of its
 * import, so they do the same whichever core answers. They answer 0 or a number that was asked for, and a negative errno.
 */
import { GONE } from "../../kernel/abi/calls.ts"
import { SPACE_CHILD_STOP, SPACE_CHILD_WAIT } from "../../kernel/abi/process.ts"
import {
  type FdFlag,
  FT_DIR,
  RIGHT_READ,
  RIGHT_WRITE,
  SetTime,
  type Whence,
  SignalMode,
} from "../../kernel/abi/wire.ts"
import { Making, type Order, type Owner } from "../../kernel/core/making.ts"
import { failureOf } from "../../kernel/lane/shapes.ts"
import {
  type Answer,
  Ended,
  type Given,
  importOf,
  type InWorld,
  Program,
} from "./compare/program.ts"
import { Access, Errno, P } from "../../kernel/tables/layout.ts"
import { DupFlag, FOLLOW, STAT_BYTES } from "../../kernel/abi/file-calls.ts"
import type { Task } from "../../kernel/worker/task/task.ts"
import type { World } from "./world.ts"

/** A SIGCHLD handler that needs no wait and no news of stops. */
export const SILENT_CHILD = SignalMode.HANDLE | SPACE_CHILD_WAIT | SPACE_CHILD_STOP

/** From the working directory, or from everything's root when a path begins with a slash. */
export const AT_CWD = -2
/** So many bytes find room in one order beside any path. A program writes more than that. */
const SHORT_BYTES = 2048
/** So much of a file goes in one call. */
const PIECE_BYTES = 65536
/** An entry of a directory has the number of the file and the length of the name in front of that. */
const ENTRY = { INO: 8, NAME_BYTES: 16, TYPE: 20, BYTES: 24 } as const
const LIST_BYTES = 16384
const PATH_BYTES = 4096
const FILE_MODE = 0o644
const DIRECTORY_MODE = 0o755
const DEVICE_MODE = 0o666

/** What `stat` says about a file. Its row in the store has another number, see `World.rowOf`. */
export interface Seen {
  readonly dev: number
  readonly ino: number
  readonly type: number
  readonly nlink: number
  readonly size: number
  readonly mode: number
  readonly uid: number
  readonly gid: number
  readonly rdev: number
  /** When it was read, when its contents changed, and when anything did, in nanoseconds since 1970. */
  readonly times: readonly bigint[]
}
function seenIn(view: DataView): Seen {
  const long = (at: number): number => Number(view.getBigUint64(at, true))
  const word = (at: number): number => view.getUint32(at, true)
  return {
    dev: long(0),
    ino: long(8),
    type: long(16),
    nlink: long(24),
    size: long(32),
    mode: word(68),
    uid: word(72),
    gid: word(76),
    rdev: long(88),
    times: [40, 48, 56].map((at) => view.getBigInt64(at, true)),
  }
}
export interface Named {
  readonly name: string
  readonly ino: number
  readonly type: number
  /** Where a listing goes on behind it. */
  readonly cookie: number
}
const textOf = (bytes: Uint8Array): string => String.fromCharCode(...bytes)
/** A call is over before the next one begins, so all of them can have the same memory. */
let shared: WebAssembly.Memory | undefined

/** The calls of any process. Each gets who makes it, and else what the libc call of that name gets. */
export class Callers {
  constructor(
    private readonly world: InWorld,
    /** Without one it is made for the first call. */
    private made?: Program<InWorld>,
  ) {}

  private get program(): Program<InWorld> {
    if (this.made) return this.made
    this.made = new Program(this.world, false, shared)
    shared = this.made.memory
    return this.made
  }
  /** The next call is that of a new program, which gets all that its Worker has by now. */
  beginAnew(): void {
    this.made = undefined
  }
  private invoke(by: Task, name: string, given: readonly Given[]): Answer {
    const { program } = this
    const { seat } = this.world
    const { proc } = seat
    try {
      const answer = program.as(by).call(name, ...given)
      if (typeof answer !== "number") return answer
      return failureOf(importOf(name).full, 1) < 0 ? answer : 0 - answer
    } finally {
      seat.proc = proc
    }
  }
  /** What the import with this name answers, with a mistake below 0. */
  call(by: Task, name: string, ...given: readonly Given[]): number {
    const answer = this.invoke(by, name, given)
    if (typeof answer !== "number") throw new Error(`${name} doesn't return: it ${answer}`)
    return answer
  }
  /** Restoring the default action can end the caller with a pending fatal signal. */
  changeSignal(by: Task, signal: number, mode: SignalMode): number {
    const answer = this.invoke(by, "signal", [signal, mode])
    if (answer === Ended.LEFT) return GONE
    if (answer === GONE || typeof answer !== "number") throw new Error(`no signal reply: ${answer}`)
    return answer
  }
  /** Set up an idle program before sending a signal or giving it a terminal. */
  setSignal(by: Task, signal: number, mode: SignalMode): void {
    const answer = this.call(by, "signal", signal, mode)
    if (answer !== 0) throw new Error(`signal ${signal}: ${answer}`)
  }
  /** A host process starts as the leader of its own session and process group. */
  expectSessionLeader({ slot, pid }: Task): void {
    const { kernel } = this.world
    if (kernel.proc(slot, P.Session) !== pid || kernel.proc(slot, P.Group) !== pid)
      throw new Error(`process ${pid} does not lead its session and group`)
  }
  beginSession(by: Task): void {
    const session = this.call(by, "setsid")
    if (session !== by.pid) throw new Error(`setsid for ${by.pid}: ${session}`)
    this.expectSessionLeader(by)
  }
  setGroup(by: Task, pid: number, group: number): void {
    const answer = this.call(by, "setpgid", pid, group)
    if (answer !== 0) throw new Error(`setpgid for ${pid}: ${answer}`)
  }
  /** The first number that a call has written, when it has gone well. */
  private told(errno: number): number {
    return errno < 0 ? errno : this.program.word()
  }

  open(
    by: Task,
    from: number,
    path: string,
    follow: boolean,
    how: number,
    access: number,
    flags: number,
    mode: number,
  ): number {
    const rights =
      ((access & Access.Read) !== 0 ? RIGHT_READ : 0) |
      ((access & Access.Write) !== 0 ? RIGHT_WRITE : 0)
    const given = [from, follow ? FOLLOW : 0, path, how, rights, 0, flags, mode] as const
    return this.told(this.call(by, "path_open_mode", ...given))
  }
  close(by: Task, fd: number): number {
    return this.call(by, "fd_close", fd)
  }
  dup(by: Task, fd: number, target: number, exact: boolean, cloexec: boolean): number {
    const how = (exact ? DupFlag.EXACT : 0) | (cloexec ? DupFlag.CLOEXEC : 0)
    return this.call(by, "fd_dup", fd, target, how)
  }
  /** The end to read from and the one to write to. */
  pipe(by: Task, flags = 0): readonly [number, number] {
    const errno = this.call(by, "pipe2", undefined, flags)
    if (errno < 0) throw new Error(`no pipe: ${errno}`)
    return [this.program.word(0), this.program.word(1)]
  }
  /** All of the bytes, or as many as went in before something was in the way. */
  write(by: Task, fd: number, bytes: Uint8Array): number {
    for (let done = 0; ;) {
      const piece = bytes.subarray(done, done + PIECE_BYTES)
      const errno = this.call(by, "fd_write", fd, this.program.pieceOf(piece))
      if (errno < 0) return done || errno
      const count = this.program.word()
      if (count < 0 || count > piece.length)
        throw new Error(`invalid write count ${count} for ${piece.length} bytes`)
      done += count
      if (done === bytes.length || count < piece.length) return done
    }
  }
  read(by: Task, fd: number, into: Uint8Array): number {
    const room = Math.min(into.length, PIECE_BYTES)
    const errno = this.call(by, "fd_read", fd, this.program.pieceOf(new Uint8Array(room)))
    if (errno < 0) return errno
    into.set(this.program.moved())
    return this.program.word()
  }
  /** Where the next byte is after it. */
  seek(by: Task, fd: number, offset: number, whence: Whence): number {
    return this.told(this.call(by, "fd_seek", fd, offset, whence))
  }
  setFlags(by: Task, fd: number, flags: FdFlag | 0): number {
    return this.call(by, "fd_fdstat_set_flags", fd, flags)
  }
  truncate(by: Task, fd: number, size: number): number {
    return this.call(by, "fd_filestat_set_size", fd, size)
  }
  /** When the file was last read, in nanoseconds since 1970. */
  setReadTime(by: Task, fd: number, time: bigint): number {
    return this.call(by, "fd_filestat_set_times", fd, time, 0n, SetTime.ATIME)
  }
  stat(by: Task, from: number, path: string, follow: boolean): Seen | number {
    const flags = follow ? FOLLOW : 0
    return this.seen(this.call(by, "path_filestat_ext", from, flags, path, STAT_BYTES))
  }
  fstat(by: Task, fd: number): Seen | number {
    return this.seen(this.call(by, "fd_filestat_ext", fd, STAT_BYTES))
  }
  private seen(errno: number): Seen | number {
    if (errno < 0) return errno
    const { memory, out } = this.program
    return seenIn(new DataView(memory.buffer, out, STAT_BYTES))
  }
  mkdir(by: Task, from: number, path: string, mode: number): number {
    return this.call(by, "path_create_directory_mode", from, path, mode)
  }
  mkfifo(by: Task, from: number, path: string, mode: number): number {
    return this.call(by, "path_mkfifo", from, path, mode)
  }
  rmdir(by: Task, from: number, path: string): number {
    return this.call(by, "path_remove_directory", from, path)
  }
  unlink(by: Task, from: number, path: string): number {
    return this.call(by, "path_unlink_file", from, path)
  }
  rename(by: Task, from: number, path: string, to: number, name: string): number {
    return this.call(by, "path_rename", from, path, to, name)
  }
  link(by: Task, from: number, path: string, follow: boolean, to: number, name: string): number {
    return this.call(by, "path_link", from, follow ? FOLLOW : 0, path, to, name)
  }
  symlink(by: Task, target: string, from: number, path: string): number {
    return this.call(by, "path_symlink", target, from, path)
  }
  readlink(by: Task, from: number, path: string): string | number {
    const errno = this.call(by, "path_readlink", from, path, PATH_BYTES)
    return errno < 0 ? errno : textOf(this.results())
  }
  chmod(by: Task, from: number, path: string, mode: number): number {
    return this.call(by, "path_filestat_set_mode", from, path, FOLLOW, mode)
  }
  chdir(by: Task, path: string): number {
    return this.call(by, "chdir", path)
  }
  /** The mask that it had. */
  umask(by: Task, mask: number): number {
    return this.told(this.call(by, "umask", mask))
  }
  /** All that is in an open directory from `cookie` on, which moves its position. */
  list(by: Task, fd: number, cookie = 0): readonly Named[] | number {
    const found: Named[] = []
    for (;;) {
      const errno = this.call(by, "fd_readdir", fd, LIST_BYTES, cookie)
      if (errno < 0) return errno
      const bytes = this.results()
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
      let at = 0
      while (at + ENTRY.BYTES <= bytes.length) {
        const name = at + ENTRY.BYTES
        const end = name + view.getUint32(at + ENTRY.NAME_BYTES, true)
        if (end > bytes.length) break
        cookie = Number(view.getBigUint64(at, true))
        found.push({
          name: textOf(bytes.subarray(name, end)),
          ino: Number(view.getBigUint64(at + ENTRY.INO, true)),
          type: view.getUint8(at + ENTRY.TYPE),
          cookie,
        })
        at = end
      }
      if (bytes.length < LIST_BYTES) return found
      if (at === 0) throw new Error("a name is longer than the room for all")
    }
  }
  /** The bytes of the last call, whose last result says how many they are. */
  private results(): Uint8Array {
    const { bytes, outs } = this.program
    const [from, length] = [outs[0]!, outs.at(-1)!]
    const count = new DataView(this.program.memory.buffer).getUint32(length, true)
    return bytes.slice(from, from + count)
  }
}

/** The same for root, with paths from everything's root on. What it makes has the mode that is said, whatever its mask is. */
export class Root {
  constructor(private readonly world: World) {}

  private get by(): Callers {
    return this.world.by
  }
  private get me(): Task {
    const [root] = this.world.tasks
    if (!root) throw new Error("this system has no process yet")
    return root
  }
  /** What the page makes when a system begins, see `kernel/core/making.ts`. Each has to work. */
  make(...orders: readonly Order[]): void {
    this.world.make(orders)
  }
  /** All that is missing on the way too. One that is there keeps its mode, unless one is said. */
  mkdir(path: string, mode?: number, owner?: Owner): void {
    this.make({
      kind: Making.DIRECTORY,
      path,
      ...(mode !== undefined && { mode }),
      ...(owner && { owner }),
    })
  }
  /** A file with these bytes. One that is there gets them, and keeps its mode. */
  put(path: string, bytes: Uint8Array, mode = FILE_MODE): void {
    const isShort = bytes.length <= SHORT_BYTES
    const first = isShort ? bytes : bytes.subarray(0, 0)
    this.make({ kind: Making.TEXT, path, mode, bytes: first, replaces: true })
    if (isShort) return
    const fd = this.opened(path, Access.Write)
    if (this.by.write(this.me, fd, bytes) !== bytes.length) throw new Error(`no room for ${path}`)
    this.by.close(this.me, fd)
  }
  give(path: string, owner: Owner): void {
    this.make({ kind: Making.ATTRIBUTES, path, owner })
  }
  /** A volume of its own in memory, whose files may fill so many pages. */
  mount(path: string, pages = this.world.at.pages / 4, mode = DIRECTORY_MODE): void {
    this.make({ kind: Making.MOUNT, path, mode, pages })
  }
  device(path: string, device: number, mode = DEVICE_MODE): void {
    this.make({ kind: Making.DEVICE, path, device, mode })
  }
  /** Whoever looks for a name that is missing in this directory has to wait, because the page can still bring it. */
  awaitNames(path: string): void {
    this.make({ kind: Making.DIRECTORY, path, namesCome: true })
  }
  symlink(target: string, path: string): void {
    this.make({ kind: Making.LINK, path, target })
  }
  mkfifo(path: string, mode: number): number {
    const mask = this.by.umask(this.me, 0)
    const made = this.by.mkfifo(this.me, AT_CWD, path, mode)
    this.by.umask(this.me, mask)
    return made
  }
  /** When it was last read and written, in nanoseconds since 1970. */
  setTimes(path: string, time: bigint): void {
    const given = [AT_CWD, FOLLOW, path, time, time, SetTime.ATIME | SetTime.MTIME] as const
    const errno = this.by.call(this.me, "path_filestat_set_times", ...given)
    if (errno !== 0) throw new Error(`${path} gets no times: ${errno}`)
  }
  chmod(path: string, mode: number): number {
    return this.by.chmod(this.me, AT_CWD, path, mode)
  }
  link(path: string, name: string): number {
    return this.by.link(this.me, AT_CWD, path, false, AT_CWD, name)
  }
  rename(path: string, name: string): number {
    return this.by.rename(this.me, AT_CWD, path, AT_CWD, name)
  }
  unlink(path: string): number {
    return this.by.unlink(this.me, AT_CWD, path)
  }
  rmdir(path: string): number {
    return this.by.rmdir(this.me, AT_CWD, path)
  }
  readlink(path: string): string | number {
    return this.by.readlink(this.me, AT_CWD, path)
  }
  stat(path: string, follow = true): Seen | number {
    return this.by.stat(this.me, AT_CWD, path, follow)
  }
  /** The file at this path, which has to be there. */
  look(path: string, follow = true): Seen {
    const seen = this.stat(path, follow)
    if (typeof seen === "number") throw new Error(`${path} isn't there: ${seen}`)
    return seen
  }
  isThere(path: string): boolean {
    const seen = this.stat(path, false)
    if (typeof seen === "number" && seen !== -Errno.NOENT) throw new Error(`${path}: ${seen}`)
    return typeof seen !== "number"
  }
  private opened(path: string, access: number, flags: FdFlag | 0 = 0): number {
    const fd = this.by.open(this.me, AT_CWD, path, true, 0, access, flags, 0)
    if (fd < 0) throw new Error(`${path} can't be opened: ${fd}`)
    return fd
  }
  /** All bytes of a file. */
  read(path: string): Uint8Array {
    const fd = this.opened(path, Access.Read)
    const bytes = new Uint8Array(this.look(path).size)
    for (let done = 0; done < bytes.length;) {
      const count = this.by.read(this.me, fd, bytes.subarray(done))
      if (count <= 0) throw new Error(`${path} ends too early: ${count}`)
      done += count
    }
    this.by.close(this.me, fd)
    return bytes
  }
  /** What is in a directory, without itself and the one above. */
  names(path: string): readonly Named[] {
    if (this.look(path).type !== FT_DIR) throw new Error(`${path} is no directory`)
    const fd = this.opened(path, Access.Read)
    const found = this.by.list(this.me, fd)
    this.by.close(this.me, fd)
    if (typeof found === "number") throw new Error(`${path} can't be listed: ${found}`)
    return found.filter(({ name }) => name !== "." && name !== "..")
  }
}
