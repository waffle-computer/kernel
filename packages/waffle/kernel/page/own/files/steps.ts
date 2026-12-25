/**
 * How the page works on the file store. It may not sleep, so each step is one that can be done again from its start when the
 * lock was taken or the disk has to bring something. That is why no step opens something and then goes on: done again, it
 * would open it a second time, and nobody would know the first one any more. Open, use and close are steps of their own.
 */
import { type ErrnoCode, Errno, isVfsErrnoError, VfsErrnoError } from "../../../../vfs/errno.ts"
import { BLOCK } from "../../../abi/calls.ts"
import {
  FileType,
  newStat,
  OpenFlag,
  ROOT_INO,
  StoreErrno,
  type StoreStat,
  USER,
} from "../../../core.ts"
import type { PageFiles } from "../../page-files.ts"
import { canceled } from "../last-calls.ts"
import { fromStore } from "./paths.ts"
import { Rights, ROOT } from "./rights.ts"

const FAILURES: ReadonlyMap<number, readonly [ErrnoCode, string]> = new Map([
  [StoreErrno.ACCES, [Errno.EACCES, "Permission denied"]],
  [StoreErrno.AGAIN, [Errno.EAGAIN, "The file is not as expected"]],
  [StoreErrno.BADF, [Errno.EBADF, "Not an open file"]],
  [StoreErrno.BUSY, [Errno.EBUSY, "In use by the system"]],
  [StoreErrno.EXIST, [Errno.EEXIST, "File exists"]],
  [StoreErrno.FBIG, [Errno.EFBIG, "File too large"]],
  [StoreErrno.INVAL, [Errno.EINVAL, "Invalid argument"]],
  [StoreErrno.IO, [Errno.EIO, "The disk failed"]],
  [StoreErrno.ISDIR, [Errno.EISDIR, "Is a directory"]],
  [StoreErrno.LOOP, [Errno.ELOOP, "Too many symbolic links"]],
  [StoreErrno.NAMETOOLONG, [Errno.ENAMETOOLONG, "File name too long"]],
  [StoreErrno.NFILE, [Errno.ENFILE, "Too many open files in the system"]],
  [StoreErrno.NOENT, [Errno.ENOENT, "No such file or directory"]],
  [StoreErrno.NOMEM, [Errno.ENOMEM, "Out of memory"]],
  [StoreErrno.NOSPC, [Errno.ENOSPC, "No space left"]],
  [StoreErrno.NOSYS, [Errno.ENOSYS, "Not supported here"]],
  [StoreErrno.NOTDIR, [Errno.ENOTDIR, "Not a directory"]],
  [StoreErrno.NOTEMPTY, [Errno.ENOTEMPTY, "Directory not empty"]],
  [StoreErrno.NOTSUP, [Errno.ENOTSUP, "Not supported"]],
  [StoreErrno.PERM, [Errno.EPERM, "Operation not permitted"]],
  [StoreErrno.XDEV, [Errno.EXDEV, "On another file system"]],
] as const)
/** The error of the page for one of the store. `name` is the path as the store has it. */
export function failure(errno: number, name: string): VfsErrnoError {
  const [code, words] = FAILURES.get(errno) ?? [Errno.EIO, `Unknown error ${errno} of the store`]
  return new VfsErrnoError(code, `${words}: ${fromStore(name)}`)
}
/** What a step has answered, unless that is an errno. */
export function must(result: number, name: string): number {
  if (result < 0) throw failure(-result, name)
  return result
}
export const isErrno = (error: unknown, ...codes: readonly number[]): error is VfsErrnoError =>
  isVfsErrnoError(error) && codes.includes(error.errno)
/** Nothing instead of "there is no such file". */
export async function orMissing<T>(work: Promise<T>): Promise<T | undefined> {
  try {
    return await work
  } catch (error) {
    if (isErrno(error, Errno.ENOENT)) return undefined
    throw error
  }
}

/** A file or directory, and where it leads when it is a link. */
export interface Found {
  readonly stat: StoreStat
  readonly target?: string
}

export class Steps {
  private readonly running = new Set<Promise<unknown>>()
  /** Calls that only wait for the disk. */
  private readonly saving = new Set<Promise<unknown>>()
  private isOver = false

  readonly rights: Rights

  constructor(readonly files: PageFiles) {
    this.rights = new Rights(files)
  }

