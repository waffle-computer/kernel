/** Calls on files of the folder that a program has open. */
import type { Stat } from "../../abi/calls.ts"
import {
  EBADF,
  EINVAL,
  EISDIR,
  ENOENT,
  ENOTDIR,
  FdFlag,
  FT_DIR,
  FT_UNKNOWN,
  SAVING_FLAGS,
  Whence,
} from "../../abi/wire.ts"
import { FILE_ACCESS } from "../../tables/layout.ts"
import type { Room } from "../../tables/disk.ts"
import { changeMode, changeTimes, type NewTime } from "./attributes.ts"
import { AT_END, type Computer, type Seen } from "./computer.ts"
import {
  type Core,
  type Held,
  isAppending,
  isDirectory,
  isPathOnly,
  isWritten,
  type Where,
} from "./core.ts"
import { firstAfter, Listings, Place } from "./listing.ts"
import { placeOf, roomIn } from "./names.ts"
import type { Mounted, OpenFiles } from "./open-files.ts"
import { describe, inodeOf, shownType } from "./stat.ts"
import type { Entry } from "./walk.ts"
import { flagsFor } from "./written.ts"

/** Where Linux says that a file is that no path leads to. */
export const UNREACHABLE = "(unreachable)"
/** libc takes that for "look yourself". */
const NO_INODE = 0
/** Takes a name with its inode, its type and its place. False when it has no room for it. */
export type Sink = (name: string, inode: number, type: number, place: number) => boolean

/** Each answers a negative errno when it can't be. */
export class HeldFiles {
  private readonly listings = new Listings()
  constructor(
    private readonly open: OpenFiles,
    private readonly core: Core,
  ) {}
  private get computer(): Computer {
    return this.open.computer
  }

  // Contents

  read(held: Held, into: Uint8Array): number {
    if (isDirectory(held)) return -EISDIR
    let count = 0
    const end = this.open.move(held.ticket, (row, position) => {
      count = this.computer.read(this.open.fileOf(row), into, position)
      return count < 0 ? count : position + count
    })
    return end === undefined ? -EBADF : Math.min(end, count)
  }
  readAt(held: Held, into: Uint8Array, position: number): number {
    if (isDirectory(held)) return -EISDIR
    const read = (row: number): number => this.computer.read(this.open.fileOf(row), into, position)
    return this.open.using(held.ticket, read) ?? -EBADF
  }
  write(held: Held, from: Uint8Array): number {
    if (from.length === 0) return 0
    const { computer, open } = this
    const isAtEnd = isAppending(held)
    let count = 0
    const end = open.move(held.ticket, (row, position) => {
      const to = open.fileFor(row, isAtEnd)
      count = computer.write(to, from, isAtEnd ? AT_END : position)
      if (count < 0) return count
      return isAtEnd ? this.endOf(to, position + count) : position + count
    })
    return end === undefined ? -EBADF : count
  }
  /** Where a write to the end has ended. Others may have written behind it by now, and then that is only near. */
  private endOf(file: number, otherwise: number): number {
    const seen = this.computer.look(file)
    return typeof seen === "number" ? otherwise : Number(seen.size)
  }
  writeAt(held: Held, from: Uint8Array, position: number): number {
    // As on Linux, a file that is open for writing at the end is written there whatever the place.
    const isAtEnd = isAppending(held)
    const { computer, open } = this
    const write = (row: number): number =>
      computer.write(open.fileFor(row, isAtEnd), from, isAtEnd ? AT_END : position)
    return open.using(held.ticket, write) ?? -EBADF
  }
  truncate(held: Held, size: number): number {
    if (isPathOnly(held)) return -EBADF
    if (!isWritten(held)) return -EINVAL
    const cut = (row: number): number => this.computer.cut(this.open.fileOf(row), size)
    return this.open.using(held.ticket, cut) ?? -EBADF
  }
  save(held: Held): number {
    if (isPathOnly(held)) return -EBADF
    const save = (row: number): number => this.computer.save(this.open.fileOf(row))
    const errno = this.open.using(held.ticket, save) ?? -EBADF
    // The descriptor is there, so it is one that only names the file. Nothing was written through it.
    return errno === -EBADF ? 0 : errno
  }
  /** The new position. */
  seek(held: Held, offset: number, whence: number): number {
    if (isPathOnly(held)) return -EBADF
    const to = this.open.move(held.ticket, (row, position) => {
      const from = this.baseOf(whence, position, row)
      if (from < 0) return from
      return Number.isSafeInteger(from + offset) && from + offset >= 0 ? from + offset : -EINVAL
    })
    return to ?? -EBADF
  }
  /** The position, or where the file ends, as `whence` says. It moves nothing. */
  placeAt({ ticket }: Held, whence: number): number {
    let place = -EBADF
    this.open.move(ticket, (row, position) => {
      place = this.baseOf(whence, position, row)
      return position
    })
    return place
  }
  private baseOf(whence: number, position: number, row: number): number {
    if (whence === Whence.SET) return 0
    if (whence === Whence.CUR) return position
    if (whence !== Whence.END) return -EINVAL
    const seen: Seen | number = this.computer.look(this.open.fileOf(row))
    return typeof seen === "number" ? seen : Number(seen.size)
  }
  /** Before the kernel changes the flags. The descriptor has to be there before the flag says that it is used. */
  prepareFlags(held: Held, flags: number): number {
    if (!isWritten(held)) return 0
    const isAtEnd = (flags & FdFlag.APPEND) !== 0
    const next = (held.flags & SAVING_FLAGS) | (flags & FdFlag.APPEND)
    const wanted = flagsFor(held.flags >> FILE_ACCESS, next)
    return this.open.using(held.ticket, (row) => this.open.makeFor(row, isAtEnd, wanted)) ?? -EBADF
  }

