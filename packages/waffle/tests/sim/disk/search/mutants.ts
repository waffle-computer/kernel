import type { SuiteMutant } from "../../engine.ts"
import { FREED_BLOCK_USED, OWN_RECORD_STRANGE, tornMutants } from "../mutants.ts"
import { diskFile, tableFile } from "../sources.ts"
import { FixedCheck, LateCheck, LeftOutCheck, RootCheck, TurnCheck } from "./checks.ts"
import { FixedSearch } from "./fixed-input.ts"
import type { SearchMutant } from "./suite.ts"

const DISK = diskFile("disk.ts")
const ROOT = diskFile("root.ts")
const VOLUME = diskFile("volume.ts")
const HELD = diskFile("held.ts")
const LOG = diskFile("segment-log.ts")

/** Every page that is read loses its last word. */
const LAST_WORD_LOST: SuiteMutant = {
  name: "last-word-of-a-page-is-lost",
  file: tableFile("page-cache.ts"),
  find: "    return true\n  }\n\n  private arrive(",
  replace: `    for (let i = 1; i <= count; i++) this.incomingWords[i * PAGE_WORDS - 1] = 0
    return true
  }

  private arrive(`,
  caughtBy: LateCheck.STAYS,
}
const ONE_FLUSH_LESS: SuiteMutant = {
  name: "freed-block-waits-for-one-flush-less",
  file: HELD,
  find: "from: isThereFrom(this.flushes + 1) })",
  replace: "from: isThereFrom(this.flushes) })",
  caughtBy: LateCheck.STATE,
}
/** Faults that the volume really had. Each of these but the last takes a repair away again. */
export const lateMutants: readonly SearchMutant[] = [
  { ...FREED_BLOCK_USED, caughtBy: LateCheck.STATE },
  ONE_FLUSH_LESS,
  {
    // The place that leads to the old tree is written over before the new tree is there for sure.
    name: "both-root-records-at-once",
    file: ROOT,
    find: "return this.left === 2 ? other > safeFrom[place]! : other === NEVER",
    replace: "return this.left === 2 ? other > safeFrom[place]! : true",
    caughtBy: LateCheck.OPENS,
  },
  {
    // The root record tells of a gap, but the tree that leads away from it did not arrive. Only the number of the last saved
    // commit says so too.
    name: "gap-is-forgotten-after-a-second-power-cut",
    file: DISK,
    find: "    this.savedGroup = Math.max(this.savedGroup, this.log.group)\n",
    replace: "    this.savedGroup = this.log.group\n",
    caughtBy: LateCheck.STAYS,
  },
  {
    // What a mount goes by after a power cut can be only a few flushes old. The next one can take it back.
    name: "goes-on-at-once-after-a-power-cut",
    file: DISK,
    find: "    if (!this.flushUntil(() => (mustStay ? root.isNewestSafe : root.isReady))) return false\n",
    replace: "",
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
  LAST_WORD_LOST,
]

/** The same with several tabs. */
export const turnMutants: readonly SuiteMutant[] = [
  {
    // What another tab has saved since then is lost.
    name: "mark-kept-after-opening",
    file: DISK,
    find: "    this.isOurs = false\n",
    replace: "",
    caughtBy: TurnCheck.OVER,
  },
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
    find: "    if (!this.prove() || (hasChanges && !this.takeOver())) return\n",
    replace: "    if (!this.prove() || !this.takeOver()) return\n",
    caughtBy: TurnCheck.LOOKS,
  },
  {
    // The first record is whole, and fewer bytes than a name has are in the other place.
    name: "torn-name-hides-the-first-record",
    file: ROOT,
    find: "  if (whole.length > 0) return whole.toSorted(",
    replace: `  if (has(Slot.FOREIGN) && whole[0]?.[R.GENERATION] === 1)
    throw new VolumeError(Trouble.FOREIGN, "this file is not a volume")
  if (whole.length > 0) return whole.toSorted(`,
    caughtBy: TurnCheck.OPENS,
  },
  { ...OWN_RECORD_STRANGE, caughtBy: TurnCheck.OWN },
]

const [TORN_PLACE, TORN_RECORD, STRANGE_RECORD] = tornMutants
/** The same as with a whole volume, where random tabs do not reach the first two. */
export const rootMutants: readonly SuiteMutant[] = [
  { ...TORN_PLACE!, caughtBy: RootCheck.WHOLE },
  { ...TORN_RECORD!, caughtBy: RootCheck.WHOLE },
  { ...STRANGE_RECORD!, caughtBy: RootCheck.OVER },
  { ...OWN_RECORD_STRANGE, caughtBy: RootCheck.OWN },
]

/** Each with the short history that finds it. */
export interface FixedMutant extends SuiteMutant {
  readonly foundIn: FixedSearch
}
const LEFT_OUT_RECORD_STAYS: SuiteMutant = {
  // It leads to commits that the mount leaves out, and the next tree goes to the same blocks.
  name: "left-out-root-record-stays",
  file: DISK,
  find: "    if (!this.flushUntil(() => this.root.isNewestSafe)) return false\n",
  replace: "",
  caughtBy: LeftOutCheck.KEEPS,
}
export const fixedMutants: readonly FixedMutant[] = [
  {
    // As if a power cut had been here only where the mount itself finds a gap. A wiped commit leaves nothing to find.
    name: "wiped-commit-comes-back",
    file: DISK,
    find: "    if (!this.flushUntil(() => this.root.isNewestSafe)) return false\n",
    replace:
      "    if (this.volume.hasGap && !this.flushUntil(() => this.root.isNewestSafe)) return false\n",
    caughtBy: FixedCheck.GONE,
    foundIn: FixedSearch.WIPED_COMMIT,
  },
  {
    // The blocks that the commit before it gave up are written to one flush too early.
    name: "first-save-waits-for-one-flush-less",
    file: ROOT,
    find: "(wentOverNothing ? isThereFrom : isRecordThereFrom)(this.flushes)\n",
    replace: "(wentOverNothing ? isThereFrom : isRecordThereFrom)(this.flushes) - 1\n",
    caughtBy: FixedCheck.SAVED,
    foundIn: FixedSearch.UNFLUSHED_COMMIT,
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
    find: "  const highest = Math.max(",
    replace: `  found.hasGap ||= known !== undefined && found.here.group <= told.seen
  const highest = Math.max(`,
    caughtBy: FixedCheck.GONE,
    foundIn: FixedSearch.LOST_BEGINNING,
  },
  { ...LEFT_OUT_RECORD_STAYS, caughtBy: FixedCheck.GONE, foundIn: FixedSearch.TREE_WRITTEN_TWICE },
  {
    // Commits go to a segment while the only one that leads there can still be missing.
    name: "next-segment-is-used-at-once",
    file: DISK,
    find: "    if (hasChanges && !this.flushUntil(() => this.log.isReady(this.flushes))) return\n",
    replace: "",
    caughtBy: FixedCheck.TOLD,
    foundIn: FixedSearch.BIG_COMMIT,
  },
]
export const leftOutMutants: readonly SuiteMutant[] = [LEFT_OUT_RECORD_STAYS]
