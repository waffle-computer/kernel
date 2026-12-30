import { Item } from "../../../store/disk/items.ts"
import { N, SLOT_WORDS } from "../../../store/disk/node.ts"
import { R } from "../../../store/disk/root.ts"
import { DiskCheck, OrderCheck } from "./checks.ts"
import type { CaseName } from "./cases.ts"
import { type SuiteMutant } from "../engine.ts"
import { coreFile, diskFile, tableFile } from "./sources.ts"

const DISK = diskFile("disk.ts")
const ASIDE = diskFile("aside.ts")
const LOG = diskFile("segment-log.ts")
const TREES = diskFile("trees.ts")
const FILES = coreFile("combined", "files.ts")
const RECOVERY = diskFile("loss.ts")
const VOLUME = diskFile("volume.ts")
const ROOT = diskFile("root.ts")
/** No volume that is young opens with it, so among the faults for a disk without order it would find nothing new. */
export const youngVolumeRefused = {
  name: "whole-first-record-counts-as-torn",
  file: ROOT,
  find: "  if (words[R.SUM] !== checksum(words, 0, R.SUM, SUM_SEED)) return Slot.TORN\n",
  replace:
    "  if (words[R.GENERATION] === 1 || words[R.SUM] !== checksum(words, 0, R.SUM, SUM_SEED)) return Slot.TORN\n",
}
/** The browser stopped after two bytes of the very first record. */
export const cutNameRefused: SuiteMutant = {
  name: "piece-of-the-name-is-refused",
  file: ROOT,
  find: "  return isCut && record.subarray(1).every((word) => word === 0)\n",
  replace: "  return isCut && false\n",
  caughtBy: DiskCheck.OPENS,
}
/** The disk has lost its length with its records, so it ends with a write that did arrive. */
export const shortVolumeRefused: SuiteMutant = {
  name: "new-volume-without-its-length-refused",
  file: ROOT,
  find: "file.getSize() % Int32Array.BYTES_PER_ELEMENT === 0\n",
  replace: "file.getSize() % SEGMENT === 0\n",
  caughtBy: OrderCheck.OPENS,
}
const LAST_IS_WHOLE = "    return contentsLeft([group]).every(isPresent)\n  }\n"
/**
 * As repairs of `Known.PAGES_TO_COME` and `Known.PAGES_WITHOUT_NAME` that go too far, so that a real loss is not told. Random
 * runs hardly ever get there: about one of 4,000 seeds has a file there at all whose contents are still being brought.
 */
export const LastCommitFault = {
  /** As soon as the contents of any file are still being brought, nobody misses a page of the last commit. */
  ANY_TO_COME: "no-page-is-missed-beside-a-file-to-come",
  /** Whether they are is asked before the last commit is there, which can have the last of them. */
  ASKED_TOO_EARLY: "last-pages-of-a-file-are-not-missed",
  /** As soon as there is any file without a name, nobody misses a page of the last commit. */
  ANY_WITHOUT_NAME: "no-page-is-missed-beside-a-file-without-a-name",
} as const
export const lastCommitMutants: readonly SuiteMutant[] = [
  {
    name: LastCommitFault.ANY_TO_COME,
    file: VOLUME,
    find: LAST_IS_WHOLE,
    replace: `    return hasSource() || contentsLeft([group]).every(isPresent)
  }
  const hasSource = (): boolean => {
    let isThere = false
    index.tree.scan(0, 0, 0, (_file, kind) => {
      isThere ||= kind === ${Item.TEXT}
      return true
    })
    return isThere
  }
`,
    caughtBy: OrderCheck.TELLS,
  },
  {
    name: LastCommitFault.ASKED_TOO_EARLY,
    file: VOLUME,
    find: LAST_IS_WHOLE,
    replace: `    return pagesOf(group).every(
      ([number, run]) =>
        index.tree.find(number, ${Item.TEXT}, 0) || isPresent(run),
    )
  }
  const pagesOf = (group: Int32Array): [number, Run][] => {
    const last = new Index(Tree.inMemory())
    last.apply(group, { placed: () => {}, freed: () => {} })
    const pages: [number, Run][] = []
    last.eachBlock((number, _page, block, sum) => void pages.push([number, { block, sums: [sum] }]))
    return pages
  }
`,
    caughtBy: OrderCheck.TELLS,
  },
  {
    name: LastCommitFault.ANY_WITHOUT_NAME,
    file: VOLUME,
    find: LAST_IS_WHOLE,
    replace: `    return index.orphans().length > 0 || contentsLeft([group]).every(isPresent)
  }
`,
    caughtBy: OrderCheck.TELLS,
  },
]
const RECORD_WRITTEN = "this.file, bytes, place * PAGE"
const FLUSHES = "      this.space.file.flush()\n"
/** Some flushes after a tab has found a volume, a saved block of a file is written over. */
const writesOver = (block: number, isMeant: string): string =>
  `      if (this.flushes === 5 && !this.volume.isNew && ${isMeant})
        this.space.file.write(new Uint8Array(PAGE).fill(7), { at: ${block} * PAGE })
${FLUSHES}`
const HAS_ALL = "    hasAll &&= sizeOf(pieces) === run.sums.length * PAGE\n"
const LOOKS_AGAIN = "contentsAt(file, run, LOOKS_MOST)"
const TELLS_DOUBT = "    this.tellDoubt()\n    return true\n"
const NEEDS_RECORD = "    this.root.mustConfirm(this.log.group)\n"
/** Both records can be left as they are only when they confirm the last commit. */
const RECORD_FIRST = " || !this.isConfirmed) return false\n"
const LAST_IS_SAVED = "    const isLastSaved = this.log.group <= this.savedGroup\n"
const OWN_BLOCK_FAILS =
  '    if (isInDoubt && this.flushes > 0) throw new NotWritten(Errno.IO, "a block cannot be read")\n'
/** Since when changes are missing, in the two words of a time. */
const GAP_TIME = "    const since = found.isHurt ? beforeLast : latest\n"
/** The same when nobody knows whether something is missing. */
const DOUBT_TIME = "  const doubtSince = hasUnread ? beforeLast : latest\n"
const gapTold = (words: string): string =>
  `  const since = (found.isHurt ? beforeLast : latest).map((word, i) => (${words}))\n`
/** What an owner writes again before its first commit. */
const [UNLOGGED_AGAIN, LAST_AGAIN] = [
  "writeAgain(file, contentsLeft(unlogged))",
  "writeAgain(file, last ? contentsLeft([last]) : [])",
]

