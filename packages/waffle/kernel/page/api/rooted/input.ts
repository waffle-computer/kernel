/** What callers give to the calls of a folder. Everything is checked and copied before the call waits. */
import { Errno, type ErrnoCode, VfsErrnoError } from "../../../../vfs/errno.ts"
import { Whence } from "../../../abi/wire.ts"
import { LockKind, LockMode, OpenFlag } from "../../../core.ts"
import { toStore } from "../../own/files/paths.ts"
import type { LockOrder } from "../../own/rooted/locks.ts"
import type { OpenOrder } from "../../own/rooted/opened.ts"
import { Links } from "../../own/rooted/walk.ts"
import type {
  BytePath,
  EntryVersion,
  LockRequest,
  OpenOptions,
  RootOptions,
} from "../../types/rooted.ts"

const Default = {
  DIRECTORY_MODE: 0o777,
  FILE_MODE: 0o666,
  STAGE_MODE: 0o644,
  PAGE_ENTRIES: 128,
  READ_BYTES: 1024 * 1024,
} as const
const Most = { MODE: 0o7777, PAGE_ENTRIES: 256, READ_BYTES: 64 * 1024 * 1024 } as const
const NUL = "\0"

export const wrong = (why: string, errno: ErrnoCode = Errno.EINVAL): VfsErrnoError =>
  new VfsErrnoError(errno, why)

/** The path as the store has it, one character for each byte. */
export function pathOf(path: BytePath): string {
  const name = path instanceof Uint8Array ? textOf(path) : toStore(`/${path}`).slice(1)
  if (name === "") throw wrong("Empty pathname", Errno.ENOENT)
  if (name.includes(NUL)) throw wrong("Pathname contains a zero byte")
  return name
}
/** Others can change what is in shared memory while a call runs. */
export function mustBeOwn(bytes: Uint8Array): void {
  if (!(bytes.buffer instanceof ArrayBuffer)) throw wrong("Bytes in shared memory can change")
}
function textOf(bytes: Uint8Array): string {
  mustBeOwn(bytes)
  return Array.from(bytes, (byte) => String.fromCharCode(byte)).join("")
}
export const bytesOf = (name: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(name, (char) => char.charCodeAt(0))

export function modeOf(mode: number): number {
  if (Number.isInteger(mode) && mode >= 0 && mode <= Most.MODE) return mode
  throw wrong(`A mode must be between 0 and 0o7777, not ${mode}`)
}
/** Of a file that gets its name when it is whole. It is as the caller says, bit for bit. */
export const stageMode = (mode: number = Default.STAGE_MODE): number => modeOf(mode)
export const directoryMode = (mode: number = Default.DIRECTORY_MODE): number => modeOf(mode)

export function linksOf({ symlinks, absoluteSymlinks }: RootOptions): Links {
  if (symlinks === "reject") return Links.NONE
  return absoluteSymlinks === "reject" ? Links.RELATIVE : Links.FOLLOWED
}

const ACCESS: Readonly<Record<OpenOptions["access"], number>> = {
  read: OpenFlag.READ,
  write: OpenFlag.WRITE,
  readwrite: OpenFlag.READ | OpenFlag.WRITE,
  search: OpenFlag.DIRECTORY | OpenFlag.PATH,
  path: OpenFlag.PATH,
}
export function openOrder(options: OpenOptions): OpenOrder {
  const { access, create = false, exclusive = false, truncate = false } = options
  const flags = ACCESS[access]
  if (flags === undefined) throw wrong(`Unknown access: ${String(access)}`)
  const canWrite = (flags & OpenFlag.WRITE) !== 0
  if (truncate && !canWrite) throw wrong("Only a file that is open for writing can be emptied")
  return {
    flags:
      flags | (options.append ? OpenFlag.APPEND : 0) | (options.directory ? OpenFlag.DIRECTORY : 0),
    ...(create && { mode: modeOf(options.mode ?? Default.FILE_MODE) }),
    mustBeNew: exclusive,
    // Whoever changes a file means the one with this name, unless they say otherwise.
    follow: !(options.noFollow ?? (canWrite || create)),
    empty: truncate,
  }
}

const WHENCE = { start: Whence.SET, current: Whence.CUR, end: Whence.END } as const
export function whenceOf(whence: keyof typeof WHENCE): number {
  const from = WHENCE[whence]
  if (from === undefined) throw wrong(`Unknown whence: ${String(whence)}`)
  return from
}

const LOCK_KINDS: Readonly<Record<LockRequest["style"], LockKind>> = {
  flock: LockKind.FLOCK,
  posix: LockKind.PROCESS,
  ofd: LockKind.FILE,
}
const LOCK_MODES: Readonly<Record<LockRequest["type"], LockMode>> = {
  shared: LockMode.READ,
  exclusive: LockMode.WRITE,
  unlock: LockMode.NONE,
}
export function lockOrder(request: LockRequest, closed: AbortSignal): LockOrder {
  const { style, type, whence = "start", start = 0n, length = 0n, wait = false, signal } = request
  const kind = LOCK_KINDS[style]
  const mode = LOCK_MODES[type]
  if (kind === undefined) throw wrong(`Unknown style: ${String(style)}`)
  if (mode === undefined) throw wrong(`Unknown type: ${String(type)}`)
  const from = whenceOf(whence === "set" ? "start" : whence)
  return {
    kind,
    mode,
    whence: from,
    start,
    length,
    mayWait: wait,
    ...(signal && { signal }),
    closed,
  }
}

export function pageEntries(asked: number = Default.PAGE_ENTRIES): number {
  if (!Number.isFinite(asked) || asked < 1) throw wrong(`Not a number of entries: ${asked}`)
  return Math.min(Math.floor(asked), Most.PAGE_ENTRIES)
}
export function readLimit(asked: number = Default.READ_BYTES): number {
  if (Number.isInteger(asked) && asked >= 0 && asked <= Most.READ_BYTES) return asked
  throw wrong(`maxBytes must be between 0 and ${Most.READ_BYTES}, not ${asked}`)
}

const VERSION = ["file", "content", "metadata", "entry"] as const
/** A copy, because the caller can change its own meanwhile. */
export function versionOf(version: EntryVersion): EntryVersion {
  const isWhole =
    typeof version === "object" &&
    version !== null &&
    VERSION.every((part) => typeof version[part] === "string")
  if (!isWhole) throw wrong("ifVersion must be a version that a call has answered with")
  const { file, content, metadata, entry } = version
  return { file, content, metadata, entry }
}
