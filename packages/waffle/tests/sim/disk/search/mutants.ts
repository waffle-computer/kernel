import type { SuiteMutant } from "../../engine.ts"
import { FREED_BLOCK_USED, OWN_RECORD_STRANGE, tornMutants } from "../mutants.ts"
import { diskFile, tableFile } from "../sources.ts"
import { FixedCheck, LateCheck, LeftOutCheck, RootCheck, TurnCheck } from "./checks.ts"
import { FixedSearch } from "./fixed-input.ts"
import type { SearchMutant } from "./suite.ts"

const DISK = diskFile("disk.ts")
const ROOT = diskFile("root.ts")
const VOLUME = diskFile("volume.ts")
const FLUSHES = diskFile("flushes.ts")
const HELD = diskFile("held.ts")
const LOG = diskFile("segment-log.ts")
const LOOP = diskFile("disk-loop.ts")

/** While the browser has not answered, and only with the room that is there. */
const SAVE_WHILE_BUSY = "    disk.save(true, true)\n"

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
  find: "from: isThereFrom(this.flushes + 1, this.apart) })",
  replace: "from: isThereFrom(this.flushes, this.apart) })",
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

/** Each with the short history that finds it, or with several. */
export interface FixedMutant extends SearchMutant {
  readonly foundIn: FixedSearch
  readonly alsoIn?: readonly FixedSearch[]
}
/** The disk Worker flushes while nobody waits. */
const IDLE_FLUSH = "        this.flushAgain()\n      } catch (error) {\n"
/** From the first of these flushes on, something is left out, and every sync is answered as before. */
const afterIdleFlush = (name: string, find: string, replace: string): SearchMutant => ({
  name,
  file: DISK,
  find: IDLE_FLUSH,
  replace: `        Object.assign(this, { wasIdle: true })\n${IDLE_FLUSH}`,
  also: { name, file: DISK, find, replace },
  caughtBy: FixedCheck.SAVED,
})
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
    // The first save, and the blocks that the commit before it gave up: neither alone does any harm.
    name: "everything-waits-for-one-flush-less",
    file: FLUSHES,
    find: "flush + apart\n",
    replace: "flush + apart - 1\n",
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
    find: "const copies = hasChanges ? this.takeChanges() : []\n",
    replace: "const copies = this.takeChanges()\n",
    caughtBy: FixedCheck.SAVED,
    foundIn: FixedSearch.CHANGE_DURING_SYNC,
  },
  {
    // More can wait for the disk then than it has room for.
    name: "programs-write-on-after-the-last-save",
    file: DISK,
    find: "    this.answers.refuse(Errno.NOSPC, true)\n",
    replace: "",
    caughtBy: FixedCheck.ROOM,
    foundIn: FixedSearch.LAST_SAVE_WITHOUT_ROOM,
  },
  {
    name: "only-the-clock-brings-the-next-try",
    file: diskFile("retries.ts"),
    find: "    return this.answers.isRefused && this.isChanged\n",
    replace: "    return false\n",
    caughtBy: FixedCheck.SOON,
    foundIn: FixedSearch.ROOM_AFTER_DELETION,
  },
  {
    name: "deletion-does-not-wake-a-full-disk",
    file: LOOP,
    find: "const isGathering = unsaved && !disk.retries.waitsForNews\n",
    replace: "const isGathering = unsaved\n",
    caughtBy: FixedCheck.SOON,
    foundIn: FixedSearch.ROOM_AFTER_DELETION,
  },
  {
    // The blocks are written over while a power cut can still bring back the commits that name them.
    name: "flush-while-idle-counts-as-two",
    file: DISK,
    find: IDLE_FLUSH,
    replace: `        this.held.flushed()\n${IDLE_FLUSH}`,
    caughtBy: FixedCheck.SAVED,
    foundIn: FixedSearch.IDLE_FLUSHES,
  },
  {
    ...afterIdleFlush(
      "saves-after-an-idle-flush-are-not-in-the-log",
      "      if (isCommit) this.append()\n",
      `      if (isCommit && !("wasIdle" in this)) this.append()
      else if (isCommit) this.unlogged = []\n`,
    ),
    foundIn: FixedSearch.IDLE_FLUSHES,
  },
  {
    ...afterIdleFlush(
      "contents-after-an-idle-flush-are-not-written",
      "    this.space.write(this.staging.subarray(0, count * PAGE), block)\n",
      `    if (!("wasIdle" in this))
      this.space.write(this.staging.subarray(0, count * PAGE), block)\n`,
    ),
    foundIn: FixedSearch.IDLE_FLUSHES,
  },
  {
    // The next program has to make the others, and waits for them.
    name: "one-flush-while-idle-and-then-none",
    file: DISK,
    find: IDLE_FLUSH,
    replace:
      "        this.flushAgain()\n        this.freeAt = performance.now() + 3_600_000\n      } catch (error) {\n",
    caughtBy: FixedCheck.SOON,
    foundIn: FixedSearch.IDLE_FLUSHES,
  },
  {
    name: "sync-is-never-answered",
    file: diskFile("answers.ts"),
    find: "    Atomics.store(w, Head.SYNC_DONE, want)\n",
    replace: "",
    caughtBy: FixedCheck.SOON,
    foundIn: FixedSearch.IDLE_FLUSHES,
  },
  {
    // Every sync is answered as if there had been one.
    name: "no-flush-once-the-file-is-back",
    file: DISK,
    find: "    this.isOurs = false\n",
    replace: "    this.isOurs = false\n    Object.assign(this, { isBack: true })\n",
    also: {
      name: "no-flush-once-the-file-is-back",
      file: DISK,
      find: "      this.space.file.flush()\n",
      replace: `      if (!("isBack" in this)) this.space.file.flush()\n`,
    },
    caughtBy: FixedCheck.SAVED,
    foundIn: FixedSearch.LAST_SAVE_WITHOUT_ROOM,
  },
  {
    // In all of these a program is told that something is saved, and only a power cut shows that it is not.
    name: "only-the-first-flush-of-a-mount-is-made",
    file: DISK,
    find: "      this.space.file.flush()\n",
    replace: "      if (this.flushes === 0) this.space.file.flush()\n",
    caughtBy: FixedCheck.SAVED,
    foundIn: FixedSearch.BIG_FIRST_SAVE,
    alsoIn: [
      FixedSearch.CHANGE_DURING_SYNC,
      FixedSearch.LAST_SAVE_WITHOUT_ROOM,
      FixedSearch.ROOM_AFTER_DELETION,
      FixedSearch.IDLE_FLUSHES,
      FixedSearch.ONE_MORE_TREE,
      FixedSearch.PAGE_WITHOUT_TIME,
    ],
  },
  {
    name: "nobody-flushes-while-idle",
    file: DISK,
    find: "    return this.held.count > this.space.unused &&",
    replace: "    return this.held.count < 0 &&",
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
  {
    // The site's data can be gone by then. Writes and flushes would go on without an error.
    name: "any-answer-counts-while-the-page-has-no-time",
    file: LOOP,
    find: "    const trustedUntil = this.askedAt + ASK_EVERY_MS\n",
    replace: "    const trustedUntil = Infinity\n",
    caughtBy: FixedCheck.TRUST,
    foundIn: FixedSearch.PAGE_WITHOUT_TIME,
  },
  {
    // Whoever wants to add something asks with a sync, and takes that answer for a full disk.
    name: "disk-is-called-full-while-the-page-has-no-time",
    file: DISK,
    find: " || !this.hasTakenOver || w[Head.FULL] !== 0) return false\n",
    replace: " || !this.hasTakenOver) return false\n",
    caughtBy: FixedCheck.ROOM,
    foundIn: FixedSearch.PAGE_WITHOUT_TIME,
  },
  {
    // For what programs could write later.
    name: "file-grows-while-the-page-has-no-time",
    file: LOOP,
    find: SAVE_WHILE_BUSY,
    replace: "    disk.save(true)\n",
    caughtBy: FixedCheck.SOON,
    foundIn: FixedSearch.PAGE_WITHOUT_TIME,
  },
  {
    // The next save after the answer brings all of it, so only a power cut before that shows it.
    name: "sync-is-answered-without-a-save-while-the-page-has-no-time",
    file: LOOP,
    find: SAVE_WHILE_BUSY,
    replace: "",
    caughtBy: FixedCheck.SAVED,
    foundIn: FixedSearch.PAGE_WITHOUT_TIME,
  },
]
export const leftOutMutants: readonly SuiteMutant[] = [LEFT_OUT_RECORD_STAYS]
