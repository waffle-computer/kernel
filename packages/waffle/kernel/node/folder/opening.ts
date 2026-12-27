/** `open` in the folder, and the directory that a process works in. */
import {
  Access,
  EEXIST,
  EISDIR,
  ELOOP,
  ENOTDIR,
  ENXIO,
  EROFS,
  ENOENT,
  FdFlag,
  FT_DIR,
  FT_FILE,
  Open,
} from "../../abi/wire.ts"
import {
  type CombinedCalls,
  FD_CLOEXEC,
  FILE_ACCESS,
  FILE_FLAGS,
  FILE_PATH_ONLY,
  NONE,
  P,
} from "../../core.ts"
import { makeExact } from "./attributes.ts"
import { For, Type, typeOf } from "./computer.ts"
import { mayUse } from "./names.ts"
import type { Giving, OpenFiles } from "./open-files.ts"
import type { Found, Gap, Paths } from "./paths.ts"
import { May } from "./rights.ts"
import { handleFor, KIND, note, noteNumber } from "./rows.ts"
import { shownType } from "./stat.ts"
import type { Opened } from "./table.ts"
import type { Entry } from "./walk.ts"
import { flagsFor } from "./written.ts"

/** What a program has asked for. */
interface Order {
  readonly oflags: number
  readonly access: number
  readonly fdflags: number
  readonly fdBits: number
  /** Of a new file. */
  readonly mode: number
}
/** With `O_PATH`, only these of the other flags mean anything. */
const PATH_FLAGS = Open.PATH | Open.DIRECTORY | Open.CLOEXEC
const NEW = Open.CREAT | Open.EXCL
/** What a new file takes from its mode. */
const OF_NEW = 0o777
/** So often a file is looked for that somebody else makes and takes away again and again. */
const TRIES = 100
const has = (flags: number, some: number): boolean => (flags & some) !== 0

