/**
 * Files that a page puts into a folder before it has their contents. A program that opens one waits, and the page brings the
 * contents then or earlier. The kernel knows such a file by its number, so it can be found under any name that it has by then.
 */
import { inTypeScript } from "../files-in-typescript.ts"
import { FileType, Errno as StoreErrno, type Stat as StoreStat } from "../../../tables/files.ts"
import { FIRST_VOLUME, Head } from "../../../tables/store.ts"
import { isSameSource, sourceOf } from "../../../late/source.ts"
import type { PendingIdentity } from "../../types/pending.ts"
import type { Machine } from "../../api/page.ts"
import type { PageFiles } from "../../page-files.ts"
import { within } from "../files/paths.ts"
import { ROOT } from "../files/rights.ts"
import { failure, isErrno, must } from "../files/steps.ts"
import { Errno } from "../../../../vfs/errno.ts"
import { byName, type Change, type ChangeInRust, type Folder, type Look, stale } from "./folder.ts"
import { Listing } from "./reading.ts"
import type { Session } from "./session.ts"
import type { Stage } from "./stage.ts"
import { inodeVersion } from "./versions.ts"
import { End } from "./walk.ts"

const HERE = "."
const PAGE_ENTRIES = 256
const NO_HANDLE = 0
/** Behind the last name of a file that has lost it. */
const DELETED = " (deleted)"
/** The page waits for its own bytes to be there, and for nobody else. */
const NEVER = new AbortController().signal

export interface PendingOrder {
  readonly mode: number
  readonly size: number
  readonly source: Int32Array
}

export async function createPending(
  folder: Folder,
  path: string,
  { mode, size, source }: PendingOrder,
): Promise<void> {
  const { files } = folder
  const look: Look = (walk) => {
    if (walk.hasSlash || walk.name === "") return -StoreErrno.INVAL
    if (walk.isThere) return -StoreErrno.EXIST
    const errno = walk.mayChangeNames()
    return errno < 0 ? errno : walk.user
  }
  const make: Change = ({ directory, name }) => {
    const above = inTypeScript(files).pathOf(directory)
    if (typeof above === "number") return above
    return inTypeScript(files).pend(within(above, name), source, size, mode)
  }
  const inRust: ChangeInRust = (rust, walk) =>
    walk.again((name, asked) => rust.makeLater(name, { mode, size, source }, byName(asked)))
  await folder.at(path, End.NAME, look, make, inRust)
  if (!files.inRust) await giveAway(folder, path, source)
}
/**
 * The store gives such a file to the owner of its directory. In a folder it belongs to whom the page acts for, like all that is made
 * there. Rust makes it for that one.
 */
async function giveAway(folder: Folder, path: string, source: Int32Array): Promise<void> {
  const { files } = folder
  let isOwn = false
  const isOurs: Look = (walk) => {
    isOwn = false
    const { found, isThere, user } = walk
    if (!isThere || found.type !== FileType.FILE || !isSameSource(found.source, source)) return 0
    isOwn = found.nlink === 1 && found.uid !== user
    return ROOT
  }
  const chown: Change = ({ directory: row, name, user }) =>
    isOwn ? inTypeScript(files).chown(row, name, user, user) : 0
  await folder.at(path, End.ITSELF, isOurs, chown, () => 0)
}

export interface FillParts {
  readonly session: Session
  readonly bring: Machine["bring"]
}
/** A file that waits for its contents, open so that it stays. */
interface Held {
  readonly handle: number
  readonly stat: StoreStat
}

/** Fills the file that the caller has seen, whatever its name is now. The stage stays as it is when that is refused. */
export async function fillPending(
  parts: FillParts,
  folder: Folder,
  file: PendingIdentity,
  stage: Stage,
  isDurable: boolean,
): Promise<void> {
  const { saving, steps } = parts.session
  if (isDurable && !saving.keeps(folder.volume)) throw failure(StoreErrno.NOTSUP, HERE)
  const { handle, stat } = await new Search(parts, folder, file).find()
  await steps.using(handle, HERE, async () => {
    const bytes = await stage.contents()
    if (!isSameSource(await sourceOf(bytes), stat.source)) throw wrongContents()
    // When the disk is full, that has to come out while the file still waits. The stage is of use then.
    if (isDurable) await saving.sync()
    must(-Math.abs(await parts.bring(stat.row, stat.source, NEVER, { bytes })), HERE)
  })
  if (isDurable) await saving.sync()
}
const wrongContents = (): Error => failure(StoreErrno.IO, "Another size or SHA-256 than expected")

