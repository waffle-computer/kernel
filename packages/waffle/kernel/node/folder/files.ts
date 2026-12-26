/** Calls on files of the folder that a program has open. */
import {
  Access,
  EBADF,
  EINVAL,
  EISDIR,
  ENOENT,
  ENOTDIR,
  EROFS,
  FT_DIR,
  FT_UNKNOWN,
  Whence,
} from "../../abi/wire.ts"
import {
  type CombinedCalls,
  F,
  FILE_ACCESS,
  FILE_FLAGS,
  FILE_PATH_ONLY,
  type Kernel,
  type KernelFileType,
  Kind,
  P,
  Ready,
} from "../../core.ts"
import type { Seen } from "./computer.ts"
import { firstAfter, Listings, Place } from "./listing.ts"
import { placeOf, roomIn } from "./names.ts"
import type { Mounted, OpenFiles } from "./open-files.ts"
import { NO_TICKET, type Paths } from "./paths.ts"
import { describe, inodeOf, shownType } from "./stat.ts"
import type { Entry } from "./walk.ts"

/** Where Linux says that a file is that no path leads to. */
const UNREACHABLE = "(unreachable)"
/** libc takes that for "look yourself". */
const NO_INODE = 0

/** What the kernel has to know of such files, in every thread and for the page. */
export const kindFor = (kernel: Kernel, open: OpenFiles): KernelFileType => ({
  // As for all files with contents: nobody ever waits for them.
  readiness: (_, want) =>
    (want & Access.READ ? Ready.In : 0) | (want & Access.WRITE ? Ready.Out : 0),
  watch: () => {},
  closed: (file) => open.closeLater(kernel.fileWord(file, F.Aux)),
  handleOf: (file) => kernel.fileWord(file, F.Target),
})