  // What it is

  stat({ ticket }: Held, { device }: Where, out: Stat): number {
    const tell = ({ seen }: Entry, mounted: Mounted): number =>
      describe(seen, placeOf({ mounted, device }), out)
    return this.open.withFile(ticket, tell) ?? -EBADF
  }
  room({ ticket }: Held, out: Room): number {
    const tell = ({ file }: Entry, { as }: Mounted): number =>
      roomIn(this.computer.spaceOf(file), as, out)
    return this.open.withFile(ticket, tell) ?? -EBADF
  }
  chmod(held: Held, { caller }: Where, mode: number): number {
    if (isPathOnly(held)) return -EBADF
    const change = (end: Entry, mounted: Mounted): number =>
      changeMode(this.computer, { end, mounted, caller }, mode)
    return this.open.withFile(held.ticket, change) ?? -EBADF
  }
  setTimes(held: Held, { caller }: Where, atime: NewTime, mtime: NewTime): number {
    if (isPathOnly(held)) return -EBADF
    const change = (end: Entry, mounted: Mounted): number =>
      changeTimes(this.computer, { end, mounted, caller }, atime, mtime)
    return this.open.withFile(held.ticket, change) ?? -EBADF
  }

  // Directories

  list(held: Held, cookie: number, sink: Sink): number {
    if (isPathOnly(held)) return -EBADF
    if (!isDirectory(held)) return -ENOTDIR
    const { ticket } = held
    return this.open.withFile(ticket, (entry) => this.listIn(ticket, entry, cookie, sink)) ?? -EBADF
  }
  private listIn(ticket: number, entry: Entry, cookie: number, sink: Sink): number {
    const names = (): readonly string[] | number =>
      entry.isShut ? [] : this.computer.namesIn(entry.file)
    const listing = this.listings.of(ticket, cookie, names)
    if (typeof listing === "number") return listing
    const own = inodeOf(entry.seen)
    if (cookie < Place.SELF && !sink(".", own, FT_DIR, Place.SELF)) return 0
    if (cookie < Place.ABOVE && !sink("..", NO_INODE, FT_DIR, Place.ABOVE)) return 0
    for (let i = firstAfter(listing, cookie); i < listing.names.length; i++)
      if (!this.tellName(entry, listing.names[i]!, listing.places[i]!, sink)) return 0
    return 0
  }
  private tellName({ file, seen }: Entry, name: string, place: number, sink: Sink): boolean {
    const child = this.computer.lookAt(file, name)
    if (child === -ENOENT) return true
    // Another file system has numbers of its own, and it can be one that programs may not know of.
    if (typeof child === "number" || child.dev !== seen.dev)
      return sink(name, NO_INODE, FT_UNKNOWN, place)
    return sink(name, inodeOf(child), shownType(child), place)
  }
  /** The path of the directory in which a process works. */
  workingIn(ticket: number, where: Pick<Where, "slot" | "directory">): string | number {
    const isThere = ({ seen }: Entry): number => (seen.nlink === 0n ? -ENOENT : 0)
    const errno = this.open.withFile(ticket, isThere)
    return errno === 0 ? this.nameOf(ticket, where) : (errno ?? -ENOENT)
  }
  /** The path of an open file for programs. */
  nameOf(ticket: number, where: Pick<Where, "slot" | "directory">): string | number {
    const place = this.core.pathOf(where)
    if (typeof place === "number") return place
    const below = this.open.withFile(ticket, (entry, mounted) => this.belowTop(entry, mounted))
    if (typeof below === "string") return place + below
    return below ?? -ENOENT
  }
  /** What a link of `/proc` says about it. */
  shownName(ticket: number, where: Pick<Where, "slot" | "directory">): string {
    const name = this.nameOf(ticket, where)
    return typeof name === "string" ? name : UNREACHABLE
  }
  /** The path of a file from the folder on. Somebody can rename both meanwhile, so the folder's own path is read twice. */
  private belowTop({ file }: Entry, { folder }: Mounted): string | number {
    const { computer } = this
    for (;;) {
      const top = computer.pathOf(folder.top)
      const path = computer.pathOf(file)
      if (typeof top === "number") return top
      if (typeof path === "number") return path
      if (computer.pathOf(folder.top) !== top) continue
      if (path === top) return ""
      const from = top === "/" ? "" : top
      return path.startsWith(`${from}/`) ? path.slice(from.length) : -ENOENT
    }
  }
}
