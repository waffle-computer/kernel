/** The files of installed programs. Each has only a source until the program is first wanted, and only a file that nobody has changed since counts as ours. */
import { ProgramConflictError } from "../../types/programs.ts"
import type { PlacesInRust } from "../../../core/install/places-in-rust.ts"
import { FileType, newStat, Errno, type Stat as StoreStat } from "../../../tables/files.ts"
import { isSameSource } from "../../../late/source.ts"
import type { SystemImage } from "../../../late/system-image.ts"
import { KernelError } from "../../../tables/kernel-error.ts"
import { directoryOf } from "./definition.ts"

export interface Contents {
  /** What stands for them. */
  readonly source: Int32Array
  readonly size: number
}
/** What is at a path. */
interface Found {
  /** 0, or why there is nothing. */
  readonly errno: number
  /** A new file can have the row of one that has just gone, but not its number. */
  readonly stat: StoreStat
  /** The page made it for a program, and nobody has written to it since. */
  readonly isOurs: boolean
  /** What its contents are to come from. Nothing when they are there. */
  readonly source: Int32Array | undefined
}
/** A load can consume the pending source before take verifies it. Only that same file counts. */
interface Placement {
  readonly contents: Contents
  seen?: Pick<StoreStat, "ino" | "volume">
}
type Change = (found: Found) => number
/** What this needs of the store. */
export type PlaceFiles = Pick<
  PlacesInRust,
  "imageFile" | "isImageFile" | "makeDirs" | "patient" | "stat" | "unlink"
>
const NOTHING = 0

export class Places {
  /** The programs of the system are the page's own files too, but no package may take their names. */
  private readonly taken: ReadonlySet<string>
  private readonly placing = new Map<string, Placement>()
  constructor(
    private readonly files: PlaceFiles,
    image: SystemImage,
  ) {
    this.taken = new Set(image.entries.flatMap(({ paths }) => paths))
  }

  /**
   * Puts a program there. True when it made the file. False when an earlier page has left one, which keeps its mode. Throws
   * when anything else has that name.
   */
  async take(path: string, contents: Contents): Promise<boolean> {
    if (this.taken.has(path)) throw conflict(path)
    let isNew = false
    await this.act(path, () => this.files.makeDirs(directoryOf(path)))
    const placement: Placement = { contents }
    this.placing.set(path, placement)
    try {
      await this.at(path, ({ errno, isOurs }) => {
        isNew ||= errno === -Errno.NOENT
        return errno === 0 && !isOurs ? NOTHING : this.put(path, contents)
      })
      const after = await this.at(path)
      if (isAwaiting(after, contents)) return isNew
      const { seen } = placement
      if (after.isOurs && seen?.ino === after.stat.ino && seen.volume === after.stat.volume)
        return isNew
      throw conflict(path)
    } finally {
      this.placing.delete(path)
    }
  }
  /** Gives a file that still awaits `from` other contents. Answers the file, or nothing when it is not ours any more. */
  async change(path: string, from: Contents, to: Contents): Promise<StoreStat | undefined> {
    const before = await this.at(path, (found) => {
      if (!isAwaiting(found, from)) return NOTHING
      const placing = this.placing.get(path)
      if (placing?.contents === from)
        placing.seen = { ino: found.stat.ino, volume: found.stat.volume }
      return this.put(path, to)
    })
    if (!isAwaiting(before, from)) return undefined
    const after = await this.at(path)
    // A program may have removed it between the two steps, and then the page has just made a new one.
    if (!isAwaiting(after, to)) return undefined
    if (after.stat.ino === before.stat.ino) return after.stat
    await this.leave(path)
    return undefined
  }
  /** Whether there is anything, also behind a link. */
  async isThere(path: string): Promise<boolean> {
    let errno = 0
    await this.act(path, () => {
      errno = this.files.stat(path, true, newStat())
      return errno === -Errno.NOENT ? NOTHING : errno
    })
    return errno === 0
  }
  /** Whether the page has made this file, and nobody has changed it since. */
  async isOurs(path: string): Promise<boolean> {
    return (await this.at(path)).isOurs
  }
  /** Whether the contents are there, and still the ones that the page brought. */
  async isFilled(path: string): Promise<boolean> {
    const { isOurs, source } = await this.at(path)
    return isOurs && !source
  }
  /** Takes the file away. One that somebody has changed or replaced stays. */
  async leave(path: string): Promise<void> {
    await this.at(path, ({ isOurs }) => (isOurs ? this.files.unlink(path) : NOTHING))
  }
  /** Takes the contents away. The file stays, but nothing can run it. */
  async empty(path: string, contents: Contents): Promise<void> {
    await this.at(path, ({ isOurs }) => (isOurs ? this.put(path, contents) : NOTHING))
  }

  private put(path: string, { source, size }: Contents): number {
    return this.files.imageFile(path, source, size)
  }
  /** What is there, and then a change of it. */
  private async at(path: string, change: Change = () => NOTHING): Promise<Found> {
    const { files } = this
    const stat = newStat()
    let found: Found = { errno: 0, stat, isOurs: false, source: undefined }
    await this.act(path, () => {
      const errno = files.stat(path, false, stat)
      if (errno < 0 && errno !== -Errno.NOENT) return errno
      const { type, aux } = stat
      const isPending = errno === 0 && type === FileType.FILE && aux !== 0
      found = {
        errno,
        stat,
        isOurs: errno === 0 && files.isImageFile(),
        source: isPending ? stat.source.slice() : undefined,
      }
      return change(found)
    })
    return found
  }
  private async act(path: string, work: () => number): Promise<void> {
    const errno = await this.files.patient(work)
    if (errno < 0) throw new KernelError(-errno, path)
  }
}
const isAwaiting = ({ isOurs, source }: Found, contents: Contents): boolean =>
  isOurs && source !== undefined && isSameSource(source, contents.source)
const conflict = (path: string): ProgramConflictError =>
  new ProgramConflictError(path, "another entry already exists")
