/**
 * How the page works on the file store. It may not sleep, so each step is one that can be done again from its start when the
 * lock was taken or the disk has to bring something. That is why no step opens something and then goes on: done again, it
 * would open it a second time, and nobody would know the first one any more. Open, use and close are steps of their own.
 */
import { inTypeScript as comparison } from "../files-in-typescript.ts"
import { type ErrnoCode, Errno, isVfsErrnoError, VfsErrnoError } from "../../../../vfs/errno.ts"
import { BLOCK } from "../../../abi/calls.ts"
import {
  ActsAs,
  type FileFacts,
  type PageFilesInRust,
  type Refused,
  type SaidBeside,
} from "../../../core.ts"
import { Errno as KernelErrno, USER } from "../../../tables/layout.ts"
import {
  FileType,
  newStat,
  OpenFlag,
  OUTSIDE,
  ROOT_INO,
  Errno as StoreErrno,
  type Stat as StoreStat,
  Time,
} from "../../../tables/files.ts"
import { Answer } from "../../../core/shared-numbers.ts"
import { mustHaveVolume } from "../../loss.ts"
import type { PageFiles } from "../../page-files.ts"
import { canceled } from "../last-calls.ts"
import { fromStore } from "./paths.ts"
import { isSameFile, Rights, ROOT } from "./rights.ts"
import { hasVolumes } from "./volumes.ts"

type Failure = readonly [ErrnoCode, string]
const IN_FOLDER: Failure = [
  Errno.ENOTSUP,
  "In a folder of the computer, which only programs can use",
]
const FAILURES: ReadonlyMap<number, Failure> = new Map<number, Failure>([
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
  [KernelErrno.MFILE, [Errno.EMFILE, "The page has too many open files"]],
  [StoreErrno.NAMETOOLONG, [Errno.ENAMETOOLONG, "File name too long"]],
  [StoreErrno.NFILE, [Errno.ENFILE, "Too many open files in the system"]],
  [StoreErrno.NOENT, [Errno.ENOENT, "No such file or directory"]],
  [StoreErrno.NOMEM, [Errno.ENOMEM, "Out of memory"]],
  [StoreErrno.NOSPC, [Errno.ENOSPC, "No space left"]],
  [StoreErrno.NOSYS, [Errno.ENOSYS, "Not supported here"]],
  [StoreErrno.NOTDIR, [Errno.ENOTDIR, "Not a directory"]],
  [StoreErrno.NOTEMPTY, [Errno.ENOTEMPTY, "Directory not empty"]],
  [StoreErrno.NOTSUP, [Errno.ENOTSUP, "Not supported"]],
  // A FIFO, a socket, or a device that isn't there. The page never waits for the other end of a FIFO.
  [StoreErrno.NXIO, [Errno.ENXIO, "Not a file with contents"]],
  [StoreErrno.PERM, [Errno.EPERM, "Operation not permitted"]],
  [StoreErrno.XDEV, [Errno.EXDEV, "On another file system"]],
  // No page can have such a folder, and in Node and Bun only programs get into it so far. The core in Rust has a number of its own
  // for it, which comes when the page asks what is at a path.
  [-OUTSIDE, IN_FOLDER],
  [-Answer.OUTSIDE, IN_FOLDER],
])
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
  readonly stat: FileFacts
  readonly target?: string
}
/** The same with what stands for contents that are not in the store. */
export interface FoundWhole extends Found {
  readonly stat: StoreStat
}

/** An open file, and what it was when somebody looked at it. */
export interface Unchanged {
  readonly handle: number
  readonly seen: StoreStat
}
/** Whether it is the same file with the same contents. No other change of a volume has the same time. */
export const isSame = (one: StoreStat, other: StoreStat): boolean =>
  isSameFile(one, other) &&
  one.size === other.size &&
  one.times[Time.CONTENTS] === other.times[Time.CONTENTS] &&
  one.times[Time.CONTENTS + 1] === other.times[Time.CONTENTS + 1]

/** Somebody who changes the way to a file all the time cannot keep the page busy forever. */
const TRIES = 100

/** The same as one call in Rust, which looks for whom it acts. `undefined` when it can't be made, see `PageCore.sure`. */
export type InRust = (files: PageFilesInRust, acts: ActsAs) => number | undefined

export class Steps {
  private readonly running = new Set<Promise<unknown>>()
  /** Calls that only wait for the disk. */
  private readonly saving = new Set<Promise<unknown>>()
  private isOver = false

  private comparisonRights: Rights | undefined

  get rights(): Rights {
    return (this.comparisonRights ??= new Rights(comparison(this.files)))
  }

  constructor(
    readonly files: PageFiles,
    /** A cancelled start must stop retrying its mount operations, whichever core was chosen. */
    private readonly signal?: AbortSignal,
  ) {}

