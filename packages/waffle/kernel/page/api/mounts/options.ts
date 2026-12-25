/** What a caller says about file systems beside the root. All of it is checked and copied before anything waits or starts. */
import type { RuntimeOptions } from "../../../../runtime.ts"
import { Errno, type ErrnoCode, VfsErrnoError } from "../../../../vfs/errno.ts"
import { VfsError, VfsErrorCode } from "../../../../vfs/runtime-error.ts"
import { straight, toStore } from "../../own/files/paths.ts"
import type { MountSpec } from "../../types/mounts.ts"
import type { BytePath } from "../../types/rooted.ts"
import { NotBuiltYet } from "../not-built.ts"

/** The kinds of file systems, by their names in `MountSpec` and `MountInfo`. */
export const MountKind = Object.freeze({
  Memory: "tmpfs",
  Saved: "diskfs",
  Processes: "procfs",
  Devices: "devfs",
  Zones: "zoneinfofs",
  Host: "host",
} as const)
/** Those that the system makes itself. Each has one place, which programs know. */
export type SystemKind = typeof MountKind.Processes | typeof MountKind.Devices
export const SYSTEM_PLACES: Readonly<Record<SystemKind, string>> = {
  [MountKind.Processes]: "/proc",
  [MountKind.Devices]: "/dev",
}

/** A file system in memory. */
export interface MemoryOrder {
  readonly type: typeof MountKind.Memory
  /** The path as the store has it. */
  readonly place: string
  /** Whether the directory is made when it is missing. */
  readonly isMade: boolean
  readonly mode: number
  /** Without it, only the limit of all of them together counts. */
  readonly maxBytes: number | undefined
}
export interface SystemOrder {
  readonly type: SystemKind
  readonly place: string
  readonly isMade: boolean
}
export type MountOrder = MemoryOrder | SystemOrder
/** What a runtime starts with. */
export interface MountPlan {
  /** Without it, there are those that programs expect on every Linux. */
  readonly given: readonly MountOrder[] | undefined
  /** Of the root. Without it, that stays as it is. */
  readonly rootMode: number | undefined
  /** What all files in memory may take together. */
  readonly budgetBytes: number | undefined
}

const TOP = "/"
const NUL = "\0"
const USUAL_MODE = 0o755
const MOST_MODE = 0o7777

const wrong = (why: string, errno: ErrnoCode = Errno.EINVAL): VfsErrnoError =>
  new VfsErrnoError(errno, why)
const contradiction = (why: string): VfsError =>
  new VfsError(VfsErrorCode.InvalidVfsSettings, "mounts", why)

export function readMounts(options: RuntimeOptions, isSaved: boolean): MountPlan {
  const files = options.filesystem ?? {}
  const { tmpfsBytes } = options.filesystemBudget ?? files.filesystemBudget ?? {}
  const specs = options.mounts ?? files.mounts
  return {
    ...(specs ? listOf(specs, isSaved) : { given: undefined, rootMode: undefined }),
    budgetBytes: bytesOf("filesystemBudget.tmpfsBytes", tmpfsBytes),
  }
}
function listOf(
  [root, ...others]: readonly MountSpec[],
  isSaved: boolean,
): Pick<MountPlan, "given" | "rootMode"> {
  if (!root || placeOf(root.at) !== TOP) throw contradiction('mounts must begin with that of "/"')
  const wanted = isSaved ? MountKind.Saved : MountKind.Memory
  if (root.type !== wanted)
    throw contradiction(`storage: "${isSaved ? "opfs" : "memory"}" needs a ${wanted} mount at "/"`)
  if (root.type !== MountKind.Memory) return { given: others.map(mountOrder), rootMode: undefined }
  if (root.maxBytes !== undefined) throw new NotBuiltYet('option maxBytes of the mount at "/"')
  mustRun(root)
  const { rootMode } = root
  return {
    given: others.map(mountOrder),
    rootMode: rootMode === undefined ? undefined : modeOf(rootMode),
  }
}
export function mountOrder(spec: MountSpec): MountOrder {
  const place = placeOf(spec.at)
  const isMade = spec.createMountPoint === true
  if (place === TOP) throw wrong("The root is mounted already", Errno.EBUSY)
  const { type } = spec
  if (type === MountKind.Memory) {
    mustRun(spec)
    const { rootMode = USUAL_MODE } = spec
    const maxBytes = bytesOf("maxBytes", spec.maxBytes)
    return { type, place, isMade, mode: modeOf(rootMode), maxBytes }
  }
  if (type === MountKind.Processes || type === MountKind.Devices) {
    const own = SYSTEM_PLACES[type]
    if (place === own) return { type, place, isMade }
    throw wrong(`A ${type} mount can only be at ${own}`, Errno.ENOTSUP)
  }
  throw refusalOf(type)
}
function refusalOf(type: Exclude<MountSpec["type"], MountOrder["type"]>): VfsErrnoError {
  if (type === MountKind.Saved)
    return wrong('There is one saved file system, and it is at "/"', Errno.ENOTSUP)
  if (type === MountKind.Zones)
    return wrong("The time zones are there without a mount", Errno.ENOTSUP)
  if (type === MountKind.Host)
    return wrong("A page cannot mount a directory of the computer", Errno.ENOTSUP)
  return wrong(`Unknown mount type ${String(type)}`)
}
function mustRun({ noexec = false }: { readonly noexec?: boolean }): void {
  if (noexec) throw new NotBuiltYet("option noexec of a mount")
}
/** The caller may use its array for something else right after the call. */
function placeOf(at: BytePath): string {
  if (at.length === 0) throw wrong("Empty pathname", Errno.ENOENT)
  const name = at instanceof Uint8Array ? textOf(at) : at
  if (!name.startsWith(TOP)) throw wrong("The path of a mount begins with a slash")
  if (name.includes(NUL)) throw wrong("Pathname contains a zero byte")
  if (straight(name) === TOP) return TOP
  return typeof at === "string" ? toStore(at) : name
}
const textOf = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => String.fromCharCode(byte)).join("")
function modeOf(mode: number): number {
  if (Number.isInteger(mode) && mode >= 0 && mode <= MOST_MODE) return mode
  throw wrong(`A mode must be between 0 and 0o7777, not ${mode}`)
}
function bytesOf(name: string, bytes: number | undefined): number | undefined {
  if (bytes === undefined || (Number.isSafeInteger(bytes) && bytes >= 0)) return bytes
  throw wrong(`${name} must be a whole number of bytes, not ${String(bytes)}`)
}
