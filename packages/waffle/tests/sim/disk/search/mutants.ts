import type { SuiteMutant } from "../../engine.ts"
import { FREED_BLOCK_USED, OWN_RECORD_STRANGE, tornMutants } from "../mutants.ts"
import { diskFile, kernelFile } from "../sources.ts"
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
const TRUSTED_UNTIL = "    const trustedUntil = this.askedAt + ASK_EVERY_MS\n"

/** From how many flushes on the newest record can be left as the only one, in the eyes of whoever has just opened the volume. */
const IS_THERE = "    const isThere = isThereFrom(1)\n"

/** Every page that is read loses its last word. */
const LAST_WORD_LOST: SuiteMutant = {
  name: "last-word-of-a-page-is-lost",
  file: kernelFile("core", "disk", "pages.ts"),
  find: "      const count = this.readable(expected)\n",
  replace: `      const count = this.readable(expected)
      for (let i = 1; i <= count; i++) this.incomingWords[i * PAGE_WORDS - 1] = 0
`,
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
    find: "  if (whole.length > 0)\n    return {",
    replace: `  if (has(Slot.FOREIGN) && whole[0]?.[R.GENERATION] === 1)
    throw new VolumeError(Trouble.FOREIGN, "this file is not a volume")
  if (whole.length > 0)
    return {`,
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
  find: "    if (!this.flushUntil(() => this.root.isLasting)) return false\n",
  replace: "",
  caughtBy: LeftOutCheck.KEEPS,
}
export const fixedMutants: readonly FixedMutant[] = [
  {
    name: "log-group-wraps",
    file: LOG,
    find: "if (this.here.group >= LAST_GROUP || this.cannotStartOver) throw",
    replace: "if (this.cannotStartOver) throw",
    caughtBy: FixedCheck.SAVED,
    foundIn: FixedSearch.LAST_GROUP,
  },
  {
    name: "file-number-wraps",
    file: diskFile("loss.ts"),
    find: "Math.min(LAST_FILE + 1, next + NUMBERS_LEFT_OUT)",
    replace: "next + NUMBERS_LEFT_OUT",
    caughtBy: FixedCheck.ROOM,
    foundIn: FixedSearch.LAST_NUMBER,
  },
  {
    // As if a power cut had been here only where the mount itself finds a gap. A wiped commit leaves nothing to find.
    name: "wiped-commit-comes-back",
    file: DISK,
    find: "    if (this.canSettle && !this.flushUntil(() => this.root.isSettled)) return false\n",
    replace: "    if (this.canSettle) this.hasTakenOver = true\n",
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
    find: "  const plan = recoveryOf({",
    replace: `  found.isCut ||= known !== undefined && found.here.group <= told.seen
  const plan = recoveryOf({`,
    caughtBy: FixedCheck.GONE,
    foundIn: FixedSearch.LOST_BEGINNING,
  },
  { ...LEFT_OUT_RECORD_STAYS, caughtBy: FixedCheck.GONE, foundIn: FixedSearch.TREE_WRITTEN_TWICE },
  {
    // Commits go to a segment while the only one that leads there can still be missing.
    name: "next-segment-is-used-at-once",
    file: DISK,
    find: "    return !isCommit || this.flushUntil(() => this.log.isReady(this.flushes))\n",
    replace: "    return true\n",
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
    // It can lie in the last one too, when the file is full.
    name: "last-segment-does-not-tell-of-a-lost-first-save",
    file: ROOT,
    find: "segment * SEGMENT < file.getSize(); segment++)\n    if (!isBlank(",
    replace: "(segment + 1) * SEGMENT < file.getSize(); segment++)\n    if (!isBlank(",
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
      "        this.flushAgain()\n        this.aheadAt = performance.now() + 3_600_000\n      } catch (error) {\n",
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
    find: "    return this.canFlushAhead && this.held.count > this.space.unused\n",
    replace: "    return false\n",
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
    find: TRUSTED_UNTIL,
    replace: "    const trustedUntil = Infinity\n",
    caughtBy: FixedCheck.TRUST,
    foundIn: FixedSearch.PAGE_WITHOUT_TIME,
  },
  {
    // From the one that the browser may never answer.
    name: "trust-counts-from-the-open-question",
    file: LOOP,
    find: TRUSTED_UNTIL,
    replace: "    const trustedUntil = performance.now() + ASK_EVERY_MS\n",
    caughtBy: FixedCheck.TRUST,
    foundIn: FixedSearch.PAGE_WITHOUT_TIME,
  },
  {
    // Before the disk Worker has looked, or could look, whether there is room by now.
    name: "calls-do-not-ask-whether-there-is-room",
    file: DISK,
    find: "    this.answers.refuse(Errno.NOSPC, true)\n",
    replace: "    this.answers.refuse(Errno.NOSPC, false)\n",
    caughtBy: FixedCheck.ROOM,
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
  {
    // Its place in the file is used again while a power cut can still leave nothing newer.
    name: "first-record-counts-as-old-at-once",
    file: ROOT,
    find: " = older[R.GENERATION] === 1 ? isThereFrom(0) : 0\n",
    replace: " = 0\n",
    caughtBy: FixedCheck.SAVED,
    foundIn: FixedSearch.YOUNG_FIRST_RECORD,
  },
  {
    // A person knows of a loss, so the record changes. It went over the only one that is there for sure, or over the older one
    // while the tree of the newest could still be missing.
    name: "changed-record-does-not-wait-for-the-mark",
    file: DISK,
    find: "    if (this.isOurs || this.hasTakenOver) this.root.write(this.savedGroup)\n",
    replace: "    this.root.write(this.savedGroup)\n",
    caughtBy: FixedCheck.SAVED,
    foundIn: FixedSearch.YOUNG_FIRST_RECORD,
    alsoIn: [FixedSearch.DISMISSED_LOSS],
  },
  {
    // The first tab ended before its first flush, and the first flush of the next one can be the first that has the only record.
    name: "only-record-counts-as-old-one-flush-early",
    file: ROOT,
    find: IS_THERE,
    replace: "    const isThere = older ? isThereFrom(1) : isRecordThereFrom(1)\n",
    caughtBy: FixedCheck.SAVED,
    foundIn: FixedSearch.YOUNG_FIRST_RECORD,
  },
  {
    // Under the newest one can be a record without its tree. Only the tab that wrote over it knew that, and it is gone.
    name: "newest-record-is-trusted-to-lie-over-a-good-one",
    file: ROOT,
    find: IS_THERE,
    replace: "    const isThere = older ? isRecordThereFrom(1) : isThereFrom(1)\n",
    caughtBy: FixedCheck.SAVED,
    foundIn: FixedSearch.TORN_MARK,
  },
  {
    // A commit that was wiped just now can come back after a power cut, and what comes after it is there.
    name: "first-save-does-not-wait-for-its-flushes",
    file: ROOT,
    find: "      this.isAgreed &&\n      this.isNewestSafe &&\n",
    replace: "      this.isAgreed &&\n",
    caughtBy: FixedCheck.GONE,
    foundIn: FixedSearch.WIPED_COMMIT,
  },
  {
    // Also a tab that only looks would write its mark.
    name: "flushes-ahead-write-the-mark",
    file: DISK,
    find: "        this.flushAgain()\n      } catch (error) {\n        if (!(error instanceof NotWritten)) throw error\n        this.aheadAt",
    replace:
      "        this.claim()\n        this.flushAgain()\n      } catch (error) {\n        if (!(error instanceof NotWritten)) throw error\n        this.aheadAt",
    caughtBy: FixedCheck.LOOKS,
    foundIn: FixedSearch.AHEAD_WITHOUT_MARK,
  },
  {
    // Whoever comes back finds its contents cut off, and all that it hasn't saved is lost.
    name: "file-gets-shorter-without-the-mark",
    file: DISK,
    find: "    if (hasRoom && (isAllOurs || this.hasTakenOver)) this.space",
    replace: "    if (hasRoom) this.space",
    caughtBy: FixedCheck.LOOKS,
    foundIn: FixedSearch.AHEAD_WITHOUT_MARK,
  },
  {
    // The checksum fits, because it is made of what is written.
    name: "last-page-of-a-run-is-the-one-before",
    file: DISK,
    find: "      const from = (this.at.page + page * PAGE_WORDS) * 4\n",
    replace: `      const isLast = count > 1 && i === count - 1
      const from = (this.at.page + (isLast ? copies[first + i - 1]!.page : page) * PAGE_WORDS) * 4
`,
    caughtBy: FixedCheck.SAVED,
    foundIn: FixedSearch.ONE_MORE_TREE,
  },
  {
    // Whoever writes in the middle of the last save is not kept from it, only whoever does so after it.
    name: "programs-write-on-during-the-last-flush",
    file: DISK,
    find: "      this.refuse(this.makeSure())\n      this.letNobodyAdd()\n",
    replace: "      this.refuse(this.makeSure())\n",
    caughtBy: FixedCheck.ROOM,
    foundIn: FixedSearch.LAST_SAVE_WITHOUT_ROOM,
  },
  {
    // Contents of a first save can be anywhere in a segment.
    name: "only-the-start-of-a-segment-tells-of-a-lost-first-save",
    file: ROOT,
    find: "  const words = new Int32Array(SEGMENT / 4)\n  for (let segment = 0;",
    replace: "  const words = new Int32Array(PAGE)\n  for (let segment = 0;",
    caughtBy: FixedCheck.TOLD,
    foundIn: FixedSearch.BIG_FIRST_SAVE,
  },
  {
    // The first mount after it says so. The next ones have a root record, and that says nothing.
    name: "loss-of-all-is-told-once",
    file: VOLUME,
    find: "  writeLoss(words, loss)\n  const tree = new Tree(",
    replace: "  const tree = new Tree(",
    caughtBy: FixedCheck.TOLD,
    foundIn: FixedSearch.BIG_FIRST_SAVE,
  },
]
export const leftOutMutants: readonly SuiteMutant[] = [LEFT_OUT_RECORD_STAYS]
