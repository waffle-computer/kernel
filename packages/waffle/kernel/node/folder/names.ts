/** Calls that look at what a name in the folder stands for. */
import { EACCES, EINVAL, EROFS } from "../../abi/wire.ts"
import type { Stat } from "../../abi/calls.ts"
import { PAGE } from "../../tables/store.ts"
import { type Room, RoomKind } from "../../tables/disk.ts"
import { type Computer, type Space, Type, typeOf } from "./computer.ts"
import type { Found, Inside } from "./paths.ts"
import { May } from "./rights.ts"
import { describe, type Place } from "./stat.ts"
import type { MountedAs } from "./table.ts"

/** `ST_RDONLY` and `ST_NOEXEC`. */
const Forbids = { WRITING: 1, STARTING: 8 } as const

export const statOf = (follow: boolean, out: Stat): Inside<number> => ({
  follow,
  found: (found) => describe(found.end.seen, placeOf(found), out),
})
export const accessOf = (computer: Computer, follow: boolean, wanted: number): Inside<number> => ({
  follow,
  found: (found) => mayUse(computer, found, wanted) || refusedByMount(found, wanted),
})
export const textOfLink = (computer: Computer): Inside<string | number> => ({
  follow: false,
  found: ({ end, walk }) => {
    if (typeOf(end.seen) !== Type.LINK) return -EINVAL
    return computer.textOf(walk.over.file, walk.name)
  },
})
export const roomOf = (computer: Computer, follow: boolean, out: Room): Inside<number> => ({
  follow,
  found: ({ end, mounted }) => roomIn(computer.spaceOf(end.file), mounted.as, out),
})
/** Which numbers a file of the folder has for programs. */
export function placeOf({ mounted, device }: Pick<Found, "mounted" | "device">): Place {
  const { folder, rights } = mounted
  return { rights, device: folder.seen.dev, shownDevice: device }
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
