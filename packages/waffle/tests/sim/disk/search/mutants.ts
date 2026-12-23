import type { SuiteMutant } from "../../engine.ts"
import { tornMutants } from "../mutants.ts"
import { diskFile } from "../sources.ts"
import { FixedCheck, LateCheck, LeftOutCheck, RootCheck, TurnCheck } from "./checks.ts"
import { FixedSearch } from "./fixed-input.ts"

const DISK = diskFile("disk.ts")
const ROOT = diskFile("root.ts")
const VOLUME = diskFile("volume.ts")
const HELD = diskFile("held.ts")
const LOG = diskFile("segment-log.ts")

/** Faults that the volume really had. Each of these takes a repair away again. */
export const lateMutants: readonly SuiteMutant[] = [
  {
    // A power cut can go back to a commit that still names it.
    name: "freed-block-used-at-once",
    file: HELD,
    find: "from: this.flushes + 1 + APART })",
    replace: "from: this.flushes + 1 })",
    caughtBy: LateCheck.STATE,
  },
  {
    name: "freed-block-waits-for-one-flush-less",
    file: HELD,
    find: "from: this.flushes + 1 + APART })",
    replace: "from: this.flushes + APART })",
    caughtBy: LateCheck.STATE,
  },
  {
    // The place that leads to the old tree is written over before the new tree is there for sure.
    name: "both-root-records-at-once",
    file: ROOT,
    find: "return this.left === 2 ? other > safeFrom[place]! : other === NEVER",
    replace: "return this.left === 2 ? other > safeFrom[place]! : true",
    caughtBy: LateCheck.OPENS,
  },
  {
    // The root record tells of a gap, but the tree that leads away from it did not arrive.
    name: "gap-is-forgotten-after-a-second-power-cut",
    file: VOLUME,
    find: "  found.hasGap ||= told.seen > 0 && found.here.group <= told.seen\n",
    replace: "",
    caughtBy: LateCheck.STAYS,
  },
  {
    // What a mount goes by after a power cut can be only a few flushes old. The next one can take it back.
    name: "goes-on-at-once-after-a-power-cut",
    file: DISK,
    find: "    while (this.volume.isYoung && ",
    replace: "    while (this.flushes < 0 && this.volume.isYoung && ",
    caughtBy: LateCheck.OPENS,
  },
  {
    // They were left out after a power cut, and their numbers come before those of the next commits.
    name: "left-out-commits-come-back",
    file: LOG,
    find: "    if (told && here.group >= told.after && here.group < told.seen) return undefined\n",
    replace: "",
    caughtBy: LateCheck.STATE,
  },
]

/** The same with several tabs. */
export const turnMutants: readonly SuiteMutant[] = [
  {
    // The tab that wrote the last commit thinks that this has failed, and writes over it after coming back.
    name: "sync-without-a-mark",
    file: DISK,
    find: "    if (this.w[Head.MARKED] !== 0) return true\n",
    replace: "    if (this.w[Head.MARKED] !== undefined) return true\n",
    caughtBy: TurnCheck.SAVED,
  },
  {
    name: "reader-writes-its-mark",
    file: DISK,
    find: "    if (isDirty(this.w)) this.guarded(() => this.saveChanges(this.takeChanges(), false))\n",
    replace: "    this.guarded(() => this.saveChanges(this.takeChanges(), false))\n",
    caughtBy: TurnCheck.LOOKS,
  },
]

const [TORN_PLACE, TORN_RECORD, STRANGE_RECORD] = tornMutants
/** The same three as with a whole volume, where random tabs do not reach the first two. */
export const rootMutants: readonly SuiteMutant[] = [
  { ...TORN_PLACE!, caughtBy: RootCheck.WHOLE },
  { ...TORN_RECORD!, caughtBy: RootCheck.WHOLE },
  { ...STRANGE_RECORD!, caughtBy: RootCheck.OVER },
]

/** Four more that the volume really had, each with the short history that found it. */
export interface FixedMutant extends SuiteMutant {
  readonly foundIn: FixedSearch
}
const LEFT_OUT_RECORD_STAYS: SuiteMutant = {
  // It leads to commits that the mount leaves out, and the next tree goes to the same blocks.
  name: "left-out-root-record-stays",
  file: DISK,
  find: "    if (!this.replaceNewest()) return false\n",
  replace: "",
  caughtBy: LeftOutCheck.KEEPS,
}
export const fixedMutants: readonly FixedMutant[] = [
  {
    // The next owner does not know then that a power cut may have been here.
    name: "wiped-commit-leaves-no-mark",
    file: LOG,
    find: "    if (this.hadLeftOver) block.set(",
    replace: "    if (this.here.group < 0) block.set(",
    caughtBy: FixedCheck.GONE,
    foundIn: FixedSearch.WIPED_COMMIT,
  },
  {
    // The next save has nothing new to write, and clears the error before the program has read it.
    name: "retry-clears-the-error-of-a-sync",
    file: DISK,
    find: "    this.wasAsked ||= isSync\n",
    replace: "    this.wasAsked = isSync\n",
    caughtBy: FixedCheck.SAVED,
    foundIn: FixedSearch.SYNC_WITHOUT_ROOM,
  },
  {
    // The note says that everything is lost. A commit that is cut off after that is still no gap.
    name: "emptied-volume-has-a-gap",
    file: VOLUME,
    find: "found.hasGap ||= told.seen > 0 &&",
    replace: "found.hasGap ||= (known !== undefined || told.seen > 0) &&",
    caughtBy: FixedCheck.GONE,
    foundIn: FixedSearch.LOST_BEGINNING,
  },
  { ...LEFT_OUT_RECORD_STAYS, caughtBy: FixedCheck.GONE, foundIn: FixedSearch.TREE_WRITTEN_TWICE },
]
export const leftOutMutants: readonly SuiteMutant[] = [LEFT_OUT_RECORD_STAYS]