/** The mark of a new owner got there, although its write threw. */
export const OWN_RECORD_STRANGE: SuiteMutant = {
  name: "own-record-counts-as-a-strange-one",
  file: ROOT,
  find: "    const hasLanded = tried !== undefined && isSame(now[tried]!, attempt!)\n",
  replace: "    const hasLanded = false\n",
  caughtBy: DiskCheck.GOES_ON,
}
/** A power cut can go back to a commit that still names it. */
export const FREED_BLOCK_USED: SuiteMutant = {
  name: "freed-block-used-at-once",
  file: diskFile("held.ts"),
  find: "from: isThereFrom(this.flushes + 1, this.apart) })",
  replace: "from: this.flushes + 1 })",
  caughtBy: OrderCheck.STATE,
}
/** The names of its files are gone, and no mount knows of them any more. */
export const FOLDER_FIRST: DiskDefect = {
  name: "folder-goes-before-its-files",
  file: diskFile("sweep.ts"),
  find: "      putInode(out, file, withoutName(inode))\n",
  replace: "      out.push(Record.DROP, file)\n",
  caughtBy: DiskCheck.STATE,
  foundIn: "an-old-folder-is-freed-between-power-cuts",
}
/** After a save that was cut off, the tree still has the old places of what the save has written. */
export const OLD_TREE_READ: SuiteMutant = {
  name: "reads-from-a-tree-that-lacks-changes",
  file: diskFile("disk-loads.ts"),
  find: "    if (!source.updateTree(ino)) return -Errno.IO\n",
  replace: "",
  caughtBy: DiskCheck.CONTENTS,
}
const GAP_NOT_TOLD: SuiteMutant = {
  name: "gap-not-told",
  file: LOG,
  find: "    reader.isCut = saved > group || reader.later.seen > group + 1\n",
  replace: "    reader.isCut = saved > group\n",
  caughtBy: OrderCheck.TELLS,
}

export interface DiskDefect extends SuiteMutant {
  /** A directed case that shows it. */
  readonly foundIn: CaseName
  /** Others that have to show it too. */
  readonly alsoIn?: readonly CaseName[]
  /** Where a case harms blocks, it flips a bit of this word in each. Most words of a block are nothing that this defect would show. */
  readonly harmedWord?: number
}
/** Where a block of the map of used blocks says which one comes after it: `M.NEXT` in `space-map.ts`. */
const NEXT_OF_MAP = 3
/** Which file the second item of a node belongs to. */
const FILE_OF_SECOND_ITEM = N.SLOTS + SLOT_WORDS