export function addOpening(calls: CombinedCalls, paths: Paths, open: OpenFiles): void {
  const { computer } = open
  const openIn = calls.openIn.bind(calls)
  calls.openIn = (p, dir, path, follow, oflags, access, fdflags, mode, fdBits = 0) => {
    const isNew = has(oflags, Open.CREAT) && !has(oflags, Open.PATH)
    const order = (): Order => {
      const exact = mode & ~calls.kernel.proc(p.home, P.Umask) & OF_NEW
      return orderOf({ oflags, access, fdflags, fdBits, mode: exact })
    }
    const once = (): number =>
      paths.through(
        p.home,
        path,
        (next) => openIn(p, dir, next, follow, oflags, access, fdflags, mode, fdBits),
        {
          // Nobody can make a file through a link that somebody else has put there.
          follow: follow && (oflags & NEW) !== NEW,
          found: (found) => opened(found, order(), p.home),
          absent: (gap) => (isNew ? made(gap, order(), p.home) : -ENOENT),
        },
      )
    if (!isNew || has(oflags, Open.EXCL)) return once()
    // There was nothing, and when the file should be made there was. So it is looked for again.
    let result = once()
    for (let tries = 1; result === -EEXIST && tries < TRIES; tries++) result = once()
    return result
  }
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
        const to = (ticket: number, number: number): number => work(slot, directory, ticket, number)
        return open.open(from, end.seen, to, end.isShut)
      },
    })

  function opened({ end, mounted, caller, directory }: Found, order: Order, home: number): number {
    const errno =
      refusal(end, mounted.as.readOnly, order) ||
      mayUse(computer, { end, mounted, caller }, bitsOf(order))
    if (errno !== 0) return errno
    const { access, fdflags, oflags } = order
    const isEmptied = has(oflags, Open.TRUNC)
    const isNameOnly = end.isShut === true || (access === 0 && !isEmptied)
    return open.openFor({
      ...given(home, directory, shownType(end.seen), order),
      open() {
        const file = isNameOnly
          ? computer.openAgain(end.file)
          : computer.openData(end.file, flagsFor(access, fdflags) | (isEmptied ? For.EMPTYING : 0))
        return file < 0 ? file : { ...end, file, isAppending: isAppending(fdflags) }
      },
    })
  }
  /** Makes a file that is not there, and opens it. The one who makes it may use it as he has asked, whatever its mode says. */
  function made(gap: Gap, order: Order, home: number): number {
    const { over, name, hasSlash, mounted, caller, directory } = gap
    if (hasSlash) return -EISDIR
    if (mounted.as.readOnly) return -EROFS
    const errno = mounted.rights.refusesNew(over.seen, caller)
    if (errno !== 0) return errno
    const { access, fdflags, mode } = order
    function create(): Opened | number {
      const file = computer.create(over.file, name, flagsFor(access, fdflags), mode)
      if (file < 0) return file
      const seen = computer.look(file)
      if (typeof seen === "number") {
        computer.close(file)
        return seen
      }
      makeExact(computer, file, seen, mode)
      return { file, seen, isShut: false, isAppending: isAppending(fdflags) }
    }
    return open.openFor({ ...given(home, directory, FT_FILE, order), open: create })
  }
  /** How the process gets a descriptor for a file that is about to be opened. */
  function given(
    home: number,
    directory: number,
    type: number,
    order: Order,
  ): Omit<Giving, "open"> {
    const { files, kernel } = calls
    let file = NONE
    return {
      give(ticket) {
        files.begin()
        const handle = handleFor(calls, home, directory)
        if (handle < 0) return files.abort(handle)
        file = kernel.newFile(KIND, handle, fileFlagsOf(order), home)
        note(calls, file, { ticket, type })
        const fdBits = order.fdBits | (has(order.oflags, Open.CLOEXEC) ? FD_CLOEXEC : 0)
        const fd = kernel.bind(home, 0, file, fdBits)
        if (fd < 0) return files.abort(fd)
        files.end()
        return fd
      },
      isOpen: (ticket, number) => noteNumber(calls, file, ticket, number),
      takeBack: (fd, ticket) => takeBack(home, fd, ticket),
    }
  }
  /** The file was not opened after all. Another thread can have closed the descriptor already, and have something else there. */
  function takeBack(home: number, fd: number, ticket: number): void {
    const { kernel } = calls
    if (paths.ticketOf(kernel.file(home, fd)) === ticket) kernel.close(home, fd)
  }
  /** From now on the process works there. */
  function work(slot: number, directory: number, ticket: number, number: number): number {
    const { files, kernel } = calls
    files.begin()
    const handle = handleFor(calls, slot, directory)
    if (handle < 0) return files.abort(handle)
    const file = kernel.freeFile(slot)
    kernel.workIn(slot, file, handle)
    note(calls, file, { ticket, type: FT_DIR, number })
    return files.end()
  }
}
const isAppending = (fdflags: number): boolean => has(fdflags, FdFlag.APPEND)

function orderOf(order: Order): Order {
  if (!has(order.oflags, Open.PATH)) return order
  return { ...order, oflags: order.oflags & PATH_FLAGS, access: 0, fdflags: 0 }
}
/** Whoever empties a file writes to it, also when he only wants to read it then. */
function bitsOf({ access, oflags }: Order): number {
  const writes = has(access, Access.WRITE) || has(oflags, Open.TRUNC)
  return (has(access, Access.READ) ? May.READ : 0) | (writes ? May.WRITE : 0)
}
function fileFlagsOf({ oflags, access, fdflags }: Order): number {
  const isPathOnly = has(oflags, Open.PATH) ? FILE_PATH_ONLY : 0
  return (fdflags & FILE_FLAGS) | (access << FILE_ACCESS) | isPathOnly
}
/** Why a file can't be opened so, whoever asks for it. In Linux's order. */
function refusal(end: Entry, isReadOnly: boolean, { oflags, access }: Order): number {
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
  return writes && isReadOnly ? -EROFS : 0
}