export function addFiles(calls: CombinedCalls, paths: Paths, open: OpenFiles): void {
  const { files, kernel } = calls
  const { computer } = open
  const listings = new Listings()
  const directoryOf = (file: number): number => files.inoOf(kernel.fileWord(file, F.Target))
  const isDirectory = (file: number): boolean => kernel.fileWord(file, F.Own) === FT_DIR
  const isPathOnly = (file: number): boolean =>
    (kernel.fileWord(file, F.Flags) & FILE_PATH_ONLY) !== 0

  calls.added[Kind.FOLDER] = {
    type: FT_UNKNOWN,
    read(_, file, into) {
      if (isDirectory(file)) return -EISDIR
      let count = 0
      const end = open.move(paths.ticketOf(file), (descriptor, position) => {
        count = computer.read(descriptor, into, position)
        return count < 0 ? count : position + count
      })
      return end === undefined ? -EBADF : Math.min(end, count)
    },
    readAt(_, file, into, position) {
      if (isDirectory(file)) return -EISDIR
      calls.moves(into.length)
      const count = open.using(paths.ticketOf(file), (row) =>
        computer.read(open.fileOf(row), into, position),
      )
      return count ?? -EBADF
    },
    write: () => -EBADF,
    name(file) {
      const name = nameOf(file)
      return typeof name === "string" ? name : UNREACHABLE
    },
  }

  const statRow = calls.statRow.bind(calls)
  calls.statRow = (file, out) => {
    const ticket = paths.ticketOf(file)
    if (ticket === NO_TICKET) return statRow(file, out)
    const errno = open.withFile(ticket, ({ seen }, mounted) =>
      describe(seen, placeOf(calls, { mounted, directory: directoryOf(file) }), out),
    )
    return errno ?? -EBADF
  }
  const roomOfRow = calls.roomOfRow.bind(calls)
  calls.roomOfRow = (file, out) => {
    const ticket = paths.ticketOf(file)
    if (ticket === NO_TICKET) return roomOfRow(file, out)
    return open.using(ticket, (row) => roomIn(computer.spaceOf(open.fileOf(row)), out)) ?? -EBADF
  }
  const fdstat = calls.fdstat.bind(calls)
  calls.fdstat = (p, fd, out) => {
    const file = calls.fileOf(p, fd)
    if (paths.ticketOf(file) === NO_TICKET) return fdstat(p, fd, out)
    const flags = kernel.fileWord(file, F.Flags)
    out.type = kernel.fileWord(file, F.Own)
    out.hasPosition = true
    out.flags = flags & FILE_FLAGS
    out.access = (flags >> FILE_ACCESS) & (Access.READ | Access.WRITE)
    return 0
  }
  const seek = calls.seek.bind(calls)
  calls.seek = (p, fd, offset, whence) => {
    const file = calls.fileOf(p, fd)
    const ticket = paths.ticketOf(file)
    if (ticket === NO_TICKET) return seek(p, fd, offset, whence)
    if (isPathOnly(file)) return -EBADF
    const to = open.move(ticket, (descriptor, position) => {
      const from = baseOf(whence, position, () => computer.look(descriptor))
      if (from < 0) return from
      return Number.isSafeInteger(from + offset) && from + offset >= 0 ? from + offset : -EINVAL
    })
    return to ?? -EBADF
  }
  const list = calls.list.bind(calls)
  calls.list = (p, fd, cookie, sink) => {
    const file = calls.fileOf(p, fd)
    const ticket = paths.ticketOf(file)
    if (ticket === NO_TICKET) return list(p, fd, cookie, sink)
    if (isPathOnly(file)) return -EBADF
    if (!isDirectory(file)) return -ENOTDIR
    return open.withFile(ticket, (entry) => listIn(ticket, entry, cookie, sink)) ?? -EBADF
  }
  type Sink = Parameters<typeof list>[3]
  function listIn(ticket: number, entry: Entry, cookie: number, sink: Sink): number {
    const names = (): readonly string[] | number =>
      entry.isShut ? [] : computer.namesIn(entry.file)
    const listing = listings.of(ticket, cookie, names)
    if (typeof listing === "number") return listing
    const own = inodeOf(entry.seen)
    if (cookie < Place.SELF && !sink(".", own, FT_DIR, Place.SELF)) return 0
    if (cookie < Place.ABOVE && !sink("..", NO_INODE, FT_DIR, Place.ABOVE)) return 0
    for (let i = firstAfter(listing, cookie); i < listing.names.length; i++)
      if (!tellName(entry, listing.names[i]!, listing.places[i]!, sink)) return 0
    return 0
  }
  function tellName({ file, seen }: Entry, name: string, place: number, sink: Sink): boolean {
    const child = computer.lookAt(file, name)
    if (child === -ENOENT) return true
    // Another file system has numbers of its own, and it can be one that programs may not know of.
    if (typeof child === "number" || child.dev !== seen.dev)
      return sink(name, NO_INODE, FT_UNKNOWN, place)
    return sink(name, inodeOf(child), shownType(child), place)
  }
  const fsync = calls.fsync.bind(calls)
  calls.fsync = (p, fd) => {
    const file = calls.fileOf(p, fd)
    if (paths.ticketOf(file) === NO_TICKET) return fsync(p, fd)
    return isPathOnly(file) ? -EBADF : 0
  }
  const setTimes = calls.setTimes.bind(calls)
  calls.setTimes = (p, fd, atime, mtime) => {
    const isOurs = paths.ticketOf(calls.fileOf(p, fd)) !== NO_TICKET
    return isOurs ? -EROFS : setTimes(p, fd, atime, mtime)
  }

  const getcwd = calls.getcwd.bind(calls)
  calls.getcwd = (p) => {
    for (;;) {
      const file = kernel.proc(p.home, P.Cwd) - 1
      const ticket = paths.ticketOf(file)
      if (ticket === NO_TICKET) return getcwd(p)
      const path = workingIn(file, ticket)
      // Another thread may have left the directory meanwhile, and then the row can be somebody else's file.
      if (kernel.proc(p.home, P.Cwd) - 1 === file && paths.ticketOf(file) === ticket) return path
    }
  }
  function workingIn(file: number, ticket: number): string | number {
    const errno = open.withFile(ticket, ({ seen }) => (seen.nlink === 0n ? -ENOENT : 0))
    return errno === 0 ? nameOf(file) : (errno ?? -ENOENT)
  }
  /** The path of an open file for programs. */
  function nameOf(file: number): string | number {
    const place = files.pathOf(directoryOf(file))
    if (typeof place === "number") return place
    const below = open.withFile(paths.ticketOf(file), belowTop)
    if (typeof below === "string") return place + below
    return below ?? -ENOENT
  }
  /** The path of a file from the folder on. Somebody can rename both meanwhile, so the folder's own path is read twice. */
  function belowTop({ file }: Entry, { folder }: Mounted): string | number {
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
function baseOf(whence: number, position: number, look: () => Seen | number): number {
  if (whence === Whence.SET) return 0
  if (whence === Whence.CUR) return position
  if (whence !== Whence.END) return -EINVAL
  const seen = look()
  return typeof seen === "number" ? seen : Number(seen.size)
}
