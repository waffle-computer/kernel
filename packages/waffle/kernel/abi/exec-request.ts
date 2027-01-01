/**
 * What Waffle's libc hands over for `execve` and `posix_spawn`: a small record of pointers. Everything
 * behind them is copied here, before the call can wait and other code of the program can change it.
 */
import {
  type FileAction,
  FileActionKind,
  type ExecRequest,
  type SpawnRequest,
  type StringBlock,
} from "./calls.ts"
import {
  byteString,
  E2BIG,
  EFAULT,
  EINVAL,
  ENAMETOOLONG,
  ENOENT,
  ENOSYS,
  Gathered,
  type GuestMemory,
  PATH_MAX,
  writeByteString,
} from "./wire.ts"

/** `struct waffle_exec` in libc, which `struct waffle_spawn` begins with. */
enum ExecField {
  PATH = 0,
  ARGV = 4,
  ENVP = 8,
  BYTES = 12,
}
enum SpawnField {
  SEARCH = 12,
  ACTIONS = 16,
  MASK = 20,
  DEFAULT = 24,
  FLAGS = 28,
  GROUP = 32,
  BYTES = 36,
}
/** Those of libc's `posix_spawn` flags that the kernel is asked for. */
enum SpawnFlag {
  /** A process has one user and one group here, so there is nothing to reset. */
  RESETIDS = 1,
  SETPGROUP = 2,
  SETSID = 128,
}
const KNOWN_FLAGS = SpawnFlag.RESETIDS | SpawnFlag.SETPGROUP | SpawnFlag.SETSID
/** JSON is always longer, so the length says which of the two a request is. Its first byte cannot: that is part of an address. */
export const isRecord = (size: number): boolean => size <= SpawnField.BYTES
/** musl's `struct fdop`. */
enum ActionField {
  NEXT = 0,
  KIND = 8,
  FD = 12,
  SOURCE = 16,
  OFLAGS = 20,
  MODE = 24,
  PATH = 28,
}
const POINTER_BYTES = 4
/** The longest name of one file. */
const NAME_MAX = 255
/**
 * Linux's limits: one string with its NUL, and both lists with a pointer for each string. The C library gets them from
 * `generated/waffle_limits.h`, which `tooling/kernel-tables.ts` makes.
 */
export const MAX_STRING = 0x20000
export const MAX_STRINGS = 0x200000
/** One more would be a list that leads back to itself. */
const MAX_ACTIONS = 0x10000

/** Where a list is put together. */
const scratch = new Gathered()

export const NO_STRINGS: StringBlock = { bytes: new Uint8Array(0), count: 0 }

/** Copy a list of strings that ends with a null pointer. `room` is what it may take up. */
function copyStrings(guest: GuestMemory, list: number, room: number): StringBlock | number {
  if (list === 0) return NO_STRINGS
  const pointers = guest.pointers(list, MAX_STRINGS / POINTER_BYTES)
  if (typeof pointers === "number") return pointers
  scratch.empty()
  const left = room - pointers.length * POINTER_BYTES
  for (const pointer of pointers) {
    const errno = guest.addString(scratch, pointer, MAX_STRING)
    if (errno < 0) return errno
    if (scratch.length > left) return -E2BIG
  }
  return { bytes: scratch.bytes.slice(0, scratch.length), count: pointers.length }
}
const sizeOf = ({ bytes, count }: StringBlock): number => bytes.length + count * POINTER_BYTES

/** The string at `ptr` as a byte string of less than `limit` bytes, which is at most `MAX_STRING`. */
function text(guest: GuestMemory, ptr: number, limit: number): string | number {
  if (ptr === 0) return -EFAULT
  scratch.empty()
  const errno = guest.addString(scratch, ptr, limit)
  if (errno === -E2BIG) return -ENAMETOOLONG
  return errno < 0 ? errno : byteString(scratch.bytes, 0, scratch.length - 1)
}

export function readExec(guest: GuestMemory, at: number, size: number): ExecRequest | number {
  if (size !== ExecField.BYTES) return -EINVAL
  const record = guest.take(at, size)
  return record ? execOf(guest, record) : -EFAULT
}
function execOf(guest: GuestMemory, record: DataView): ExecRequest | number {
  const executable = text(guest, record.getUint32(ExecField.PATH, true), PATH_MAX)
  if (typeof executable === "number") return executable
  if (executable === "") return -ENOENT
  const argv = copyStrings(guest, record.getUint32(ExecField.ARGV, true), MAX_STRINGS)
  if (typeof argv === "number") return argv
  const environ = copyStrings(
    guest,
    record.getUint32(ExecField.ENVP, true),
    MAX_STRINGS - sizeOf(argv),
  )
  if (typeof environ === "number") return environ
  return { executable, argv, environ }
}

