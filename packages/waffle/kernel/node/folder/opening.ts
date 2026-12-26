/** `open` in the folder, and the directory that a process works in. */
import {
  Access,
  EEXIST,
  EISDIR,
  ELOOP,
  ENOENT,
  ENOTDIR,
  ENXIO,
  EROFS,
  FT_DIR,
  Open,
} from "../../abi/wire.ts"
import {
  type CombinedCalls,
  FD_CLOEXEC,
  FILE_ACCESS,
  FILE_FLAGS,
  FILE_PATH_ONLY,
} from "../../core.ts"
import { Type, typeOf } from "./computer.ts"
import { mayUse } from "./names.ts"
import type { OpenFiles } from "./open-files.ts"
import type { Found, Paths } from "./paths.ts"
import { May } from "./rights.ts"
import { handleFor, KIND, note } from "./rows.ts"
import { shownType } from "./stat.ts"

/** What a program has asked for. */
interface Order {
  readonly oflags: number
  readonly access: number
  readonly fdflags: number
  readonly fdBits: number
}
/** With `O_PATH`, only these of the other flags mean anything. */
const PATH_FLAGS = Open.PATH | Open.DIRECTORY | Open.CLOEXEC
const has = (flags: number, some: number): boolean => (flags & some) !== 0

export function addOpening(calls: CombinedCalls, paths: Paths, open: OpenFiles): void {
  const { computer } = open
  const openIn = calls.openIn.bind(calls)
  calls.openIn = (p, dir, path, follow, oflags, access, fdflags, mode, fdBits = 0) =>
    paths.through(
      p.home,
      path,
      (next) => openIn(p, dir, next, follow, oflags, access, fdflags, mode, fdBits),
      {
        // Nobody can make a file through a link that somebody else has put there.
        follow: follow && (oflags & NEW) !== NEW,
        found: (found) => opened(found, orderOf(oflags, access, fdflags, fdBits), p.home),
        missing: (errno, isLast) => {
          const isNew = has(oflags, Open.CREAT) && !has(oflags, Open.PATH)
          return errno === -ENOENT && isNew && isLast() ? -EROFS : errno
        },
      },
    )
  const enter = calls.enter.bind(calls)
  calls.enter = (slot, dir, path) =>
    paths.through(slot, path, (next) => enter(slot, dir, next), {
      follow: true,
      found: (found) => {
        const { end, directory } = found
        if (typeOf(end.seen) !== Type.DIRECTORY) return -ENOTDIR
        const errno = mayUse(computer, found, May.SEARCH)
        if (errno !== 0) return errno
        const from = (): number => computer.openAgain(end.file)
        return open.open(from, end.isShut === true, (ticket) => work(slot, directory, ticket))
      },
    })

  function opened(found: Found, order: Order, home: number): number {
    const { end, directory } = found
    const errno = refusal(found, order) || mayUse(computer, found, bitsOf(order.access))
    if (errno !== 0) return errno
    const isRead = has(order.access, Access.READ) && end.isShut !== true
    const from = (): number => (isRead ? computer.openData(end.file) : computer.openAgain(end.file))
    return open.open(from, end.isShut === true, (ticket) =>
      give(home, directory, ticket, shownType(end.seen), order),
    )
  }
  /** The process gets a descriptor for it. */
  function give(
    home: number,
    directory: number,
    ticket: number,
    type: number,
    order: Order,
  ): number {
    const { files, kernel } = calls
    files.begin()
    const handle = handleFor(calls, home, directory)
    if (handle < 0) return files.abort(handle)
    const file = kernel.newFile(KIND, handle, fileFlagsOf(order), home)
    note(calls, file, { ticket, type })
    const fdBits = order.fdBits | (has(order.oflags, Open.CLOEXEC) ? FD_CLOEXEC : 0)
    const fd = kernel.bind(home, 0, file, fdBits)
    if (fd < 0) return files.abort(fd)
    files.end()
    return fd
  }
  /** From now on the process works there. */
  function work(slot: number, directory: number, ticket: number): number {
    const { files, kernel } = calls
    files.begin()
    const handle = handleFor(calls, slot, directory)
    if (handle < 0) return files.abort(handle)
    const file = kernel.freeFile(slot)
    kernel.workIn(slot, file, handle)
    note(calls, file, { ticket, type: FT_DIR })
    return files.end()
  }
}
const NEW = Open.CREAT | Open.EXCL

function orderOf(oflags: number, access: number, fdflags: number, fdBits: number): Order {
  if (!has(oflags, Open.PATH)) return { oflags, access, fdflags, fdBits }
  return { oflags: oflags & PATH_FLAGS, access: 0, fdflags: 0, fdBits }
}
const bitsOf = (access: number): number =>
  (has(access, Access.READ) ? May.READ : 0) | (has(access, Access.WRITE) ? May.WRITE : 0)
function fileFlagsOf({ oflags, access, fdflags }: Order): number {
  const isPathOnly = has(oflags, Open.PATH) ? FILE_PATH_ONLY : 0
  return (fdflags & FILE_FLAGS) | (access << FILE_ACCESS) | isPathOnly
}
/** Why a file can't be opened so, whoever asks for it. In Linux's order. */
function refusal({ end, mounted }: Found, { oflags, access }: Order): number {
  const type = typeOf(end.seen)
  const isDirectory = type === Type.DIRECTORY
  if ((oflags & NEW) === NEW) return -EEXIST
  if (isDirectory && has(oflags, Open.CREAT)) return -EISDIR
  if (!isDirectory && has(oflags, Open.DIRECTORY)) return -ENOTDIR
  if (has(oflags, Open.PATH)) return 0
  if (type === Type.LINK) return -ELOOP
  const writes = has(access, Access.WRITE) || has(oflags, Open.TRUNC)
  if (isDirectory) return writes ? -EISDIR : 0
  // A FIFO, a socket or a device of the computer. None of them is the program's.
  if (type !== Type.FILE) return -ENXIO
  return writes && mounted.as.readOnly ? -EROFS : 0
}
