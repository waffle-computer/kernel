/**
 * What the page mounts for its caller, and takes away again. Each step looks, and then changes only what it has seen. The change gets
 * the directory itself and not its path, because no path may lead there: another volume can hide it, and where a folder of the
 * computer is mounted, every path is for the computer.
 */
import { BLOCK } from "../abi/calls.ts"
import { ModeFlag } from "../core-ts/files/src/shared/layout.ts"
import { Errno, FileType } from "../core-ts/files/src/store.ts"
import type { MountOptions } from "../core-ts/late/volumes.ts"
import { type FilesInRust, orAgain } from "./files-in-rust.ts"
import { FactsText } from "./facts.ts"
import type { Patient, Refused } from "./lists-in-rust.ts"
import type { Beside, PageCore } from "./page.ts"
import { ActsAs, PathHow } from "./shared-numbers.ts"

/** A mounted volume, and the row of the directory that its place shows. It keeps that row for as long as it is mounted. */
export interface Root {
  readonly volume: number
  readonly row: number
}
export interface MountedAt {
  readonly place: string
  readonly volume: number
}
export interface Unmounted {
  /** Where it was, when it was still there. */
  readonly place: string | undefined
  /** 0, or why it stays. */
  readonly errno: number
}
/** What a mount says when it isn't said. */
interface Wanted extends Omit<MountOptions, "pages"> {
  readonly pages: number
}
const DIRECTORY_MODE = 0o755
const ROOT = 0
const HERE = "."
/** For a call that has the directory itself from the page, beside its path. */
const NO_PATH = ""
const flagsOf = ({ computed, outside }: MountOptions): number =>
  (computed ? ModeFlag.NAMES_COMPUTED : 0) | (outside ? ModeFlag.OUTSIDE : 0)

export class MountsInRust {
  constructor(
    private readonly core: PageCore,
    private readonly own: FilesInRust,
  ) {}

  /** What is at this path, also behind a link. A number is why there is nothing. */
  async rootAt(files: Patient, path: string): Promise<Root | number> {
    let found: Root = { volume: 0, row: 0 }
    const errno = await files.patient(() => {
      const facts = this.own.look(path, { isFollowed: true })
      if (facts === undefined || typeof facts === "number") return this.core.sure(facts)
      if (!facts.stat) return -Errno.NOENT
      found = facts.stat
      return 0
    })
    return errno < 0 ? errno : found
  }
  /** 1 when this directory is the top of a volume or has one below it, or `BLOCK`. Otherwise 0, also when there is no such directory. */
  areIn(name: string): number {
    const facts = this.own.look(name, { wants: FactsText.VOLUMES })
    if (typeof facts === "object") return Number(facts.hasVolumes)
    return this.core.sure(facts) === BLOCK ? BLOCK : 0
  }
  /** Where a volume is now. `undefined` when it can't be said at once. */
  pathOf(row: number): string | undefined {
    const facts = this.own.look(HERE, { from: row, wants: FactsText.PATH })
    if (typeof facts === "object") return facts.stat?.type === FileType.DIR ? facts.text : undefined
    // It throws when no look can be made at all.
    this.core.sure(facts)
    return undefined
  }
  /**
   * Follows links, but not one that a program can have made: that could cover what belongs to the system. `place` is the directory
   * where `name` leads.
   */
  async mount(files: Patient, name: string, wanted: Wanted): Promise<MountedAt | Refused> {
    const { mode = DIRECTORY_MODE, pages, computed, outside } = wanted
    const limit = computed || outside ? 0 : pages
    let place = name
    const volume = await files.patient(() => {
      const how = PathHow.IS_ROOTED | PathHow.FOLLOWED
      const facts = this.own.look(name, { how, wants: FactsText.PATH })
      // Nothing that the kernel makes up in `/proc` can be covered.
      if (facts === -Errno.XDEV) return -Errno.ACCES
      if (facts === undefined || typeof facts === "number") return this.core.sure(facts)
      const { stat, user, moved } = facts
      if (!stat) return -Errno.NOENT
      if (stat.type !== FileType.DIR) return -Errno.NOTDIR
      if (user !== ROOT) return -Errno.ACCES
      place = facts.text
      const rooted = { how: PathHow.KEEPS_NAME, moved }
      const asSeen: Beside = { acts: ActsAs.Itself, from: stat.row, expected: stat, rooted }
      const all = mode | flagsOf(wanted)
      return orAgain(this.core.needing(asSeen, (core) => core.tryMount(NO_PATH, all, limit)))
    })
    return volume < 0 ? { path: name, errno: volume } : { place, volume }
  }
  /** `row` is the one of its root. It goes also while another volume hides it. The files go with `free`. */
  async unmount(files: Patient, row: number): Promise<Unmounted> {
    let place: string | undefined
    const errno = await files.patient(() => {
      const facts = this.own.look(HERE, { from: row, wants: FactsText.PATH })
      if (facts === undefined || typeof facts === "number") return this.core.sure(facts)
      place = facts.text
      const asSeen: Beside = { acts: ActsAs.Itself, from: row, expected: facts.stat }
      return orAgain(this.core.needing(asSeen, (core) => core.tryUnmount(NO_PATH)))
    })
    return { place, errno }
  }
  /** Frees the files of volumes that are gone. When the lock is taken, the next try goes on where this one was. */
  async free(files: Patient): Promise<void> {
    await files.patient(() => this.core.needed.sweep() ?? 0)
  }
}