export function readSpawn(guest: GuestMemory, at: number, size: number): SpawnRequest | number {
  if (size !== SpawnField.BYTES) return -EINVAL
  const record = guest.take(at, size)
  if (!record) return -EFAULT
  const exec = execOf(guest, record)
  if (typeof exec === "number") return exec
  const list = record.getUint32(SpawnField.SEARCH, true)
  const search = list === 0 ? undefined : text(guest, list, MAX_STRING)
  if (typeof search === "number") return search
  const fileActions = readActions(guest, record.getUint32(SpawnField.ACTIONS, true))
  if (typeof fileActions === "number") return fileActions
  const mask = record.getUint32(SpawnField.MASK, true)
  const defaults = record.getUint32(SpawnField.DEFAULT, true)
  const [masked, defaulted] = [guest.take(mask, 8), guest.take(defaults, 8)]
  if (!masked || !defaulted) return -EFAULT
  const flags = record.getUint32(SpawnField.FLAGS, true)
  if (flags & ~KNOWN_FLAGS) return -EINVAL
  return {
    ...exec,
    search,
    fileActions,
    signalMask: mask === 0 ? undefined : masked.getBigUint64(0, true),
    signalDefault: defaults === 0 ? 0n : defaulted.getBigUint64(0, true),
    beginsSession: (flags & SpawnFlag.SETSID) !== 0,
    group: flags & SpawnFlag.SETPGROUP ? record.getInt32(SpawnField.GROUP, true) : undefined,
  }
}
/** libc keeps the newest action first. Their paths take up no more than a list of arguments may. */
function readActions(guest: GuestMemory, newest: number): readonly FileAction[] | number {
  const actions: FileAction[] = []
  let room = MAX_STRINGS
  for (let at = newest; at !== 0;) {
    const record = guest.take(at, ActionField.PATH)
    if (!record) return -EFAULT
    const action = readAction(guest, record, at + ActionField.PATH)
    if (typeof action === "number") return action
    if ("path" in action) room -= action.path.length
    if (room < 0 || actions.push(action) > MAX_ACTIONS) return -E2BIG
    at = record.getUint32(ActionField.NEXT, true)
  }
  actions.reverse()
  return actions
}
function readAction(guest: GuestMemory, record: DataView, pathAt: number): FileAction | number {
  const kind: FileActionKind = record.getInt32(ActionField.KIND, true)
  const fd = record.getInt32(ActionField.FD, true)
  switch (kind) {
    case FileActionKind.CLOSE:
    case FileActionKind.CLOSEFROM:
    case FileActionKind.FCHDIR:
      return { kind, fd }
    case FileActionKind.DUP2:
      return { kind, fd, source: record.getInt32(ActionField.SOURCE, true) }
    case FileActionKind.CHDIR: {
      const path = text(guest, pathAt, PATH_MAX)
      return typeof path === "number" ? path : { kind, path }
    }
    case FileActionKind.OPEN: {
      const path = text(guest, pathAt, PATH_MAX)
      if (typeof path === "number") return path
      return {
        kind,
        fd,
        path,
        oflags: record.getInt32(ActionField.OFLAGS, true),
        mode: record.getUint32(ActionField.MODE, true) & 0xffff,
      }
    }
    default:
      return -ENOSYS
  }
}

/** What is read of a file to tell what is in it. The line that names an interpreter ends one byte before that, as on Linux. */
export const HEAD_BYTES = 256
/** The path of an interpreter, and the byte behind it, without which more of the path could follow. */
const INTERPRETER = /^#![ \t]*((?![ \t\n])[^ \t\0\n]*)(?=[ \t\0\n])/
/** The interpreter that the first line of a script names, and its one argument if it has one. */
export function interpreterOf(head: Uint8Array): readonly string[] | undefined {
  // Linux has zero bytes behind the end of a short file, and they end the line like any others.
  const text = byteString(head, 0, Math.min(head.length, HEAD_BYTES)).padEnd(HEAD_BYTES, "\0")
  const [start, path] = INTERPRETER.exec(text) ?? []
  if (start === undefined || path === undefined) return undefined
  // Without a path it is the current folder, which can't run.
  if (path === "") return ["."]
  const line = text.slice(start.length, HEAD_BYTES - 1).split("\n", 1)[0]!
  const argument = line.replace(/[ \t]+$/, "")
  if (argument === "" || argument.startsWith("\0")) return [path]
  return [path, argument.replace(/^[ \t]+/, "").split("\0", 1)[0]!]
}
/** The arguments of a script's interpreter: `names`, then the script's own without its name. */
export function interpreterArguments(names: readonly string[], argv: StringBlock): StringBlock {
  const rest = argv.bytes.subarray(argv.bytes.indexOf(0) + 1)
  const own = names.reduce((sum, name) => sum + name.length + 1, 0)
  const bytes = new Uint8Array(own + rest.length)
  let at = 0
  for (const name of names) {
    writeByteString(name, bytes, at)
    at += name.length + 1
  }
  bytes.set(rest, own)
  return { bytes, count: names.length + Math.max(0, argv.count - 1) }
}
/** The files that a request may mean, in the order in which to look, or an errno. */
export function candidates({ executable, search }: SpawnRequest): readonly string[] | number {
  if (search === undefined) return [executable]
  if (executable.length > NAME_MAX) return -ENAMETOOLONG
  // As in Linux's C libraries, an entry that is too long for a path is passed over.
  const dirs = search.split(":").filter((dir) => dir.length < PATH_MAX)
  if (dirs.length === 0) return -ENOENT
  return dirs.map((dir) => (dir === "" ? executable : `${dir}/${executable}`))
}