  /** A call of the page, which the end of the runtime waits for. */
  async admit<T>(call: () => Promise<T>, running = this.running): Promise<T> {
    if (this.isOver) throw canceled()
    const work = call()
    running.add(work)
    try {
      return await work
    } finally {
      running.delete(work)
    }
  }
  /** The same for a call that changes nothing and only waits for the disk, which can take long. `settled` doesn't wait for it. */
  admitSaving<T>(call: () => Promise<T>): Promise<T> {
    return this.admit(call, this.saving)
  }
  /** Settled when the calls so far are done with the files. None of them waits for a program or for a function of the app. */
  async settled(): Promise<void> {
    await Promise.allSettled(this.running)
  }
  /** No more calls from here on. Settled when none runs any more, so none has a file open. `LastCalls` ends those that take too long. */
  async end(): Promise<void> {
    this.isOver = true
    const { running, saving } = this
    while (running.size + saving.size > 0)
      await Promise.allSettled(Array.from(running).concat(Array.from(saving)))
  }

  /** What `work` answers, once it need not wait. Below zero that is an errno of the store. */
  attempt(work: () => number, user = ROOT): Promise<number> {
    const { files } = this
    return files.patient(() => {
      files.actFor(user, user)
      return work()
    })
  }
  /** The same, but an errno is thrown. `name` says what it was about. */
  async step(name: string, work: () => number, user = ROOT): Promise<number> {
    return must(await this.attempt(work, user), name)
  }

  /**
   * Looks and then changes something, all in one hold of the lock, so nobody can come between. `look` answers whom `change`
   * acts for, or an errno when there is nothing to do. `change` finds that this Worker has the lock already.
   */
  inOneHold(look: () => number, change: () => number): Promise<number> {
    const { files } = this
    return this.attempt(() => {
      files.begin()
      try {
        const user = look()
        // A long lookup takes the lock for itself, and gives it back at its end.
        if (!files.lock.held()) return BLOCK
        if (user < 0) return user
        files.actFor(user, user)
        return change()
      } finally {
        if (files.lock.held()) files.abort(0)
      }
    })
  }

  /** Changes names, and not what they stand for. */
  changeNames(names: readonly string[], change: () => number): Promise<number> {
    return this.inOneHold(() => this.rights.at(names), change)
  }
  /** Changes the file that has this name. */
  changeFile(name: string, change: () => number): Promise<number> {
    return this.inOneHold(() => this.rights.toChange(name), change)
  }
  /**
   * Acts as the programs' user, so modes count. Only what belongs to the system is the page's all the same, as it is its
   * owner. For a new name, that is said of its directory.
   */
  async asOwner(name: string, work: () => number): Promise<number> {
    const result = await this.attempt(work, USER)
    if (result >= 0) return result
    if (result !== -StoreErrno.ACCES) throw failure(-result, name)
    return must(await this.inOneHold(() => this.rights.asOwner(name), work), name)
  }
  /** What root has made for the page belongs to the programs' user from now on, if it still has this name. */
  async giveAway(name: string, made: StoreStat): Promise<void> {
    const chown = (): number => this.files.chown(ROOT_INO, name, USER, USER)
    must(await this.inOneHold(() => this.rights.toTake(name, made), chown), name)
  }

  async statOpen(handle: number, name: string): Promise<StoreStat> {
    const stat = newStat()
    await this.step(name, () => this.files.fstat(handle, stat))
    return stat
  }
  /** Nothing when there is no such file. */
  async look(name: string, follow: boolean): Promise<StoreStat | undefined> {
    return (await this.find(ROOT_INO, name, follow))?.stat
  }
  async find(from: number, name: string, follow: boolean): Promise<Found | undefined> {
    const { files } = this
    const stat = newStat()
    let target = ""
    const errno = await this.attempt(() => {
      const missing = files.stat(from, name, follow, stat)
      if (missing < 0 || stat.type !== FileType.LINK) return missing
      const text = files.readlink(from, name)
      if (typeof text === "number") return text
      target = text
      return 0
    })
    if (errno === -StoreErrno.NOENT) return undefined
    if (errno < 0) throw failure(-errno, name)
    return stat.type === FileType.LINK ? { stat, target: fromStore(target) } : { stat }
  }

  /** Uses an open file, and closes it, whatever `use` does. */
  async using<T>(handle: number, name: string, use: (handle: number) => Promise<T>): Promise<T> {
    try {
      return await use(handle)
    } finally {
      await this.step(name, () => this.files.close(handle))
    }
  }
  /**
   * The same for a directory. It stays the one that it is, also when it gets another name meanwhile, so what is in it is found
   * from there on and not with a path.
   */
  async usingDirectory<T>(
    from: number,
    name: string,
    use: (handle: number) => Promise<T>,
    follow = false,
  ): Promise<T> {
    const flags = OpenFlag.DIRECTORY | (follow ? 0 : OpenFlag.NOFOLLOW)
    const handle = await this.step(name, () => this.files.open(from, name, flags, 0))
    return this.using(handle, name, use)
  }
}
