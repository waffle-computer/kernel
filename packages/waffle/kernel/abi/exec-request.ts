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
  type Guest,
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
/** Linux's limits: one string with its NUL, and both lists with a pointer for each string. */
export const MAX_STRING = 0x20000
export const MAX_STRINGS = 0x200000
/** One more would be a list that leads back to itself. */
const MAX_ACTIONS = 0x10000

/** Where a list is put together. It holds nothing between two calls. */
let scratch = new Uint8Array(4096)

export const NO_STRINGS: StringBlock = { bytes: new Uint8Array(0), count: 0 }

/** Copy the string at `ptr` with its NUL, at most `limit` bytes, to `at` in `scratch`. Answers where it ends there, or a negative errno. */
function copyString(memory: Uint8Array, ptr: number, at: number, limit = MAX_STRING): number {
  let into = scratch
  const end = Math.min(memory.length, ptr + limit)
  for (let from = ptr; from < end; from++) {
    if (at === into.length) {
      into = new Uint8Array(at * 2)
      into.set(scratch)
      scratch = into
    }
    const byte = memory[from]!
    into[at++] = byte
    if (byte === 0) return at
  }
  return ptr + limit > memory.length ? -EFAULT : -E2BIG
}
/** Copy a list of strings that ends with a null pointer. `room` is what it may take up. */
function copyStrings(guest: Guest, list: number, room: number): StringBlock | number {
  if (list === 0) return NO_STRINGS
  const { bytes, view } = guest
  let at = 0
  let count = 0
  for (let entry = list; ; entry += POINTER_BYTES) {
    if (!guest.holds(entry, POINTER_BYTES)) return -EFAULT
    const ptr = view.getUint32(entry, true)
    if (ptr === 0) return { bytes: scratch.slice(0, at), count }
    at = copyString(bytes, ptr, at)
    if (at < 0) return at
    count++
    if (sizeOf(at, count) > room) return -E2BIG
  }
}
const sizeOf = (bytes: number, count: number): number => bytes + count * POINTER_BYTES

/** The string at `ptr` as a byte string of less than `limit` bytes, which is at most `MAX_STRING`. */
function text(guest: Guest, ptr: number, limit: number): string | number {
  if (ptr === 0) return -EFAULT
  const end = copyString(guest.bytes, ptr, 0, limit)
  if (end === -E2BIG) return -ENAMETOOLONG
  return end < 0 ? end : byteString(scratch, 0, end - 1)
}

export function readExec(guest: Guest, at: number, size: number): ExecRequest | number {
  if (size !== ExecField.BYTES) return -EINVAL
  if (!guest.holds(at, size)) return -EFAULT
  return execAt(guest, at)
}
function execAt(guest: Guest, at: number): ExecRequest | number {
  const { view } = guest
  const executable = text(guest, view.getUint32(at + ExecField.PATH, true), PATH_MAX)
  if (typeof executable === "number") return executable
  if (executable === "") return -ENOENT
  const argv = copyStrings(guest, view.getUint32(at + ExecField.ARGV, true), MAX_STRINGS)
  if (typeof argv === "number") return argv
  const environ = copyStrings(
    guest,
    view.getUint32(at + ExecField.ENVP, true),
    MAX_STRINGS - sizeOf(argv.bytes.length, argv.count),
  )
  if (typeof environ === "number") return environ
  return { executable, argv, environ }
}

export function readSpawn(guest: Guest, at: number, size: number): SpawnRequest | number {
  if (size !== SpawnField.BYTES) return -EINVAL
  if (!guest.holds(at, size)) return -EFAULT
  const { view } = guest
  const exec = execAt(guest, at)
  if (typeof exec === "number") return exec
  const list = view.getUint32(at + SpawnField.SEARCH, true)
  const search = list === 0 ? undefined : text(guest, list, MAX_STRING)
  if (typeof search === "number") return search
  const fileActions = readActions(guest, view.getUint32(at + SpawnField.ACTIONS, true))
  if (typeof fileActions === "number") return fileActions
  const mask = view.getUint32(at + SpawnField.MASK, true)
  const defaults = view.getUint32(at + SpawnField.DEFAULT, true)
  if (!guest.holds(mask, 8) || !guest.holds(defaults, 8)) return -EFAULT
  const flags = view.getUint32(at + SpawnField.FLAGS, true)
  if (flags & ~KNOWN_FLAGS) return -EINVAL
  return {
    ...exec,
    search,
    fileActions,
    signalMask: mask === 0 ? undefined : view.getBigUint64(mask, true),
    signalDefault: defaults === 0 ? 0n : view.getBigUint64(defaults, true),
    beginsSession: (flags & SpawnFlag.SETSID) !== 0,
    group: flags & SpawnFlag.SETPGROUP ? view.getInt32(at + SpawnField.GROUP, true) : undefined,
  }
}
/** libc keeps the newest action first. Their paths take up no more than a list of arguments may. */
function readActions(guest: Guest, newest: number): readonly FileAction[] | number {
  const actions: FileAction[] = []
  let room = MAX_STRINGS
  for (let at = newest; at !== 0; at = guest.view.getUint32(at + ActionField.NEXT, true)) {
    if (!guest.holds(at, ActionField.PATH)) return -EFAULT
    const action = readAction(guest, at)
    if (typeof action === "number") return action
    if ("path" in action) room -= action.path.length
    if (room < 0 || actions.push(action) > MAX_ACTIONS) return -E2BIG
  }
  actions.reverse()
  return actions
}
function readAction(guest: Guest, at: number): FileAction | number {
  const { view } = guest
  const kind: FileActionKind = view.getInt32(at + ActionField.KIND, true)
  const fd = view.getInt32(at + ActionField.FD, true)
  switch (kind) {
    case FileActionKind.CLOSE:
    case FileActionKind.CLOSEFROM:
    case FileActionKind.FCHDIR:
      return { kind, fd }
    case FileActionKind.DUP2:
      return { kind, fd, source: view.getInt32(at + ActionField.SOURCE, true) }
    case FileActionKind.CHDIR: {
      const path = text(guest, at + ActionField.PATH, PATH_MAX)
      return typeof path === "number" ? path : { kind, path }
    }
    case FileActionKind.OPEN: {
      const path = text(guest, at + ActionField.PATH, PATH_MAX)
      if (typeof path === "number") return path
      return {
        kind,
        fd,
        path,
        oflags: view.getInt32(at + ActionField.OFLAGS, true),
        mode: view.getUint32(at + ActionField.MODE, true) & 0xffff,
      }
    }
    default:
      return -ENOSYS
  }
}

/** The interpreter that the first line of a script names, and its one argument if it has one. */
export function interpreterOf(head: Uint8Array): readonly string[] | undefined {
  const line = byteString(head, 0, head.length).split("\n", 1)[0]!
  const [, interpreter, argument] = /^#![ \t]*([^ \t]+)[ \t]*(.*?)[ \t]*$/.exec(line) ?? []
  if (!interpreter) return undefined
  return argument ? [interpreter, argument] : [interpreter]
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
/** The files that a request may mean, in the order in which to look. */
export function candidates({ executable, search }: SpawnRequest): readonly string[] {
  if (search === undefined) return [executable]
  return search.split(":").map((dir) => (dir === "" ? executable : `${dir}/${executable}`))
}
