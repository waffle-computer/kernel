/**
 * For whom the page changes something, worked out here from the rows alone. The core has to say the same, see
 * `kernel/page/own/files/rights.ts` for the rule. The answer is a user or an errno.
 */
import type { FileFacts } from "../../../kernel/core/files-in-rust.ts"
import { above, bare, straight } from "../../../kernel/page/own/files/paths.ts"
import { isSameFile, ROOT } from "../../../kernel/page/own/files/rights.ts"
import { FileType, newStat, ROOT_INO, Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import { USER } from "../../../kernel/tables/layout.ts"
import type { PathRows } from "./path-rows.ts"

/** The mode of a directory that not only its owner can change. */
const WRITABLE_BY_OTHERS = 0o022

export class Rights {
  /** The directory of the last name that was looked at, and what had the name. */
  private readonly parent = newStat()
  private readonly own = newStat()

  constructor(private readonly files: PathRows["asRoot"]) {}

  /** To change these names, and not what they stand for. */
  at(names: readonly string[]): number {
    return names.map((name) => this.atName(name)).find((user) => user !== ROOT) ?? ROOT
  }
  private atName(name: string): number {
    const { files, parent } = this
    const directory = above(name)
    const errno = files.stat(ROOT_INO, directory, true, parent)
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
    if (errno < 0) return ROOT
    return this.own.type === FileType.LINK || this.isPlanted() ? USER : ROOT
  }
  /** The same, but root only for what belongs to the system. For a new name, that is said of its directory. */
  asOwner(name: string): number {
    const user = this.toChange(name)
    if (user !== ROOT) return user
    const errno = this.look(name)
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
