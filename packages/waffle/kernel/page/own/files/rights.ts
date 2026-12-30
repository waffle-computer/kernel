/**
 * For whom the page changes something. A program can put a link where the page works, and it can lead to what belongs to the
 * system. So the page is root only at the place that a path says word for word. Behind a link it may do what a program may.
 *
 * All of this is for `Steps.inOneHold`, which makes the change before anybody can move the link. The answer is a user or an
 * errno, and `BLOCK` when the look has to wait.
 */
import { BLOCK } from "../../../abi/calls.ts"
import type { FileFacts, Files } from "../../../core.ts"
import { FileType, newStat, ROOT_INO, Errno as StoreErrno } from "../../../tables/files.ts"
import { USER } from "../../../tables/layout.ts"
import { above, bare, straight } from "./paths.ts"

export const ROOT = 0
/** The mode of a directory that not only its owner can change. */
const WRITABLE_BY_OTHERS = 0o022

export const isSameFile = (one: FileFacts, other: FileFacts): boolean =>
  one.volume === other.volume && one.ino === other.ino

export class Rights {
  /** The directory of the last name that was looked at, and what had the name. */
  private readonly parent = newStat()
  private readonly own = newStat()

  constructor(private readonly files: Pick<Files, "stat" | "pathOf">) {}

  /** To change these names, and not what they stand for. */
  at(names: readonly string[]): number {
    return names.map((name) => this.atName(name)).find((user) => user !== ROOT) ?? ROOT
  }
  private atName(name: string): number {
    const { files, parent } = this
    const directory = above(name)
    const errno = files.stat(ROOT_INO, directory, true, parent)
    if (errno === BLOCK) return BLOCK
    return errno === 0 && files.pathOf(parent.row) === straight(directory) ? ROOT : USER
  }
  /** To take a name away or to change its file, when it is still the name of this one. */
  toTake(name: string, file: FileFacts): number {
    const user = this.atName(name)
    const errno = user < 0 ? user : this.look(name)
    if (errno < 0) return errno
    return isSameFile(this.own, file) ? user : -StoreErrno.NOENT
  }
  /** To change the file that has this name, or to make it. */
  toChange(name: string): number {
    const user = this.atName(name)
    if (user !== ROOT) return user
    const errno = this.look(name)
    if (errno < 0) return errno === BLOCK ? BLOCK : ROOT
    return this.own.type === FileType.LINK || this.isPlanted() ? USER : ROOT
  }
  /** The same, but root only for what belongs to the system. For a new name, that is said of its directory. */
  asOwner(name: string): number {
    const user = this.toChange(name)
    if (user !== ROOT) return user
    const errno = this.look(name)
    if (errno === BLOCK) return BLOCK
    return (errno < 0 ? this.parent : this.own).uid === ROOT ? ROOT : USER
  }
  private look(name: string): number {
    return this.files.stat(ROOT_INO, bare(name), false, this.own)
  }
  /** Whether a program can have given a file of the system this second name. */
  private isPlanted(): boolean {
    const { own, parent } = this
    if (own.type === FileType.DIR || own.uid !== ROOT || own.nlink === 1) return false
    return parent.uid !== ROOT || (parent.mode & WRITABLE_BY_OTHERS) !== 0
  }
}