  /** A file call of the page. When the volume is lost by its end, that is its answer, whatever it has found or done. */
  admit<T>(call: () => Promise<T>, running = this.running): Promise<T> {
    return this.run(async () => {
      mustHaveVolume(this.files)
      try {
        return await call()
      } finally {
        mustHaveVolume(this.files)
      }
    }, running)
  }
  /** What the end of the runtime waits for. */
  async run<T>(call: () => Promise<T>, running = this.running): Promise<T> {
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
  attempt(work: () => number): Promise<number>
  attempt(work: () => number, user: number | undefined, inRust: InRust | undefined): Promise<number>
  attempt(work: () => number, user = ROOT, inRust?: InRust): Promise<number> {
    const { files } = this
    const acts = user === ROOT ? ActsAs.Itself : ActsAs.User
    return this.either(acts, inRust, () => {
      if (!files.inRust) files.actFor(user, user)
      return work()
    })
  }
  /** As the one of the files, for what the core in Rust makes in several steps. */
  patient(work: () => number): Promise<number> {
    return this.attempt(work)
  }
  /** Throws what that core can't make. */
  async made(making: Promise<Refused | undefined>): Promise<void> {
    const refused = await making
    if (refused) throw failure(-refused.errno, refused.path)
  }
  private either(
    acts: ActsAs,
    inRust: InRust | undefined,
    inTypeScript: () => number,
  ): Promise<number> {
    const { inRust: rust } = this.files
    if (!inRust || !rust) return this.schedule(inTypeScript)
    return this.schedule(() => rust.sure(inRust(rust, acts)))
  }
  /** Check cancellation on every retry, after selecting the operation. */
  private schedule(work: () => number): Promise<number> {
    const { signal, files } = this
    if (!signal) return files.patient(work)
    return files.patient(() => {
      signal.throwIfAborted()
      return work()
    })
  }
  /** The same, but an errno is thrown. `name` says what it was about. */
  async step(name: string, work: () => number, user = ROOT, inRust?: InRust): Promise<number> {
    return must(await this.attempt(work, user, inRust), name)
  }

  /**
   * Looks and then changes something, all in one hold of the lock, so nobody can come between. `look` answers whom `change`
   * acts for, or an errno when there is nothing to do. `change` finds that this Worker has the lock already.
   */
  inOneHold(look: () => number, change: () => number): Promise<number> {
    return this.attempt(() => this.hold(look, change))
  }
  /**
   * The same in the core that the system has. Each call of Rust is a hold of its own. So the one that makes the change looks once
   * more, and answers `EAGAIN` when it finds something else than the page has seen. Then the page looks anew.
   */
  async lookAndChange(
    look: () => number,
    change: () => number,
    inRust: (files: PageFilesInRust) => number | undefined,
  ): Promise<number> {
    const { files } = this
    const { inRust: rust } = files
    if (!rust) return this.inOneHold(look, change)
    const step = (): number => {
      const user = look()
      return user < 0 ? user : rust.sure(inRust(rust))
    }
    let result = await this.schedule(step)
    for (let tries = 1; result === -StoreErrno.AGAIN && tries < TRIES; tries++)
      result = await this.schedule(step)
    return result
  }
  private hold(look: () => number, change: () => number): number {
    const files = comparison(this.files)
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
  }
  /** The same, or in Rust when that has the call. */
  private changeAs(
    acts: ActsAs,
    look: () => number,
    change: () => number,
    inRust: InRust,
  ): Promise<number> {
    return this.either(acts, inRust, () => {
      comparison(this.files).actFor(ROOT, ROOT)
      return this.hold(look, change)
    })
  }

  /** Changes names, and not what they stand for. */
  changeNames(names: readonly string[], change: () => number, inRust: InRust): Promise<number> {
    return this.changeAs(ActsAs.Name, () => this.rights.at(names), change, inRust)
  }
  /** Changes a name while it is the one of this directory. `AGAIN` when it is another one's by now, and `NOENT` only when it is nobody's. */
  changeNameOf(
    name: string,
    directory: FileFacts,
    change: () => number,
    inRust: (files: PageFilesInRust, beside: SaidBeside) => number | undefined,
  ): Promise<number> {
    const now = newStat()
    const look = (): number => {
      const user = this.rights.at([name])
      const errno = user < 0 ? user : comparison(this.files).stat(ROOT_INO, name, false, now)
      if (errno < 0) return errno
      return isSameFile(now, directory) ? user : -StoreErrno.AGAIN
    }
    return this.changeAs(ActsAs.Name, look, change, (rust, acts) =>
      inRust(rust, { acts, expected: directory }),
    )
  }
  /** Changes the file that has this name. */
  changeFile(name: string, change: () => number, inRust: InRust): Promise<number> {
    return this.changeAs(ActsAs.File, () => this.rights.toChange(name), change, inRust)
  }
  /** Changes an open file while it still is as somebody saw it. */
  changeOpen(unchanged: Unchanged, change: () => number, inRust: InRust): Promise<number> {
    return this.changeAs(ActsAs.Itself, () => this.isStill(unchanged), change, inRust)
  }
  /**
   * 0, or `BUSY` when a volume is mounted in this open directory. Whoever empties directories asks it of each one that it has opened,
   * before anything in there goes. What the name was before says nothing: it can lead to another directory or into a new volume by now.
   */
  mayEmpty(handle: number): Promise<number> {
    const { files } = this
    const look = (): number => (hasVolumes(files, files.inoOf(handle)) ? -StoreErrno.BUSY : ROOT)
    return this.changeAs(
      ActsAs.Itself,
      look,
      () => 0,
      (rust) => rust.mayEmpty(handle),
    )
  }
  /** Takes a name away when it is still the one of this file, and with `unchanged` only if that still has these contents. */
  takeAway(name: string, file: FileFacts, unchanged?: Unchanged): Promise<number> {
    const look = (): number => {
      const errno = unchanged ? this.isStill(unchanged) : ROOT
      return errno < 0 ? errno : this.rights.toTake(name, file)
    }
    return this.changeAs(
      ActsAs.Name,
      look,
      () => comparison(this.files).unlink(ROOT_INO, name),
      (rust, acts) => rust.unlink(name, { acts, expected: file, unchanged: unchanged?.seen }),
    )
  }
  /** For one hold of the lock: `ROOT`, or an errno when an open file is no longer as it was `seen`. */
  isStill({ handle, seen }: Unchanged): number {
    const now = newStat()
    const errno = this.files.fstat(handle, now)
    if (errno < 0) return errno
    return isSame(seen, now) ? ROOT : -StoreErrno.AGAIN
  }
  /**
   * Acts as the programs' user, so modes count. Only what belongs to the system is the page's all the same, as it is its
   * owner. For a new name, that is said of its directory.
   */
  async asOwner(name: string, work: () => number, inRust: InRust): Promise<number> {
    const result = await this.attempt(work, USER, inRust)
    if (result >= 0) return result
    if (result !== -StoreErrno.ACCES) throw failure(-result, name)
    const look = (): number => this.rights.asOwner(name)
    return must(await this.changeAs(ActsAs.Owned, look, work, inRust), name)
  }
  /** What root has made for the page belongs to the programs' user from now on, if it still has this name. Rust makes it for that one. */
  async giveAway(name: string, made: FileFacts): Promise<void> {
    const { files } = this
    if (files.inRust) return
    const chown = (): number => files.chown(ROOT_INO, name, USER, USER)
    must(await this.inOneHold(() => this.rights.toTake(name, made), chown), name)
  }

  async statOpen(handle: number, name: string): Promise<StoreStat> {
    const stat = newStat()
    await this.step(name, () => this.files.fstat(handle, stat))
    return stat
  }
  /** Nothing when there is no such file. */
  async look(name: string, follow: boolean): Promise<FileFacts | undefined> {
    return (await this.find(ROOT_INO, name, follow))?.stat
  }
  find(from: number, name: string, follow: boolean): Promise<Found | undefined> {
    return this.findBy(name, { from, isFollowed: follow, isWhole: false })
  }
  findWhole(from: number, name: string, follow: boolean): Promise<FoundWhole | undefined> {
    return this.findBy(name, { from, isFollowed: follow, isWhole: true })
  }
  private async findBy(
    name: string,
    how: Parameters<PageFilesInRust["find"]>[1],
  ): Promise<FoundWhole | undefined> {
    let stat = newStat()
    let target = ""
    const inTypeScript = (): number => {
      const files = comparison(this.files)
      const { from, isFollowed } = how
      const missing = files.stat(from, name, isFollowed, stat)
      if (missing < 0 || stat.type !== FileType.LINK) return missing
      const text = files.readlink(from, name)
      if (typeof text === "number") return text
      target = text
      return 0
    }
    const inRust: InRust = (rust) => {
      const seen = rust.find(name, how)
      if (typeof seen !== "object") return seen
      ;({ stat, text: target } = seen)
      return 0
    }
    const errno = await this.attempt(inTypeScript, ROOT, inRust)
    if (errno === -StoreErrno.NOENT) return undefined
    if (errno < 0) throw failure(-errno, name)
    return stat.type === FileType.LINK ? { stat, target: fromStore(target) } : { stat }
  }

  /**
   * How to open a file from the root in both versions, for `asOwner` and the like. `using` closes it again. `made` hears whether
   * the file is new.
   */
  opens(
    name: string,
    flags: number,
    mode = 0,
    made: (isNew: boolean) => void = () => {},
  ): readonly [work: () => number, inRust: InRust] {
    const inTypeScript = (): number => {
      const files = comparison(this.files)
      const handle = files.open(ROOT_INO, name, flags, mode)
      made(files.created)
      return handle
    }
    const inRust: InRust = (rust, acts) => {
      const handle = rust.open(name, flags, mode, { acts })
      made(rust.hasMade)
      return handle
    }
    return [inTypeScript, inRust]
  }
  /** Uses an open file, and closes it, whatever `use` does. */
  async using<T>(handle: number, name: string, use: (handle: number) => Promise<T>): Promise<T> {
    try {
      return await use(handle)
    } finally {
      // Whoever has opened it closes it.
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
    const flags = OpenFlag.READ | OpenFlag.DIRECTORY | (follow ? 0 : OpenFlag.NOFOLLOW)
    const work = (): number => comparison(this.files).open(from, name, flags, 0)
    const inRust: InRust = (rust, acts) => rust.open(name, flags, 0, { acts, from })
    return this.using(await this.step(name, work, ROOT, inRust), name, use)
  }
}
