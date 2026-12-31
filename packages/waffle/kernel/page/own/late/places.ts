/**
 * Where names may come later. A program that misses one asks the page only in a directory that says so, and it asks for one name
 * in the directory where it has come to, whatever links have led there. So the page looks where each prefix leads, marks the
 * directories there, and can say later which prefix a missing name belongs to.
 */
import { inTypeScript } from "../files-in-typescript.ts"
import { FactsText, type PageFilesInRust, PathHow } from "../../../core.ts"
import {
  FileType,
  newStat,
  OpenFlag,
  ROOT_INO,
  Errno as StoreErrno,
  type Stat as StoreStat,
  Time,
} from "../../../tables/files.ts"
import { Head } from "../../../tables/store.ts"
import { nextTurn } from "../../../tables/sleep.ts"
import { nsAt } from "../../../../store/time.ts"
import type { PageFiles } from "../../page-files.ts"
import { within } from "../files/paths.ts"
import { isSameFile, ROOT } from "../files/rights.ts"
import { must, Steps } from "../files/steps.ts"
import { End, Links, type Start, Walk } from "../rooted/walk.ts"

/** The page does other things after so many directories. */
const DIRECTORIES_AT_ONCE = 32
const NEVER_LOOKED = -1
const TOP: Start = { row: ROOT_INO, ino: 0, links: Links.FOLLOWED, user: ROOT }

/** Where a prefix leads, without links. */
export interface Place {
  readonly directory: string
  /** The first name of the prefix that is not there yet, in `directory`. */
  readonly missing?: string
}
/** A directory that is marked, and the directories that it had when its names last changed. */
interface Marked {
  readonly changed: bigint
  readonly below: readonly string[]
}

export class Places {
  private readonly steps: Steps
  /** By the numbers of the volume and the directory. */
  private readonly marked = new Map<string, Marked>()
  private places: ReadonlyMap<string, Place> = new Map()
  /** The state of all names at the last look. */
  private seen = NEVER_LOOKED
  private lastLook: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly files: PageFiles,
    private readonly prefixes: () => Iterable<string>,
  ) {
    this.steps = new Steps(files)
  }
  /** The prefixes are other ones now. */
  changed(): void {
    this.seen = NEVER_LOOKED
  }
  /** Where the prefixes lead now. Every directory there is marked when this is settled. Costs nothing while no name changes. */
  look(): Promise<ReadonlyMap<string, Place>> {
    const look = this.lastLook.then(() => this.lookOnce())
    this.lastLook = look.catch(() => {})
    return look
  }
  private async lookOnce(): Promise<ReadonlyMap<string, Place>> {
    const now = Atomics.load(this.files.w, Head.NAMES)
    if (now === this.seen) return this.places
    this.seen = now
    try {
      const places = new Map<string, Place>()
      for (const prefix of this.prefixes()) {
        const place = await this.find(prefix)
        if (!place) continue
        places.set(prefix, place)
        if (place.missing === undefined) await this.markAll(place.directory)
        else await this.mark(place.directory)
      }
      return (this.places = places)
    } catch (error) {
      this.changed()
      throw error
    }
  }

  /** Nothing when it leads to something that is no directory, or nowhere. */
  private async find(prefix: string): Promise<Place | undefined> {
    const { files } = this
    const { inRust } = files
    if (inRust) return this.findInRust(inRust, prefix)
    const walk = new Walk(files)
    let place: Place | undefined
    const look = (): number => {
      place = undefined
      const user = walk.to(TOP, prefix, End.FILE)
      const isShort = user === -StoreErrno.NOENT && walk.name !== ""
      if (user < 0 && !isShort) return user
      if (walk.isThere && walk.found.type !== FileType.DIR) return ROOT
      const directory = files.pathOf(walk.isThere ? walk.found.row : walk.directory)
      if (typeof directory === "number") return directory
      place = walk.isThere ? { directory } : { directory, missing: walk.name }
      return ROOT
    }
    await this.steps.inOneHold(look, () => 0)
    return place
  }

  /** One look tells all of it. */
  private async findInRust(rust: PageFilesInRust, prefix: string): Promise<Place | undefined> {
    let place: Place | undefined
    await this.steps.attempt(() => {
      place = undefined
      const how = PathHow.IS_ROOTED | PathHow.FOLLOWED
      const facts = rust.look(prefix, { how, wants: FactsText.PATH })
      if (typeof facts !== "object") return rust.sure(facts)
      const { name, stat, text: directory } = facts
      if (!stat) place = { directory, missing: name }
      if (stat?.type === FileType.DIR) place = { directory }
      return 0
    })
    return place
  }

  private async markAll(top: string): Promise<void> {
    const left = [top]
    let count = 0
    for (let path = left.pop(); path !== undefined; path = left.pop()) {
      for (const name of await this.mark(path)) left.push(within(path, name))
      if (++count % DIRECTORIES_AT_ONCE === 0) await nextTurn()
    }
  }
  /** Marks one directory. Answers which directories are in it: none when it can't be marked, as in `/proc`. */
  private async mark(path: string): Promise<readonly string[]> {
    const { files, steps } = this
    const stat = newStat()
    const errno = await steps.attempt(
      () => inTypeScript(files).stat(ROOT_INO, path, false, stat),
      ROOT,
      (rust) => rust.stat(path, false, stat),
    )
    if (errno < 0 || stat.type !== FileType.DIR) return []
    const key = `${stat.volume}:${stat.ino}`
    const known = this.marked.get(key)
    const changed = nsAt(stat.times, Time.CHANGED)
    if (known?.changed === changed) return known.below
    const mark = (): Promise<number> =>
      steps.attempt(
        () => inTypeScript(files).awaitNames(path),
        ROOT,
        (rust) => rust.awaitNames(path, stat),
      )
    if (!known && (await mark()) < 0) return []
    const below = await this.directoriesIn(path, stat)
    if (!below) {
      this.marked.delete(key)
      return []
    }
    this.marked.set(key, { changed, below })
    return below
  }
  /**
   * `seen` is the directory at the look before. One that was lost or replaced since then has no children to visit now, but no listing to
   * cache.
   */
  private async directoriesIn(
    path: string,
    seen: StoreStat,
  ): Promise<readonly string[] | undefined> {
    const { files, steps } = this
    const flags = OpenFlag.DIRECTORY | OpenFlag.READ | OpenFlag.NOFOLLOW
    const handle = await steps.attempt(
      () => inTypeScript(files).open(ROOT_INO, path, flags, 0),
      ROOT,
      (rust, acts) => rust.open(path, flags, 0, { acts }),
    )
    if (
      handle === -StoreErrno.NOENT ||
      handle === -StoreErrno.NOTDIR ||
      handle === -StoreErrno.LOOP
    )
      return undefined
    return steps.using(must(handle, path), path, async () => {
      if (!isSameFile(await steps.statOpen(handle, path), seen)) return undefined
      let names: string[] = []
      await steps.step(path, () => {
        names = []
        return files.readdir(handle, 0, (name, _ino, type) => {
          if (type === FileType.DIR && name !== "." && name !== "..") names.push(name)
          return true
        })
      })
      return names
    })
  }
  async isThere(path: string): Promise<boolean> {
    const { files, steps } = this
    const errno = await steps.attempt(
      () => inTypeScript(files).stat(ROOT_INO, path, false, newStat()),
      ROOT,
      (rust) => rust.isThere(path),
    )
    return errno === 0
  }
}
