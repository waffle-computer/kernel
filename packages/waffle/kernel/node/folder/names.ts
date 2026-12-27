/** Calls that look at what a name in the folder stands for. */
import { EACCES, EINVAL, EROFS } from "../../abi/wire.ts"
import { type CombinedCalls, FileSystem, PAGE, type Room, RoomKind } from "../../core.ts"
import { type Computer, type Space, Type, typeOf } from "./computer.ts"
import type { OpenFiles } from "./open-files.ts"
import type { Found, Paths } from "./paths.ts"
import { May } from "./rights.ts"
import { describe, type Place } from "./stat.ts"
import type { MountedAs } from "./table.ts"

/** `ST_RDONLY` and `ST_NOEXEC`. */
const Forbids = { WRITING: 1, STARTING: 8 } as const

export function addNames(calls: CombinedCalls, paths: Paths, { computer }: OpenFiles): void {
  /** The kernel's `access` asks `stat`, and then has to hear that a path leads here. */
  let isAccess = false
  const stat = calls.stat.bind(calls)
  calls.stat = (p, dirfd, path, follow, out) => {
    if (isAccess) return stat(p, dirfd, path, follow, out)
    return paths.through(p.home, path, (next) => stat(p, dirfd, next, follow, out), {
      follow,
      found: (found) => describe(found.end.seen, placeOf(calls, found), out),
    })
  }
  const access = calls.access.bind(calls)
  function accessInTables(...asked: Parameters<typeof access>): number {
    isAccess = true
    try {
      return access(...asked)
    } finally {
      isAccess = false
    }
  }
  calls.access = (p, dirfd, path, mode, follow) =>
    paths.through(p.home, path, (next) => accessInTables(p, dirfd, next, mode, follow), {
      follow,
      found: (found) => mayUse(computer, found, mode) || refusedByMount(found, mode),
    })
  const readlink = calls.readlink.bind(calls)
  calls.readlink = (p, dirfd, path) =>
    paths.through<string | number>(p.home, path, (next) => readlink(p, dirfd, next), {
      follow: false,
      found: ({ end, walk }) => {
        if (typeOf(end.seen) !== Type.LINK) return -EINVAL
        return computer.textOf(walk.over.file, walk.name)
      },
    })
  const room = calls.room.bind(calls)
  calls.room = (p, dirfd, path, follow, out) =>
    paths.through(p.home, path, (next) => room(p, dirfd, next, follow, out), {
      follow,
      found: ({ end, mounted }) => roomIn(computer.spaceOf(end.file), mounted.as, out),
    })
}
/** Which numbers a file of the folder has for programs. `directory` is what stands for the folder in the kernel. */
export function placeOf(
  { files }: CombinedCalls,
  { mounted, directory }: Pick<Found, "mounted" | "directory">,
): Place {
  const { folder, rights } = mounted
  const shownDevice = FileSystem.FILES + files.volumeOf(directory)
  return { rights, device: folder.seen.dev, shownDevice }
}
/** 0 when the caller may do that with the file, as the bits of `May` say it. */
export function mayUse(
  computer: Computer,
  { end, mounted, caller }: Pick<Found, "end" | "mounted" | "caller">,
  wanted: number,
): number {
  if (wanted === 0) return 0
  if (!mounted.rights.may(end.seen, caller, wanted)) return -EACCES
  return computer.mayUse(end.file, wanted)
}
/** What a mount forbids for all files in it. */
function refusedByMount({ end, mounted }: Found, wanted: number): number {
  const isFile = typeOf(end.seen) === Type.FILE
  if (isFile && mounted.as.noexec && (wanted & May.RUN) !== 0) return -EACCES
  const isReadOnly = mounted.as.readOnly || end.isShut === true
  return isReadOnly && (wanted & May.WRITE) !== 0 ? -EROFS : 0
}
export function roomIn(space: Space | number, { readOnly, noexec }: MountedAs, out: Room): number {
  if (typeof space === "number") return space
  const pagesOf = (blocks: bigint): number => Number((blocks * space.bsize) / BigInt(PAGE))
  out.kind = RoomKind.DISK
  out.blocks = pagesOf(space.blocks)
  out.free = pagesOf(space.bfree)
  out.available = pagesOf(space.bavail)
  out.files = Number(space.files)
  out.freeFiles = Number(space.ffree)
  out.flags = (readOnly ? Forbids.WRITING : 0) | (noexec ? Forbids.STARTING : 0)
  return 0
}
