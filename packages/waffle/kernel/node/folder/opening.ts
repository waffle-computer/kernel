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
  FT_FILE,
  Open,
} from "../../abi/wire.ts"
import { FILE_ACCESS, FILE_FLAGS, FILE_PATH_ONLY, NONE } from "../../tables/layout.ts"
import { makeExact } from "./attributes.ts"
import { type Computer, For, Type, typeOf } from "./computer.ts"
import type { Core, Wanted, Where } from "./core.ts"
import { mayUse } from "./names.ts"
import type { Giving, OpenFiles } from "./open-files.ts"
import type { Found, Gap, Inside } from "./paths.ts"
import { May } from "./rights.ts"
import { shownType } from "./stat.ts"
import type { Opened } from "./table.ts"
import type { Entry } from "./walk.ts"
import { flagsFor } from "./written.ts"

/** What a program has asked for. */
export interface Order {
  readonly oflags: number
  readonly access: number
  readonly fdflags: number
  /** Of a new file, before the process's mask takes anything from it. */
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

/** How paths go on for calls that open what they lead to. */
export class Opening {
  constructor(
    private readonly open: OpenFiles,
    private readonly core: Core,
  ) {}
  private get computer(): Computer {
    return this.open.computer
  }

  /** For `open`. */
  file(asked: Order, follow: boolean): Inside<number> {
    const order = orderOf(asked)
    const { oflags } = order
    return {
      // Nobody can make a file through a link that somebody else has put there.
      follow: follow && (oflags & NEW) !== NEW,
      found: (found) => this.opened(found, order),
      absent: (gap) => (has(oflags, Open.CREAT) ? this.made(gap, order) : -ENOENT),
    }
  }
  /** For `chdir`. */
  readonly directory: Inside<number> = {
    follow: true,
    found: (found) => {
      if (typeOf(found.end.seen) !== Type.DIRECTORY) return -ENOTDIR
      return mayUse(this.computer, found, May.SEARCH) || this.workIn(found, found.end)
    },
  }
  /** The process of this call works in `end` from now on. */
  workIn(where: Where, { file, seen, isShut }: Entry): number {
    const from = (): number => this.computer.openAgain(file)
    return this.open.open(from, seen, (ticket) => this.core.workIn(where, ticket), isShut)
  }

  private opened(found: Found, order: Order): number {
    const { computer } = this
    const { end, mounted } = found
    const errno = refusal(end, mounted.as.readOnly, order) || mayUse(computer, found, bitsOf(order))
    if (errno !== 0) return errno
    const { access, fdflags, oflags } = order
    const isEmptied = has(oflags, Open.TRUNC)
    const isNameOnly = end.isShut === true || (access === 0 && !isEmptied)
    return this.open.openFor({
      ...this.given(found, shownType(end.seen), order),
      open() {
        const file = isNameOnly
          ? computer.openAgain(end.file)
          : computer.openData(end.file, flagsFor(access, fdflags) | (isEmptied ? For.EMPTYING : 0))
        return file < 0 ? file : { ...end, file, isAppending: isAppending(fdflags) }
      },
    })
  }
  /** Makes a file that is not there, and opens it. The one who makes it may use it as he has asked, whatever its mode says. */
  private made(gap: Gap, order: Order): number {
    const { computer } = this
    const { over, name, hasSlash, mounted, caller, umask } = gap
    if (hasSlash) return -EISDIR
    if (mounted.as.readOnly) return -EROFS
    const errno = mounted.rights.refusesNew(over.seen, caller)
    if (errno !== 0) return errno
    const { access, fdflags } = order
    const mode = order.mode & ~umask & OF_NEW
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
    return this.open.openFor({ ...this.given(gap, FT_FILE, order), open: create })
  }
  /** How the process gets a descriptor for a file that is about to be opened. */
  private given(where: Where, type: number, order: Order): Omit<Giving, "open"> {
    const { core } = this
    const { slot } = where
    const closesWithExec = has(order.oflags, Open.CLOEXEC)
    const wanted: Wanted = { type, flags: fileFlagsOf(order), closesWithExec }
    let file = NONE
    return {
      give(ticket) {
        const reserved = core.reserve(where, ticket, wanted)
        if (typeof reserved === "number") return reserved
        file = reserved.file
        return reserved.fd
      },
      isOpen: (ticket, number) => core.opened(slot, file, ticket, number),
      takeBack: (fd, ticket) => core.takeBack(slot, fd, ticket),
    }
  }
}
/**
 * Opens a file with `once`, which says `EEXIST` when there was none and somebody has made it before this call could. Then it is looked
 * for again, unless the program wants to hear that.
 */
export function openOften<Result>(
  { oflags }: Pick<Order, "oflags">,
  once: () => Result | number,
): Result | number {
  let result = once()
  if (has(oflags, Open.EXCL)) return result
  for (let tries = 1; result === -EEXIST && tries < TRIES; tries++) result = once()
  return result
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
