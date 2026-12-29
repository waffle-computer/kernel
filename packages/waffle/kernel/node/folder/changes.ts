/** Calls that change what names stand for. All of them get the directory of the name, and the computer does the rest in one step. */
import {
  EBUSY,
  EEXIST,
  EINVAL,
  EISDIR,
  ENOENT,
  ENOTDIR,
  ENOTEMPTY,
  EPERM,
  EROFS,
} from "../../abi/wire.ts"
import { makeExact } from "./attributes.ts"
import { type Computer, Type, typeOf } from "./computer.ts"
import { DOTS, type Named, nameOf } from "./last-names.ts"

/** What `mkdir` takes from its mode. */
const OF_MKDIR = 0o1777

export class Changes {
  constructor(private readonly computer: Computer) {}

  // Names that come

  mkdir(at: Named, asked: number): number {
    const refused = this.refusesNew(at)
    if (refused !== 0) return refused
    const { computer } = this
    const { over, name } = at
    const mode = asked & ~at.umask & OF_MKDIR
    const errno = computer.mkdir(over.file, nameOf(at), mode)
    if (errno !== 0) return errno
    // It is there, whatever becomes of the rest. Whoever has put something else in its place meanwhile may keep that.
    const file = computer.open(over.file, name)
    if (file < 0) return 0
    const seen = computer.look(file)
    if (typeof seen !== "number" && typeOf(seen) === Type.DIRECTORY)
      makeExact(computer, file, seen, mode)
    computer.close(file)
    return 0
  }
  symlink(at: Named, text: string): number {
    return this.refusesNew(at) || this.computer.symlink(text, at.over.file, nameOf(at))
  }
  /** A stored destination has an error of its own. Resolve the source before reporting it. */
  link(from: Named, to: Named | number): number {
    const isDirectory = this.isDirectoryAt(from)
    if (typeof isDirectory === "number") return isDirectory
    if (from.hasSlash && !isDirectory) return -ENOTDIR
    if (typeof to === "number") return to
    const errno = this.refusesNew(to)
    if (errno !== 0) return errno
    if (isDirectory) return -EPERM
    return this.computer.link(from.over.file, from.name, to.over.file, nameOf(to))
  }
  private isDirectoryAt({ over, name }: Named): boolean | number {
    if (DOTS.has(name)) return true
    const seen = this.computer.lookAt(over.file, name)
    return typeof seen === "number" ? seen : typeOf(seen) === Type.DIRECTORY
  }
  /** Nobody can make a node of the kernel there: not a FIFO, and not the name of a socket. */
  node(at: Named): number {
    const errno = this.refusesNew(at)
    if (errno !== 0) return errno
    const seen = this.computer.lookAt(at.over.file, at.name)
    if (typeof seen !== "number") return -EEXIST
    return seen === -ENOENT ? -EPERM : seen
  }
  /** Why nothing new can get this name, as far as the computer doesn't say so itself. That there is something comes first. */
  private refusesNew({ over, name, mounted, caller }: Named): number {
    if (DOTS.has(name)) return -EEXIST
    const { as, rights } = mounted
    const errno = as.readOnly ? -EROFS : rights.refusesNew(over.seen, caller)
    if (errno === 0) return 0
    const seen = this.computer.lookAt(over.file, name)
    if (typeof seen !== "number") return -EEXIST
    return seen === -ENOENT ? errno : seen
  }

  // Names that go

  rmdir(at: Named): number {
    if (DOTS.has(at.name)) return at.name === "." ? -EINVAL : -ENOTEMPTY
    return this.refusesRemoval(at) || this.computer.rmdir(at.over.file, nameOf(at))
  }
  unlink(at: Named): number {
    if (DOTS.has(at.name)) return -EISDIR
    return this.refusesRemoval(at) || this.computer.unlink(at.over.file, nameOf(at))
  }
  rename(from: Named, to: Named): number {
    if (DOTS.has(from.name) || DOTS.has(to.name)) return -EBUSY
    const errno = this.refusesRemoval(from) || this.refusesReplacing(to)
    return errno || this.computer.rename(from.over.file, nameOf(from), to.over.file, nameOf(to))
  }
  /** Why the caller can't take this name away, as far as the computer doesn't say so itself. */
  private refusesRemoval({ over, name, mounted: { as, rights }, caller }: Named): number {
    if (as.readOnly) return -EROFS
    if (rights.areComputers(caller)) return 0
    const seen = this.computer.lookAt(over.file, name)
    return typeof seen === "number" ? seen : rights.refusesRemoval(over.seen, seen, caller)
  }
  /** The same for a name that another file gets, whether there was one or not. */
  private refusesReplacing(at: Named): number {
    const errno = this.refusesRemoval(at)
    return errno === -ENOENT ? at.mounted.rights.refusesNew(at.over.seen, at.caller) : errno
  }
}