/** Finds a pending file by its number, if it still has a name below the folder. */
class Search {
  private readonly files: PageFiles
  private readonly ino: number
  constructor(
    private readonly parts: FillParts,
    private readonly folder: Folder,
    private readonly file: PendingIdentity,
  ) {
    this.files = folder.files
    this.ino = Number(file.ino)
  }
  async find(): Promise<Held> {
    // Also says when the folder is closed, or has moved.
    await this.folder.find(HERE, true)
    const held = (await this.inMemory()) ?? (await this.fromDisk())
    if (held) return held
    throw stale("The file is no longer pending in this folder")
  }
  /** Names that nobody has used for long are only on the disk. Looking through the folder brings them. */
  private async fromDisk(): Promise<Held | undefined> {
    const canBeAway = this.files.isDurable && this.folder.volume === FIRST_VOLUME
    if (!canBeAway || !(await this.isBelow())) return undefined
    return this.inMemory()
  }
  private async inMemory(): Promise<Held | undefined> {
    const { files, folder, ino } = this
    const number = folder.volume === FIRST_VOLUME ? ino : -ino
    // A change that was undone leaves its number in a free row, and the file that gets the number then can have another row.
    for (let row = 1; row < files.w[Head.INODE_HIGH]!; row++) {
      if (files.identityOf(row) !== number) continue
      const held = await this.hold(row)
      if (held) return held
    }
    return undefined
  }
  private async hold(row: number): Promise<Held | undefined> {
    const { files, steps } = this.folder
    const handle = await steps.step(HERE, () => files.holdPending(row))
    if (handle === NO_HANDLE) return undefined
    let isRight = false
    try {
      const stat = await steps.statOpen(handle, HERE)
      isRight = this.isWanted(stat) && (await this.hasNameBelow(handle, stat))
      if (isRight) return { handle, stat }
    } finally {
      if (!isRight) await steps.step(HERE, () => files.close(handle))
    }
    return undefined
  }
  /** The page may know the contents from elsewhere. Its caller need not know that. */
  private isWanted(stat: StoreStat): boolean {
    const { file, content } = inodeVersion(stat)
    const { version } = this.file
    return (
      file === version.file &&
      content === version.content &&
      stat.ino === this.ino &&
      stat.nlink > 0 &&
      stat.type === FileType.FILE &&
      stat.aux !== 0
    )
  }
  private async hasNameBelow(handle: number, { row }: StoreStat): Promise<boolean> {
    const { files, folder } = this
    const { inRust } = files
    let isBelow = false
    await folder.steps.attempt(() => {
      const top = folder.place()
      if (typeof top === "number") return top
      const path = inRust ? inRust.nameOf(handle) : files.pathNow(row)
      if (typeof path === "number") return path
      isBelow = path.startsWith(within(top, "")) && !path.endsWith(DELETED)
      return 0
    })
    // That was one of its names, and it may have others.
    return isBelow || this.isBelow()
  }
  /** Looks through the whole folder. */
  private async isBelow(): Promise<boolean> {
    const left = [HERE]
    for (let path = left.pop(); path !== undefined; path = left.pop())
      if (await this.isIn(path, left)) return true
    return false
  }
  /** Whether it has a name in this directory. The directories in there are still to come. */
  private async isIn(path: string, left: string[]): Promise<boolean> {
    let listing: Listing
    try {
      listing = await Listing.open(this.folder, path)
    } catch (error) {
      // It is gone by now, or another volume begins there.
      if (isErrno(error, Errno.ENOENT, Errno.ENOTDIR, Errno.EXDEV)) return false
      throw error
    }
    try {
      for (let page = await listing.next(PAGE_ENTRIES); page.length > 0;) {
        if (page.some(({ ino, type }) => type === FileType.FILE && ino === this.ino)) return true
        const below = page.filter(({ type }) => type === FileType.DIR)
        left.push(...below.map(({ name }) => within(path, name)))
        page = await listing.next(PAGE_ENTRIES)
      }
      return false
    } finally {
      await listing.close()
    }
  }
}