/** Defects that the suite has to find. Each breaks one step that keeps saved data safe. */
export const mutants: readonly DiskDefect[] = [
  {
    name: "last-commit-unchecked",
    file: LOG,
    find: "    const isHurt = !isWhole(last)\n",
    replace: "    const isHurt = !isWhole(last) && false\n",
    caughtBy: DiskCheck.STATE,
    foundIn: "rejected-commit-comes-back",
    alsoIn: ["rejected-long-commit-comes-back"],
  },
  {
    name: "block-reused-too-early",
    file: DISK,
    find: "      this.freed.push(block)\n",
    replace: "      this.space.release(block)\n",
    caughtBy: DiskCheck.STATE,
    foundIn: "refused-commit-frees-nothing",
  },
  {
    // The log goes on from where it is when the tree is done, not from where it was when the tree was begun.
    name: "commit-missing-from-new-tree",
    file: TREES,
    find: `          [place.segment * SEGMENT_BLOCKS + place.at / PAGE, place.group, place.sum],
          R.LOG_BLOCK,
`,
    replace: `          [
            this.volume.log.place.segment * SEGMENT_BLOCKS + this.volume.log.place.at / PAGE,
            this.volume.log.place.group,
            this.volume.log.place.sum,
          ],
          R.LOG_BLOCK,
`,
    caughtBy: DiskCheck.STATE,
    foundIn: "tree-takes-a-block-just-freed",
  },
  FOLDER_FIRST,
  {
    name: "failed-flush-counts-as-done",
    file: DISK,
    find: `      if (this.unlogged.length === 0) Atomics.store(this.w, Head.FAILED, Failed.IN_DOUBT)
      failForGood(this.w)
      console.error("flush failed", error)
      return false
`,
    replace: "",
    caughtBy: DiskCheck.OPENS,
    foundIn: "tree-forgotten-by-failed-flush",
  },
  {
    name: "next-place-not-wiped",
    file: LOG,
    find: "    this.space.writeAt(new Uint8Array(PAGE), segment * SEGMENT + at)\n",
    replace: "",
    caughtBy: DiskCheck.STATE,
    foundIn: "wipe-is-lost",
    alsoIn: ["rejected-commit-comes-back", "rejected-long-commit-comes-back"],
  },
  {
    name: "built-on-unsaved-commit",
    file: DISK,
    find: "  private isProven = false\n",
    replace: "  private isProven = true\n",
    caughtBy: DiskCheck.OPENS,
    foundIn: "sync-after-failed-second-flush",
  },
  {
    name: "last-commit-not-written-again",
    file: VOLUME,
    find: LAST_AGAIN,
    replace: "true",
    caughtBy: DiskCheck.OPENS,
    foundIn: "sync-after-failed-flush",
  },
  {
    // A block that the device does not give at the first look is left out, and the page hears of a loss that is none.
    name: "last-commit-read-only-once",
    file: VOLUME,
    find: LOOKS_AGAIN,
    replace: "contentsAt(file, run)",
    caughtBy: DiskCheck.REPLIES,
    foundIn: "commit-written-again-reads-twice",
  },
  {
    name: "last-commit-read-only-twice",
    file: VOLUME,
    find: LOOKS_AGAIN,
    replace: "contentsAt(file, run, 2)",
    caughtBy: DiskCheck.REPLIES,
    foundIn: "commit-written-again-stays-unreadable",
  },
  {
    // For one block that the device does not give, the store gives up those beside it.
    name: "whole-run-given-up",
    file: VOLUME,
    find: `    const pieces = ${LOOKS_AGAIN}\n`,
    replace: `    let pieces: readonly Piece[] | undefined = []
    for (let looks = 0; looks < LOOKS_MOST; looks++) {
      try {
        pieces = readRun(file, run)
        break
      } catch (error) {
        if (!(error instanceof Unreadable)) throw error
      }
    }
`,
    caughtBy: DiskCheck.REPLIES,
    foundIn: "one-of-three-stays-unreadable",
  },
  {
    // What comes behind the first file with such a block is not written again.
    name: "files-behind-an-unreadable-block-given-up",
    file: VOLUME,
    find: HAS_ALL,
    replace: `${HAS_ALL}    if (!hasAll) break\n`,
    caughtBy: DiskCheck.STATE,
    foundIn: "first-of-two-files-stays-unreadable",
  },
  {
    name: "only-the-last-file-can-be-in-doubt",
    file: VOLUME,
    find: HAS_ALL,
    replace: HAS_ALL.replace("&&=", "="),
    caughtBy: DiskCheck.OPENS,
    foundIn: "first-of-two-files-stays-unreadable",
  },
  {
    // Once the page has heard of a block, it can be lost for any other reason.
    name: "block-lost-after-it-was-written-again",
    file: DISK,
    find: FLUSHES,
    replace: writesOver(3, "this.doubt === undefined"),
    caughtBy: DiskCheck.STATE,
    foundIn: "block-in-doubt-is-written-again",
  },
  {
    name: "twin-of-a-block-in-doubt-lost",
    file: DISK,
    find: FLUSHES,
    replace: writesOver(2, "this.doubt !== undefined"),
    caughtBy: DiskCheck.STATE,
    foundIn: "block-in-doubt-has-a-twin",
  },
  {
    name: "unreadable-block-left-out-in-silence",
    file: DISK,
    find: TELLS_DOUBT,
    replace: "    return true\n",
    caughtBy: DiskCheck.OPENS,
    foundIn: "commit-written-again-stays-unreadable",
    alsoIn: ["own-commit-stays-unreadable"],
  },
  {
    // Here the disk has never had the block, so its file lacks something as soon as nobody has said so.
    name: "missing-contents-left-out-in-silence",
    file: DISK,
    find: TELLS_DOUBT,
    replace: "    return true\n",
    caughtBy: DiskCheck.STATE,
    foundIn: "contents-that-never-came-cannot-be-read",
  },
  {
    // One of two missing blocks is not there for certain, but the mount asks only whether it could read the other.
    name: "one-refused-block-is-enough-for-a-commit",
    file: VOLUME,
    find: "  return each.every((pieces) => pieces !== undefined) ? each.flat() : undefined\n",
    replace: "  return each.flatMap((pieces) => pieces ?? [])\n",
    caughtBy: DiskCheck.STATE,
    foundIn: "contents-that-never-came-cannot-all-be-read",
  },
  {
    // Nothing was changed at that moment, but a change from before that would fit too.
    name: "doubt-told-with-an-older-time",
    file: DISK,
    find: "    this.doubt = this.volume.beforeLast\n",
    replace:
      "    this.doubt = this.volume.beforeLast.map((word, i) => (i === 0 ? word - 1_000_000 : word))\n",
    caughtBy: DiskCheck.REPLIES,
    foundIn: "commit-written-again-stays-unreadable-after-a-look",
    alsoIn: [
      "commit-written-again-stays-unreadable",
      "block-of-a-deleted-file-stays-unreadable-after-a-look",
    ],
  },
  {
    // Whatever block it is, the page has heard of it long ago when another file has it by then.
    name: "doubt-told-only-in-a-young-volume",
    file: DISK,
    find: TELLS_DOUBT,
    replace: "    if (this.log.group < 4) this.tellDoubt()\n    return true\n",
    caughtBy: DiskCheck.OPENS,
    foundIn: "block-in-doubt-is-used-again",
    alsoIn: ["block-in-doubt-is-used-again-unasked", "block-that-is-gone-is-used-again"],
  },
  {
    // The next flush could be one for changes of this mount.
    name: "doubt-told-before-the-first-flush",
    file: DISK,
    find: "    if (!this.flush()) return false\n    this.isProven = true\n",
    replace: "    if (!isInDoubt && !this.flush()) return false\n    this.isProven = true\n",
    caughtBy: DiskCheck.REPLIES,
    foundIn: "commit-written-again-stays-unreadable",
  },
  {
    name: "doubt-told-after-the-answer",
    file: DISK,
    find: TELLS_DOUBT,
    // Just before the second answer.
    replace: `    const { answer } = this
    let answers = 0
    this.answer = (want) => {
      if (++answers === 2) this.tellDoubt()
      return answer.call(this, want)
    }
    return true
`,
    caughtBy: DiskCheck.OPENS,
    foundIn: "commit-written-again-stays-unreadable",
  },
  {
    name: "doubt-told-of-an-older-commit",
    file: DISK,
    find: "    this.doubt = this.volume.beforeLast\n",
    replace: "    this.doubt = new Int32Array(this.index.latest.length)\n",
    caughtBy: DiskCheck.REPLIES,
    foundIn: "commit-written-again-stays-unreadable",
  },
  {
    // The time of the doubtful commit itself. Changes from before that can be missing.
    name: "doubt-told-with-a-later-time",
    file: DISK,
    find: "    this.doubt = this.volume.beforeLast\n",
    replace: "    this.doubt = this.index.latest.slice()\n",
    caughtBy: DiskCheck.REPLIES,
    foundIn: "commit-written-again-stays-unreadable",
  },
  {
    // The commit that the mount has found may be missing, and the page doesn't hear that: every sync fails instead.
    name: "found-commit-fails-for-good",
    file: DISK,
    find: OWN_BLOCK_FAILS,
    replace: OWN_BLOCK_FAILS.replace(" && this.flushes > 0", ""),
    caughtBy: DiskCheck.REPLIES,
    foundIn: "commit-written-again-stays-unreadable",
    alsoIn: ["own-commit-stays-unreadable"],
  },
  {
    name: "last-commit-counts-as-saved",
    file: DISK,
    find: LAST_IS_SAVED,
    replace: "    const isLastSaved = true\n",
    caughtBy: DiskCheck.OPENS,
    foundIn: "commit-written-again-stays-unreadable",
  },
  {
    // The record that keeps a commit without one of its blocks goes to the disk beside the first new contents.
    name: "doubtful-commit-counts-as-settled",
    file: ROOT,
    find: RECORD_FIRST,
    replace: ") return false\n",
    caughtBy: DiskCheck.OPENS,
    foundIn: "first-contents-after-a-doubt-arrive-alone",
    alsoIn: ["first-contents-after-a-doubt-that-was-seen"],
  },
  {
    // It waits for its record only as long as the page has something to say.
    name: "record-comes-first-only-until-the-doubt-was-seen",
    file: DISK,
    find: "    this.doubt = undefined\n    if (this.loss) {\n",
    replace: "    this.doubt = undefined\n    this.root.mustConfirm(0)\n    if (this.loss) {\n",
    caughtBy: DiskCheck.OPENS,
    foundIn: "first-contents-after-a-doubt-that-was-seen",
  },
  {
    // The page has heard of an older loss, so the store has nothing to tell it.
    name: "record-comes-first-only-when-the-doubt-is-told",
    file: DISK,
    find: NEEDS_RECORD,
    replace: "    if (!this.loss) this.root.mustConfirm(this.log.group)\n",
    caughtBy: DiskCheck.STATE,
    foundIn: "first-contents-after-a-doubt-in-a-volume-with-a-loss",
  },
  {
    // An `fsync` answers 0 as soon as one record confirms the last commit, and the device may not give that one again.
    name: "sync-answers-with-one-record-that-confirms",
    file: DISK,
    find: "    return this.claim() && this.flush() && this.flushUntil(() => this.root.isConfirmed)\n",
    replace: "    return this.claim() && this.flush()\n",
    // Both warnings give the same time. The missing saved change is the first violation.
    caughtBy: DiskCheck.STATE,
    foundIn: "newest-record-unread-after-a-doubt",
  },
  {
    // The kernel answers a second program by itself while the first one still waits for the other record.
    name: "kernel-answers-with-one-record-that-confirms",
    file: DISK,
    find: "    if (this.isOurs && this.clear !== Clear.AFTER_CLAIM && this.root.isConfirmed)\n",
    replace: "    if (this.isOurs && this.clear !== Clear.AFTER_CLAIM)\n",
    caughtBy: DiskCheck.STATE,
    foundIn: "newest-record-unread-after-two-programs-ask",
  },
  {
    // The first save writes over what the commit before has, and only one record that confirms the last commit is safe.
    name: "one-record-that-confirms-is-enough-for-a-save",
    file: ROOT,
    find: "    return this.isConfirming ? this.isSettled : this.isNewestSafe\n",
    replace: "    return this.isNewestSafe\n",
    caughtBy: DiskCheck.OPENS,
    foundIn: "newest-record-unread-after-a-doubt-and-a-save",
  },
  {
    // The page hears that only what is newer than the changes that are missing may be missing.
    name: "newest-gap-tells-a-later-time",
    file: RECOVERY,
    find: GAP_TIME,
    replace: gapTold("i === 1 ? word + 100_000 : word"),
    caughtBy: DiskCheck.OPENS,
    foundIn: "log-arrives-alone-after-a-doubt-in-a-volume-with-a-loss",
    alsoIn: ["own-commit-stays-unreadable"],
  },
  {
    // Contents of the last commit are missing. So not all is there until the time of that one.
    name: "gap-in-a-commit-tells-its-own-time",
    file: RECOVERY,
    find: GAP_TIME,
    replace: "    const since = latest\n",
    caughtBy: DiskCheck.OPENS,
    foundIn: "log-arrives-alone-after-a-doubt-in-a-volume-with-a-loss",
    alsoIn: ["own-commit-stays-unreadable"],
  },
  {
    // Nothing was changed after what is missing, so no later change says that the time is wrong.
    name: "gap-after-another-tells-a-later-time",
    file: RECOVERY,
    find: GAP_TIME,
    replace: gapTold("known && i === 1 ? word + 100_000 : word"),
    caughtBy: DiskCheck.OPENS,
    foundIn: "log-arrives-alone-after-a-doubt-with-nothing-to-see",
  },
  {
    // The mount goes on before the gap, and says nothing.
    name: "gap-is-not-told",
    file: RECOVERY,
    find: "      loss,\n      isOnlyHurt",
    replace: "      loss: known,\n      isOnlyHurt",
    caughtBy: DiskCheck.REPLIES,
    foundIn: "log-arrives-alone-after-a-doubt",
    // Here contents are missing, and no commit.
    alsoIn: ["newest-record-unread-after-a-doubt"],
  },
  {
    // The page has heard of it, but not from this mount.
    name: "gap-is-not-told-without-a-record",
    file: RECOVERY,
    find: "      loss,\n      isOnlyHurt",
    replace:
      "      ...(unreadRoot ? { loss: undefined, doubt: undefined } : { loss }),\n      isOnlyHurt",
    caughtBy: DiskCheck.REPLIES,
    foundIn: "newest-record-unread-after-a-doubt",
  },
  {
    // The one that has found it says so, and nobody after that.
    name: "gap-is-told-only-once",
    file: VOLUME,
    find: "  const known = lossIn(file, id, newest)\n",
    replace: "  const known = undefined as Loss | undefined\n",
    caughtBy: DiskCheck.REPLIES,
    foundIn: "log-arrives-alone-after-a-doubt",
    // Here contents are missing, and no commit.
    alsoIn: ["newest-record-unread-after-a-doubt"],
  },
  {
    // The volume tells of the older gap still, though it has another one by now.
    name: "newest-gap-tells-the-time-of-an-older-one",
    file: RECOVERY,
    find: GAP_TIME,
    replace: "    const since = known?.since ?? (found.isHurt ? beforeLast : latest)\n",
    caughtBy: DiskCheck.OPENS,
    foundIn: "log-arrives-alone-after-a-doubt-in-a-volume-with-a-loss",
  },
  {
    // The page has heard of this commit already, so only the time that it heard is right.
    name: "newest-gap-tells-a-moment-later",
    file: RECOVERY,
    find: GAP_TIME,
    replace: gapTold("i === 0 ? word + 2_000_000 : word"),
    caughtBy: DiskCheck.OPENS,
    foundIn: "log-arrives-alone-after-a-doubt",
  },
  {
    // Nothing was changed at that time. The last change before the doubtful commit was made a moment earlier.
    name: "doubt-tells-a-moment-later",
    file: DISK,
    find: "    this.doubt = this.volume.beforeLast\n",
    replace:
      "    this.doubt = this.volume.beforeLast.map((word, i) => (i === 0 ? word + 2_000_000 : word))\n",
    caughtBy: DiskCheck.REPLIES,
    foundIn: "loss-behind-a-change-to-a-file-without-a-name",
    alsoIn: ["doubt-behind-a-state-that-looks-newer"],
  },
  {
    // A mount that can't read the newest record goes back to an older commit, whose changes are all there.
    name: "older-commit-told-with-a-later-time",
    file: DISK,
    find: "    this.doubt = volume.doubt\n",
    replace: "    this.doubt = volume.doubt?.map((word, i) => (i === 1 ? word + 1 : word))\n",
    caughtBy: DiskCheck.OPENS,
    foundIn: "newest-record-unread-when-only-that-one-confirms",
  },
  {
    // The commit before looks whole, so nobody says that changes are missing.
    name: "older-commit-told-to-nobody",
    file: RECOVERY,
    find: " || found.unsure.length > 0 || noReplay ? doubtSince : undefined\n",
    replace: " && false ? doubtSince : undefined\n",
    caughtBy: DiskCheck.REPLIES,
    foundIn: "newest-record-unread-when-only-that-one-confirms",
    alsoIn: [
      "newest-record-unread-when-both-commits-look-alike",
      "newest-record-unread-when-it-confirms-a-long-commit",
    ],
  },
  {
    // That is when the next change was made, which is not there any more.
    name: "older-commit-told-with-the-next-time",
    file: RECOVERY,
    find: DOUBT_TIME,
    replace: DOUBT_TIME.replace(
      "latest",
      "latest.map((word, i) => (i === 0 ? word + 2_000_000 : word))",
    ),
    caughtBy: DiskCheck.OPENS,
    foundIn: "newest-record-unread-when-only-that-one-confirms",
    alsoIn: [
      "newest-record-unread-after-a-tab-that-can-read-it",
      "newest-record-unread-after-a-file-was-deleted",
    ],
  },
  {
    // The mount can read neither the newest record nor all of the last commit. So changes of that one can be missing too.
    name: "older-commit-told-with-its-own-time",
    file: RECOVERY,
    find: DOUBT_TIME,
    replace: "  const doubtSince = latest\n",
    caughtBy: DiskCheck.OPENS,
    foundIn: "contents-that-never-came-and-a-record-cannot-be-read",
    alsoIn: ["saved-contents-and-a-record-cannot-be-read"],
  },
  {
    // The record that the mount has read says that the last commit counts, and it goes back all the same.
    name: "one-record-is-not-enough-to-confirm",
    file: VOLUME,
    find: "  const saved = Math.max(words[R.LOG_SAVED]!, newest[R.LOG_SAVED]!)\n",
    replace: "  const saved = older ? Math.max(words[R.LOG_SAVED]!, newest[R.LOG_SAVED]!) : 0\n",
    caughtBy: DiskCheck.STATE,
    foundIn: "older-record-unread-when-only-the-newest-confirms",
    alsoIn: ["newest-record-unread-when-the-log-begins-anew"],
  },
  {
    // A state long ago looked like what is left, and had no time yet.
    name: "gap-after-another-tells-no-time",
    file: RECOVERY,
    find: GAP_TIME,
    replace: gapTold("known ? 0 : word"),
    caughtBy: DiskCheck.OPENS,
    foundIn: "log-arrives-alone-in-a-volume-that-was-empty-again",
  },
  {
    // As long as the page knows of an older loss, nobody writes the last commit again, and it never hears that this one is not there.
    name: "last-commit-not-written-again-after-a-loss",
    file: DISK,
    find: "    const isInDoubt = !this.volume.repeat(",
    replace: "    const isInDoubt = this.loss === undefined && !this.volume.repeat(",
    caughtBy: DiskCheck.OPENS,
    foundIn: "log-arrives-alone-after-a-doubt-about-a-deleted-file",
  },
  {
    // A sync fails although a flush has covered all that it asks for.
    name: "saved-commit-counts-as-unsaved",
    file: DISK,
    find: LAST_IS_SAVED,
    replace: "    const isLastSaved = false\n",
    caughtBy: DiskCheck.REPLIES,
    foundIn: "saved-block-stays-unreadable",
    alsoIn: ["saved-block-stays-unreadable-after-a-full-disk"],
  },
  {
    // The page hears of changes that may be missing, and the program that made them hears that they are saved.
    name: "own-block-only-told",
    file: DISK,
    find: OWN_BLOCK_FAILS,
    replace: "",
    caughtBy: DiskCheck.REPLIES,
    foundIn: "own-block-stays-unreadable",
    alsoIn: ["own-commit-stays-unreadable", "own-block-is-forgotten-after-the-log-came-again"],
  },
  {
    name: "own-block-left-out-in-silence",
    file: DISK,
    find: OWN_BLOCK_FAILS,
    replace: "    if (isInDoubt && this.flushes > 0) return (this.isProven = this.flush())\n",
    caughtBy: DiskCheck.STATE,
    foundIn: "own-block-stays-unreadable",
    alsoIn: [
      "block-in-doubt-is-used-again-by-its-own-tab",
      "own-commit-stays-unreadable",
      "own-block-like-one-in-doubt",
    ],
  },
  {
    // Those of a commit that was cut short, when the file is opened again.
    name: "contents-not-written-again",
    file: VOLUME,
    find: UNLOGGED_AGAIN,
    replace: "true",
    caughtBy: DiskCheck.STATE,
    foundIn: "ends-between-contents-and-log",
  },
  {
    // Contents of files that the last group deletes or cuts itself. Their blocks may have been used again.
    name: "given-up-contents-checked",
    file: diskFile("index.ts"),
    find: "  for (const words of groups) index.apply(words, nobody)\n",
    replace: `  Object.assign(index, { drop: () => {}, inode: () => {} })
  for (const words of groups) index.apply(words, nobody)
`,
    caughtBy: DiskCheck.OPENS,
    foundIn: "last-commit-names-a-block-in-use-again",
    alsoIn: ["tree-in-a-block-of-the-last-commit"],
  },
  {
    name: "tree-kept-after-opening",
    file: DISK,
    find: "    this.trees.drop()\n    return this.root.isStill()\n",
    replace: "    return this.root.isStill()\n",
    caughtBy: DiskCheck.OPENS,
    foundIn: "ends-while-a-tree-is-written",
  },
  {
    name: "mark-kept-after-opening",
    file: DISK,
    find: "    this.isOurs = false\n",
    replace: "",
    caughtBy: DiskCheck.STATE,
    foundIn: "owner-returns-to-an-old-mark",
  },
  {
    name: "unread-record-counts-as-blank",
    file: ROOT,
    find: "(unread ? recordAt(place) : words)",
    replace: "words",
    caughtBy: DiskCheck.GOES_ON,
    foundIn: "root-record-cannot-be-read-again",
  },
  {
    name: "contents-before-the-mark",
    file: DISK,
    find: "    if (!this.prove() || (hasChanges && !this.takeOver())) return\n",
    replace: `    if (!this.prove()) return
    if (hasChanges && !this.isOurs) this.saveChanges(this.takeChanges(), false)
    if (hasChanges && !this.takeOver()) return
`,
    caughtBy: DiskCheck.OPENS,
    foundIn: "ends-before-its-mark-over-a-tree",
  },
  {
    name: "tree-before-the-mark",
    file: DISK,
    find: "    if (!this.isOurs || !this.hasTakenOver || this.unlogged.length > 0) return false\n",
    replace: "    if (this.unlogged.length > 0) return false\n",
    caughtBy: DiskCheck.OPENS,
    foundIn: "visitor-writes-over-a-new-tree",
  },
  {
    // Which the log behind the place of the tree frees once more at a mount.
    name: "tree-takes-freed-blocks",
    file: diskFile("space.ts"),
    find: "      const isLate = isForTree && ",
    replace: "      const isLate = false && ",
    caughtBy: DiskCheck.OPENS,
    foundIn: "tree-takes-a-block-held-back-before",
  },
  {
    // The number that comes after all files so far is not saved with a new tree.
    name: "file-numbers-come-back",
    file: TREES,
    find: "        words[R.NEXT_FILE] = nextFile\n",
    replace: "",
    caughtBy: DiskCheck.GIVES,
    foundIn: "number-of-a-deleted-file",
  },
  {
    // A directory leaves memory although the disk still has a name that was taken away.
    name: "unsaved-names-leave",
    file: tableFile("names.ts"),
    find: "    if (w[p + I.DIRTY] !== 0) return\n",
    replace: "",
    caughtBy: DiskCheck.REPLIES,
    foundIn: "name-goes-during-a-commit",
  },
  {
    name: "harmed-node-unnoticed",
    file: diskFile("node-reader.ts"),
    find: "    if (!fits(words, block, sum)) throw new Damaged(`names and metadata in block ${block}`)\n",
    replace: "",
    caughtBy: DiskCheck.HARM,
    foundIn: "every-block-is-harmed",
    harmedWord: FILE_OF_SECOND_ITEM,
  },
  {
    // Nodes are read many at once, and what is not used then can be old when it is.
    name: "old-node-unnoticed",
    file: diskFile("node-reader.ts"),
    find: "    if (near && fits(near, block, sum)) return near\n",
    replace: "    if (near) return near\n",
    caughtBy: DiskCheck.REPLIES,
    foundIn: "nodes-leave-memory",
  },
  {
    name: "harmed-contents-unnoticed",
    file: tableFile("page-cache.ts"),
    find: "block + i) !== this.sums[i]) return false\n",
    replace: "block + i) === undefined) return false\n",
    caughtBy: DiskCheck.HARM,
    foundIn: "every-block-is-harmed",
  },
  {
    name: "harmed-map-unnoticed",
    file: diskFile("space-map.ts"),
    find: "    if (words[M.MAGIC] !== MAP_MAGIC || checksum(words, 0, PAGE_WORDS, next.block) !== next.sum)\n",
    replace: "    if (words[M.MAGIC] === undefined)\n",
    caughtBy: DiskCheck.HARM,
    foundIn: "every-block-is-harmed",
    harmedWord: NEXT_OF_MAP,
  },
  {
    name: "harmed-commit-ends-the-log",
    file: LOG,
    find: "    reader.isCut = saved > group || reader.later.seen > group + 1\n",
    replace: "    reader.isCut = saved > group\n",
    caughtBy: DiskCheck.HARM,
    foundIn: "every-block-is-harmed",
  },
  {
    name: "harmed-root-unnoticed",
    file: ROOT,
    find: "  if (words[R.SUM] !== checksum(words, 0, R.SUM, SUM_SEED)) return Slot.TORN\n",
    replace: "",
    caughtBy: DiskCheck.HARM,
    foundIn: "every-block-is-harmed",
    harmedWord: R.VERSION,
  },
  {
    // Whoever wrote over the page while the disk read the old one loses that.
    name: "old-page-takes-the-place-of-a-new-one",
    file: tableFile("page-cache.ts"),
    find: "if (slot <= 0 || w[slot] !== -block) return 0",
    replace: "if (slot <= 0) return 0",
    caughtBy: DiskCheck.CONTENTS,
    foundIn: "page-changes-while-it-comes",
  },
  {
    name: "old-map-takes-the-place-of-a-new-one",
    file: tableFile("page-cache.ts"),
    find: "if (pointer <= 0 || w[pointer] !== COLD_MAP) return true",
    replace: "if (pointer <= 0) return true",
    caughtBy: DiskCheck.CONTENTS,
    foundIn: "file-gets-a-new-map-while-the-old-one-comes",
  },
  {
    name: "cut-places-come-back",
    file: tableFile("page-cache.ts"),
    find: "if (firstOf(map, i) >= cut) w[to + i] = 0",
    replace: "if (firstOf(map, i) >= Infinity) w[to + i] = 0",
    caughtBy: DiskCheck.CONTENTS,
    foundIn: "file-is-cut-while-its-map-comes",
  },
  {
    name: "file-does-not-say-what-its-contents-are",
    file: tableFile("changes.ts"),
    find: "    if (type === FileType.FILE && this.w[r + I.AUX] !== 0) putSource(this.named, this.w, this.at, ino)\n",
    replace: "",
    caughtBy: DiskCheck.OPENS,
    foundIn: "file-says-what-its-contents-are",
  },
  {
    name: "arrived-contents-still-have-a-hash",
    file: diskFile("index.ts"),
    find: `    if (count <= Saved.AUX && words[at + Saved.MODE]! >>> TYPE_SHIFT === FileType.FILE)
      this.tree.remove(file, Item.TEXT, 0)
`,
    replace: "",
    caughtBy: DiskCheck.OPENS,
    foundIn: "contents-arrive-in-steps",
  },
  {
    // As if the pages that a file has already were its contents.
    name: "elsewhere-is-not-saved",
    file: tableFile("records.ts"),
    find: "  inode[Saved.AUX] = aux !== 0 && w[r + I.MODE]! >>> TYPE_SHIFT === FileType.FILE ? HAS_SOURCE : aux\n",
    replace: "  inode[Saved.AUX] = w[r + I.MODE]! >>> TYPE_SHIFT === FileType.FILE ? 0 : aux\n",
    caughtBy: DiskCheck.OPENS,
    foundIn: "file-says-what-its-contents-are",
  },
  {
    name: "emptied-file-keeps-its-hash",
    file: tableFile("shared-store.ts"),
    find: "    if (isElsewhere && (errno === 0 || errno === MORE)) this.dropSource(ino)\n",
    replace: "",
    caughtBy: DiskCheck.STATE,
    foundIn: "file-with-other-contents-is-emptied",
  },
  {
    // In between, the size is not that of the contents any more.
    name: "hash-stays-until-the-file-is-empty",
    file: tableFile("shared-store.ts"),
    find: "    if (isElsewhere && (errno === 0 || errno === MORE)) this.dropSource(ino)\n",
    replace: "    if (isElsewhere && errno === 0) this.dropSource(ino)\n",
    caughtBy: DiskCheck.STATE,
    foundIn: "emptying-ends-between-two-steps",
  },
  {
    // Everything is written, but no commit names it yet.
    name: "sync-does-not-wait-for-the-commit",
    file: DISK,
    find: "    return this.isProven && this.unlogged.length === 0\n",
    replace: "    return this.isProven\n",
    caughtBy: DiskCheck.STATE,
    foundIn: "sync-comes-after-room-was-made",
  },
  {
    // The new contents then have the old ones behind them.
    name: "update-keeps-old-pages",
    file: FILES,
    find: "    const result = this.shorten(ino, 0)\n",
    replace: "    const result: number = 0\n",
    caughtBy: DiskCheck.GIVES,
    foundIn: "old-contents-had-begun-to-arrive",
  },
  {
    name: "first-step-counts-as-all",
    file: FILES,
    find: "    if (total >= 0) this.dropSource(ino)\n",
    replace: "    this.dropSource(ino)\n",
    caughtBy: DiskCheck.REPLIES,
    foundIn: "contents-arrive-in-steps",
  },
  {
    // As if what somebody has said about a file of their own were the system image's.
    name: "update-takes-any-file",
    file: FILES,
    find: "this.typeOf(ino) === FileType.FILE && (this.w[this.inode(ino) + I.MODE]! & ModeFlag.OF_IMAGE) !== 0",
    replace: "this.isElsewhere(ino)",
    caughtBy: DiskCheck.STATE,
    foundIn: "programs-take-no-names-from-others",
  },
  {
    // Whoever has tried to write its record, and finds none of it there, is still the only one.
    name: "refused-record-counts-as-a-strange-one",
    file: ROOT,
    find: "    const known = hasLanded ? this.there.with(tried, attempt!) : this.there\n",
    replace: `    if (attempt && !hasLanded) return false
    const known = hasLanded ? this.there.with(tried, attempt!) : this.there
`,
    caughtBy: DiskCheck.GOES_ON,
    foundIn: "own-root-record-is-refused",
  },
  {
    // Without a record, a file of whole segments counts as a volume that has lost its first commits.
    name: "record-that-cannot-be-read-counts-as-none",
    file: ROOT,
    find: "state: Slot.UNREAD, unread: error }",
    replace: "state: Slot.BLANK }",
    caughtBy: DiskCheck.STATE,
    foundIn: "no-root-record-can-be-read",
  },
  {
    // As if nothing had ever been saved here. The next save then begins a new volume in the same file.
    name: "root-that-cannot-be-read-counts-as-a-new-volume",
    file: ROOT,
    find: "  const unread = places.find((place) => place.unread)?.unread\n",
    replace: `  const unread = places.find((place) => place.unread)?.unread
  if (unread) return { whole: [] }
`,
    caughtBy: DiskCheck.STATE,
    foundIn: "newest-root-record-cannot-be-read",
    alsoIn: ["older-root-record-cannot-be-read"],
  },
  {
    // The tab goes on as if that place were still one that nobody could read.
    name: "record-written-as-a-block-is-forgotten",
    file: ROOT,
    find: "    this.put(next)\n    this.safeFrom[place] = safeFrom\n    this.landed(next)\n",
    replace: `    const wasUnread = this.unread.has(place)
    this.put(next)
    this.safeFrom[place] = safeFrom
    this.landed(next)
    if (wasUnread) this.there[place] = new Int32Array(ROOT_WORDS)
`,
    caughtBy: DiskCheck.GOES_ON,
    foundIn: "root-record-is-written-as-a-block",
  },
  {
    // The mount goes by the newest record, and never got the older one. That the device gives it in the end is no reason to end.
    name: "older-record-that-comes-back-counts-as-newer",
    file: ROOT,
    find: "      const isNewer = state === Slot.WHOLE && words[R.GENERATION]! > newest\n",
    replace:
      "      const isNewer = state === Slot.WHOLE && (!known || words[R.GENERATION]! > newest)\n",
    caughtBy: DiskCheck.GOES_ON,
    foundIn: "own-record-arrives-late-over-one-that-cannot-be-read",
  },
  {
    name: "own-record-that-arrived-late-counts-as-newer",
    file: ROOT,
    find: "      if (attempt && isSame(words, attempt)) continue\n",
    replace: "",
    caughtBy: DiskCheck.GOES_ON,
    foundIn: "own-record-arrives-late-over-one-that-cannot-be-read",
  },
  {
    // The last commit then counts as one that never arrived, and its place in the log is written over.
    name: "contents-that-cannot-be-read-count-as-lost",
    file: VOLUME,
    find: "    return readRun(file, run)\n  } catch (error) {\n",
    replace:
      "    return readRun(file, run)\n  } catch (error) {\n    if (error instanceof Unreadable) return undefined\n",
    // A rollback reserves the missing file's number, so the lost save itself is the first violation.
    caughtBy: DiskCheck.STATE,
    foundIn: "last-contents-cannot-be-read",
  },
  {
    // Nothing is wrong with the volume. But a case that aims at a node would never notice that it hits none any more.
    name: "nodes-begin-in-another-way",
    file: diskFile("node.ts"),
    find: "const NODE_MAGIC = 0x4544_4f4e\n",
    replace: "const NODE_MAGIC = 0x4544_4f4f\n",
    caughtBy: DiskCheck.NAMED,
    foundIn: "ends-while-a-tree-is-written",
  },
  {
    // Then only the clock says how late it is.
    name: "tree-does-not-say-how-late-it-was",
    file: VOLUME,
    find: "  index.startFrom(root[R.NEXT_FILE]!, root.subarray(R.LATEST, R.LATEST + TIME_WORDS))\n",
    replace: "  index.startFrom(root[R.NEXT_FILE]!, new Int32Array(TIME_WORDS))\n",
    caughtBy: DiskCheck.GIVES,
    foundIn: "clock-is-put-back",
  },
  {
    // An old piece in one of the two places is nobody's sign.
    name: "old-piece-counts-as-a-strange-record",
    file: ROOT,
    find: "    if (!now.every((words, place) => this.isExpected(words, known[place]))) return false\n",
    replace: `    if (now.some((words) => judge(words) === Slot.TORN)) return false
    if (!now.every((words, place) => this.isExpected(words, known[place]))) return false
`,
    caughtBy: DiskCheck.GOES_ON,
    foundIn: "old-piece-of-a-root-record",
  },
  {
    // The tab has left out a commit that somebody else has saved meanwhile.
    name: "tab-comes-back-without-a-look",
    file: ROOT,
    find: "    if (!now.every((words, place) => this.isExpected(words, known[place]))) return false\n",
    replace: "    void known\n",
    caughtBy: DiskCheck.STATE,
    foundIn: "newest-record-given-late-and-a-visitor-saves",
  },
  {
    name: "mark-goes-with-a-new-mode",
    file: tableFile("shared-store.ts"),
    find: "(old & ~PERMISSIONS) | (mode & PERMISSIONS)",
    replace: "((old >>> 16) << 16) | (mode & PERMISSIONS)",
    caughtBy: DiskCheck.STATE,
    foundIn: "file-says-what-its-contents-are",
  },
  {
    // A rescue then has a file that does not say so, and its pages are taken for its contents.
    name: "rescue-forgets-lost-places",
    file: diskFile("rescue.ts"),
    find: "      if (isLost([file, Item.BLOCKS, stretch]))\n        markPlaces(",
    replace: "      if (file < 0)\n        markPlaces(",
    caughtBy: DiskCheck.HARM,
    foundIn: "rescue-knows-half-of-a-file",
  },
  {
    // It says that nothing is missing.
    name: "rescue-leaves-out-the-log",
    file: diskFile("rescue.ts"),
    find: "    (group) => index.apply(group, NOBODY),\n    () => true,\n",
    replace: "    () => {},\n    () => true,\n",
    caughtBy: DiskCheck.HARM,
    foundIn: "every-block-is-harmed",
  },
  {
    // The program gets zeros and no error.
    name: "unreadable-contents-are-empty",
    file: tableFile("page-cache.ts"),
    find: "      return false\n    }\n    for (let i = 0; i < count; i++) if (checksum(",
    replace:
      "      this.incoming.fill(0)\n      return true\n    }\n    for (let i = 0; i < count; i++) if (checksum(",
    caughtBy: DiskCheck.CONTENTS,
    foundIn: "sector-stays-unreadable",
  },
  { ...youngVolumeRefused, caughtBy: DiskCheck.OPENS, foundIn: "first-record-alone" },
  {
    // Until the tab ends, although the disk takes everything again.
    name: "refused-write-ends-all-saving",
    file: DISK,
    find: "        this.answers.refused(error.errno)\n",
    replace: "        this.answers.refused(error.errno)\n        failForGood(this.w)\n",
    caughtBy: DiskCheck.REPLIES,
    foundIn: "refused-commit-leaves-one-file",
  },
  // What is set aside for a full device goes over blocks that something still needs.
  {
    name: "zeros-over-the-last-commit",
    file: ASIDE,
    find: "    let to = from\n",
    replace: "    from = Math.max(first, from - 1)\n    let to = from + 1\n",
    caughtBy: DiskCheck.STATE,
    foundIn: "first-record-alone",
  },
  {
    name: "zeros-in-all-of-the-log",
    file: LOG,
    find: "    return next === 0 ? [segment] : [segment, next]\n",
    replace: "    return next === 0 ? [segment] : [segment, next].concat(this.segments)\n",
    caughtBy: DiskCheck.STATE,
    foundIn: "log-goes-on-before-room-is-set-aside",
  },
  {
    // What is known of room decides nothing here, so a mistake in that alone does no harm.
    name: "zeros-from-the-start-of-the-log",
    file: ASIDE,
    find: "    let from = first + this.savedIn(segment)\n    while (space.written.has(from)) from++\n    let to = from\n    while (to < Math.min(from + PIECE, first + SEGMENT_BLOCKS) && !space.written.has(to)) to++\n",
    replace: "    const from = first\n    const to = first + SEGMENT_BLOCKS\n",
    caughtBy: DiskCheck.OPENS,
    foundIn: "old-tree-is-still-named",
  },
  {
    name: "mark-in-contents",
    file: ASIDE,
    find: "      if (!this.isEmpty(segment) || space.marked.has(segment)) continue\n",
    replace:
      "      if (space.useOf(segment) === SegmentUse.LOG || space.marked.has(segment)) continue\n",
    caughtBy: DiskCheck.OPENS,
    // One that names its target stops at these zeros over the root records already.
    foundIn: "log-goes-on-before-room-is-set-aside",
  },
]

