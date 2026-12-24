import type { SuiteMutant } from "../../engine.ts"
import { FREED_BLOCK_USED, GAP_NOT_TOLD, OWN_RECORD_STRANGE, tornMutants } from "../mutants.ts"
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
  find: "from: this.flushes + 1 + APART })",
  replace: "from: this.flushes + APART })",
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
    // The root record tells of a gap, but the tree that leads away from it did not arrive. The number of the last saved
    // commit, which it has too, would say the same.
    name: "gap-is-forgotten-after-a-second-power-cut",
    file: VOLUME,
    find: "  found.hasGap ||= told.seen > 0 && found.here.group <= told.seen\n",
    replace: "",
    also: {
      name: "saved-number-goes-down",
      file: DISK,
      find: "    this.savedGroup = Math.max(this.savedGroup, this.log.group)\n",
      replace: "    this.savedGroup = this.log.group\n",
    },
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
    find: "    if (isDirty(this.w)) this.guarded(() => this.saveChanges(this.takeChanges(), false))\n",
    replace: "    this.guarded(() => this.saveChanges(this.takeChanges(), false))\n",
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
  { ...ONE_FLUSH_LESS, caughtBy: FixedCheck.SAVED, foundIn: FixedSearch.UNFLUSHED_COMMIT },
  {
    // As if one flush more had returned since the last commit.
    name: "blocks-wait-one-flush-less-after-a-mount",
    file: VOLUME,
    find: "  held.fit()\n",
    replace: "  held.flushed()\n  held.fit()\n",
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
    find: "found.hasGap ||= told.seen > 0 &&",
    replace: "found.hasGap ||= (known !== undefined || told.seen > 0) &&",
    caughtBy: FixedCheck.GONE,
    foundIn: FixedSearch.LOST_BEGINNING,
  },
  { ...LEFT_OUT_RECORD_STAYS, caughtBy: FixedCheck.GONE, foundIn: FixedSearch.TREE_WRITTEN_TWICE },
  { ...GAP_NOT_TOLD, caughtBy: FixedCheck.TOLD, foundIn: FixedSearch.BIG_COMMIT },
  {
    // What is left of a first save can lie behind them.
    name: "only-two-segments-tell-of-a-lost-first-save",
    file: ROOT,
    find: "segment * SEGMENT < file.getSize(); segment++)\n    if (!isBlank(",
    replace: "segment < 2; segment++)\n    if (!isBlank(",
    caughtBy: FixedCheck.TOLD,
    foundIn: FixedSearch.BIG_FIRST_SAVE,
  },
  {
    // The log still ends at the gap then, and the next mount leaves out what comes after that.
    name: "change-goes-behind-the-gap",
    file: DISK,
    find: "const copies = this.mustStartOver ? [] : this.takeChanges()\n",
    replace: "const copies = this.takeChanges()\n",
    caughtBy: FixedCheck.SAVED,
    foundIn: FixedSearch.CHANGE_DURING_SYNC,
  },
  {
    // More can wait for the disk then than it has room for.
    name: "programs-write-on-after-the-last-save",
    file: DISK,
    find: "    w[Head.FULL_AT] = Atomics.load(w, Head.CHANGES) - 1\n    Atomics.store(w, Head.FULL, Errno.NOSPC)\n",
    replace: "",
    caughtBy: FixedCheck.ROOM,
    foundIn: FixedSearch.LAST_SAVE_WITHOUT_ROOM,
  },
  {
    name: "only-the-clock-brings-the-next-try",
    file: diskFile("retries.ts"),
    find: "    return this.isRefused && this.isChanged\n",
    replace: "    return false\n",
    caughtBy: FixedCheck.SOON,
    foundIn: FixedSearch.ROOM_AFTER_DELETION,
  },
  {
    name: "deletion-does-not-wake-a-full-disk",
    file: diskFile("disk-loop.ts"),
    find: "const isGathering = unsaved && !disk.retries.waitsForNews\n",
    replace: "const isGathering = unsaved\n",
    caughtBy: FixedCheck.SOON,
    foundIn: FixedSearch.ROOM_AFTER_DELETION,
  },
  {
    // The blocks are written over while a power cut can still bring back the commits that name them.
    name: "flush-while-idle-counts-as-two",
    file: DISK,
    find: "      if (!this.flushAgain()) this.pausedUntil =",
    replace: "      this.held.flushed()\n      if (!this.flushAgain()) this.pausedUntil =",
    caughtBy: FixedCheck.SAVED,
    foundIn: FixedSearch.IDLE_FLUSHES,
  },
  {
    name: "nobody-flushes-while-idle",
    file: DISK,
    find: "    return held.count > space.unused &&",
    replace: "    return held.count < 0 &&",
    caughtBy: FixedCheck.SOON,
    foundIn: FixedSearch.IDLE_FLUSHES,
  },
  {
    // The log since that tree began takes whole segments, and nothing gives them back in time.
    name: "one-tree-has-to-do-for-all-of-the-log",
    file: DISK,
    find: "    if (this.w[Head.FAILED] === 0 && this.begin()) this.finishTree()\n",
    replace: "    else if (this.begin()) this.finishTree()\n",
    caughtBy: FixedCheck.ROOM,
    foundIn: FixedSearch.ONE_MORE_TREE,
  },
]
export const leftOutMutants: readonly SuiteMutant[] = [LEFT_OUT_RECORD_STAYS]
