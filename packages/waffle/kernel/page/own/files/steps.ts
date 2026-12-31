/**
 * How the page works on the file store. It may not sleep, so each step is one that can be done again from its start when the
 * lock was taken or the disk has to bring something. That is why no step opens something and then goes on: done again, it
 * would open it a second time, and nobody would know the first one any more. Open, use and close are steps of their own.
 */
import { type ErrnoCode, Errno, isVfsErrnoError, VfsErrnoError } from "../../../../vfs/errno.ts"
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
import { isSameFile, ROOT } from "./rights.ts"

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
  // No page can have such a folder, and in Node and Bun only programs get into it so far. The core has a number of its own for it,
  // which comes when the page asks what is at a path.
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

/** Whether it is the same file with the same contents. No other change of a volume has the same time. */
export const isSame = (one: StoreStat, other: StoreStat): boolean =>
  isSameFile(one, other) &&
  one.size === other.size &&
  one.times[Time.CONTENTS] === other.times[Time.CONTENTS] &&
  one.times[Time.CONTENTS + 1] === other.times[Time.CONTENTS + 1]

/** Somebody who changes the way to a file all the time cannot keep the page busy forever. */
const TRIES = 100

/** One call of the core, which looks for whom it acts. `undefined` when it can't be made, see `PageCore.sure`. */
export type InRust = (files: PageFilesInRust, acts: ActsAs) => number | undefined

export class Steps {
  private readonly running = new Set<Promise<unknown>>()
  /** Calls that only wait for the disk. */
  private readonly saving = new Set<Promise<unknown>>()
  private isOver = false

  constructor(
    readonly files: PageFiles,
    /** A cancelled start must stop retrying its mount operations. */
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

  /**
   * What `work` answers, once it need not wait. Below zero that is an errno of the store. Every retry asks first whether somebody
   * has cancelled it.
   */
  attempt(work: () => number): Promise<number> {
    const { signal, files } = this
    if (!signal) return files.patient(work)
    return files.patient(() => {
      signal.throwIfAborted()
      return work()
    })
  }
  /** As the one of the files, for what the core makes in several steps. */
  patient(work: () => number): Promise<number> {
    return this.attempt(work)
  }
  /** Throws what the core can't make. */
  async made(making: Promise<Refused | undefined>): Promise<void> {
    const refused = await making
    if (refused) throw failure(-refused.errno, refused.path)
  }
  /** The same as `attempt` for one call of the core. */
  call(inRust: InRust, user = ROOT): Promise<number> {
    return this.callAs(user === ROOT ? ActsAs.Itself : ActsAs.User, inRust)
  }
  private callAs(acts: ActsAs, inRust: InRust): Promise<number> {
    const { inRust: rust } = this.files
    return this.attempt(() => rust.sure(inRust(rust, acts)))
  }
  /** What `attempt` answers, but an errno is thrown. `name` says what it was about. */
  async step(name: string, work: () => number): Promise<number> {
    return must(await this.attempt(work), name)
  }

  /**
   * Looks and then changes something. `look` answers for whom the page acts, or an errno when there is nothing to do. Each call of the
   * core is a hold of the lock of its own. So the one that makes the change looks once more, and answers `EAGAIN` when it finds
   * something else than the page has seen. Then the page looks anew.
   */
  async lookAndChange(
    look: () => number,
    change: (files: PageFilesInRust) => number | undefined,
  ): Promise<number> {
    const { inRust: rust } = this.files
    const step = (): number => {
      const user = look()
      return user < 0 ? user : rust.sure(change(rust))
    }
    let result = await this.attempt(step)
    for (let tries = 1; result === -StoreErrno.AGAIN && tries < TRIES; tries++)
      result = await this.attempt(step)
    return result
  }

  /** Changes names, and not what they stand for. */
  changeNames(inRust: InRust): Promise<number> {
    return this.callAs(ActsAs.Name, inRust)
  }
  /** Changes a name while it is the one of this directory. `AGAIN` when it is another one's by now, and `NOENT` only when it is nobody's. */
  changeNameOf(
    directory: FileFacts,
    change: (files: PageFilesInRust, beside: SaidBeside) => number | undefined,
  ): Promise<number> {
    return this.changeNames((rust, acts) => change(rust, { acts, expected: directory }))
  }
  /** Changes the file that has a name. */
  changeFile(inRust: InRust): Promise<number> {
    return this.callAs(ActsAs.File, inRust)
  }
  /**
   * 0, or `BUSY` when a volume is mounted in this open directory. Whoever empties directories asks it of each one that it has opened,
   * before anything in there goes. What the name was before says nothing: it can lead to another directory or into a new volume by now.
   */
  mayEmpty(handle: number): Promise<number> {
    return this.call((rust) => rust.mayEmpty(handle))
  }
  /** Takes a name away when it is still the one of this file, and with `unchanged` only if that still has the contents that it had then. */
  takeAway(name: string, file: FileFacts, unchanged?: StoreStat): Promise<number> {
    return this.changeNames((rust, acts) => rust.unlink(name, { acts, expected: file, unchanged }))
  }
  /**
   * Acts as the programs' user, so modes count. Only what belongs to the system is the page's all the same, as it is its
   * owner. For a new name, that is said of its directory.
   */
  async asOwner(name: string, inRust: InRust): Promise<number> {
    const result = await this.call(inRust, USER)
    if (result >= 0) return result
    if (result !== -StoreErrno.ACCES) throw failure(-result, name)
    return must(await this.callAs(ActsAs.Owned, inRust), name)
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
    const errno = await this.call((rust) => {
      const seen = rust.find(name, how)
      if (typeof seen !== "object") return seen
      ;({ stat, text: target } = seen)
      return 0
    })
    if (errno === -StoreErrno.NOENT) return undefined
    if (errno < 0) throw failure(-errno, name)
    return stat.type === FileType.LINK ? { stat, target: fromStore(target) } : { stat }
  }

  /** How to open a file from the root, for `asOwner` and the like. `using` closes it again. `made` hears whether the file is new. */
  opens(name: string, flags: number, mode = 0, made: (isNew: boolean) => void = () => {}): InRust {
    return (rust, acts) => {
      const handle = rust.open(name, flags, mode, { acts })
      made(rust.hasMade)
      return handle
    }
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
    const handle = await this.call((rust, acts) => rust.open(name, flags, 0, { acts, from }))
    return this.using(must(handle, name), name, use)
  }
}