/** On a disk that does not keep the order of flushes, the record that keeps a commit without one of its blocks goes there beside the first new contents. */
export const doubtfulCommitSettles: SuiteMutant = {
  name: "doubtful-commit-counts-as-settled-on-a-loose-disk",
  file: ROOT,
  find: RECORD_FIRST,
  replace: ") return false\n",
  caughtBy: OrderCheck.STATE,
}
/** The commit before the last one has contents at the end of the file, and a mount can still go back to it. */
export const shorterBeforeRecord: SuiteMutant = {
  name: "file-gets-shorter-before-the-record",
  file: DISK,
  find: "    const isAllOurs = this.isOurs && !this.root.isConfirming\n",
  replace: "    const isAllOurs = this.isOurs\n",
  caughtBy: OrderCheck.STATE,
}
/**
 * The record that keeps a commit without one of its blocks can still be missing when the first new contents are there. With fewer
 * flushes than this, no block of an older commit is free again.
 */
export const savesTooEarly: SuiteMutant = {
  name: "first-save-comes-before-the-record-lasts",
  file: ROOT,
  find: "    return this.isConfirming ? this.isSettled : this.isNewestSafe\n",
  replace: "    return this.isConfirming ? this.flushes > APART : this.isNewestSafe\n",
  caughtBy: OrderCheck.STATE,
}
/** The same for a disk that does not keep the order of its last flushes. Many seeds show each of them. */
export const orderMutants: readonly SuiteMutant[] = [
  GAP_NOT_TOLD,
  FREED_BLOCK_USED,
  {
    // The old tree is given up while the new one can still be missing.
    name: "second-record-at-once",
    file: diskFile("flushes.ts"),
    find: "export const APART = 4\n",
    replace: "export const APART = 1\n",
    caughtBy: OrderCheck.OPENS,
  },
  {
    // While the older root record on the disk still leads to it.
    name: "old-tree-freed-too-early",
    file: TREES,
    find: "      () => this.forgetOutdated(),\n    )\n",
    replace: "    )\n    this.forgetOutdated()\n",
    caughtBy: OrderCheck.OPENS,
  },
  {
    name: "newest-tree-taken-for-whole",
    file: VOLUME,
    find: "  if (!older || leadsToSame(newest!, older)) {\n",
    replace: "  if (newest) {\n",
    caughtBy: OrderCheck.OPENS,
  },
  {
    // New commits are written over the later ones.
    name: "log-goes-on-in-the-gap",
    file: DISK,
    find: "    this.hasTakenOver = !this.volume.hasGap || this.startOver()\n",
    replace: "    this.hasTakenOver = true\n",
    caughtBy: OrderCheck.LATER,
  },
  {
    name: "later-commits-given-up",
    file: RECOVERY,
    find: "    if (!later) return\n",
    replace: "    if (!later || later.seen > 0) return\n",
    caughtBy: OrderCheck.LATER,
  },
  {
    // A file of the older state gives up a block that a later commit has written to.
    name: "shared-block-given-away",
    file: diskFile("space.ts"),
    find: "    if (this.shared.delete(block)) return\n",
    replace: "    this.shared.delete(block)\n",
    caughtBy: OrderCheck.LATER,
  },
  {
    // It was on the disk for certain, and nothing is wrong with it.
    name: "last-commit-before-a-gap-left-out",
    file: LOG,
    find: "    const wasFlushed = saved >= group || reader.later.seen > group\n",
    replace: `    const wasFlushed = saved >= group || reader.later.seen > group
    if (reader.hasGap && before) {
      reader.stepBack()
      return reader
    }
`,
    caughtBy: OrderCheck.STATE,
  },
  {
    // Its flush has never returned, so nobody misses it.
    name: "commit-on-its-way-counts-as-a-gap",
    file: LOG,
    find: "    reader.stepBack()\n    if (!before || isWhole(before)) return reader\n",
    replace:
      "    reader.stepBack()\n    reader.isCut = true\n    if (!before || isWhole(before)) return reader\n",
    caughtBy: OrderCheck.TELLS,
  },
  {
    // As if nothing at all were left.
    name: "time-of-a-gap-not-told",
    file: diskFile("disk-hold.ts"),
    find: "  return msAt(w, Head.LOSS_SINCE)\n",
    replace: "  return 0\n",
    caughtBy: OrderCheck.TELLS,
  },
  {
    // Every new volume, also one that has never held anything.
    name: "new-volume-told-of-a-loss",
    file: VOLUME,
    find: "  const loss = hasRemains(file) ? lostAll(place) : undefined\n",
    replace: "  const loss = lostAll(place)\n",
    caughtBy: DiskCheck.OPENS,
  },
  {
    name: "loss-of-both-records-not-told",
    file: VOLUME,
    find: "  const loss = hasRemains(file) ? lostAll(place) : undefined\n",
    replace: "  const loss = undefined\n",
    caughtBy: OrderCheck.TELLS,
  },
  {
    name: "commits-after-a-gap-show-nothing",
    file: diskFile("rescue.ts"),
    find: "    index.apply(words, NOBODY)\n  }\n  markLost(",
    replace: "  }\n  markLost(",
    caughtBy: OrderCheck.LATER,
  },
  // A rescue that writes `lost+found` over a name is not here: no power cut leads there since the first save waits, so `order.test.ts` has it.
  {
    // A rescue could then take two files for one.
    name: "file-numbers-come-back-after-a-gap",
    file: RECOVERY,
    find: "nextFile: beyond(start.nextFile, loss.later.groups)",
    replace: "nextFile: start.nextFile",
    caughtBy: OrderCheck.GIVES,
  },
]

/**
 * Each takes one thing away that keeps a volume whole when a root record arrives only in part. Random tabs with a whole
 * volume do not reach the first two: there a tab has to write over the older record while the newest one counts as old, which
 * only the search with the two records alone does often enough.
 */
export const tornMutants: readonly SuiteMutant[] = [
  {
    name: "torn-place-counts-as-good",
    file: ROOT,
    find: "    this.safeFrom[place] = NEVER\n    this.put(next)\n",
    replace: "    this.put(next)\n",
    caughtBy: DiskCheck.OPENS,
  },
  {
    name: "goes-on-with-a-torn-record",
    file: ROOT,
    find: "if (!now.every((words, place) => this.isExpected(words, known[place]))) return false\n",
    replace:
      "if (!now.every((words, place) => judge(words) !== Slot.WHOLE || this.isExpected(words, known[place]))) return false\n",
    caughtBy: DiskCheck.OPENS,
  },
  {
    name: "strange-record-in-the-older-place-unnoticed",
    file: ROOT,
    find: "if (!now.every((words, place) => this.isExpected(words, known[place]))) return false\n",
    replace:
      "if (!hasLanded && !this.isExpected(now[this.place]!, known[this.place])) return false\n",
    caughtBy: DiskCheck.STATE,
  },
  {
    // A sync then says that a file is saved, and no record leads to it.
    name: "refused-root-record-counts-as-written",
    file: ROOT,
    find: `    writeAll(${RECORD_WRITTEN})\n`,
    replace: `    try {
      writeAll(${RECORD_WRITTEN})
    } catch (error) {
      if (!("errno" in (error as object))) throw error
    }
`,
    caughtBy: OrderCheck.OPENS,
  },
  OWN_RECORD_STRANGE,
]
