export { useRust } from "./mounted.ts"
import { OpenFlag, Errno } from "../../../../kernel/tables/files.ts"
import { Head, LAST_FILE, PAGE, type Sizes as StoreSizes } from "../../../../kernel/tables/store.ts"
import { lostSince } from "../../../../store/disk/disk-hold.ts"
import { APART } from "../../../../store/disk/flushes.ts"
import { SEGMENT } from "../../../../store/disk/space.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import { LAST, numberedLog } from "../../../store/numbered-log.ts"
import { isContents, isLog, isRoot, Recorder, type Write } from "../../../store/recorder.ts"
import { pageWithoutTime } from "./busy-page.ts"
import { FixedCheck } from "./checks.ts"
import { dismissedLoss } from "./dismissed-loss.ts"
import { type FixedInput, FixedSearch } from "./fixed-input.ts"
import { aheadWithoutMark, flushesAhead } from "./flushes-ahead.ts"
import {
  changeDuringSync,
  idleFlushes,
  lastSaveWithoutRoom,
  oneMoreTree,
  roomAfterDeletion,
} from "./full-volume.ts"
import { Gap } from "./left-out-input.ts"
import type { Mounted, SearchStore } from "./mounted.ts"
import {
  firstLoose,
  flushAhead,
  lastStep,
  look,
  replayed,
  rowsOf,
  save,
  settled,
  storeOn,
  tabOn,
  withoutTree,
  write,
} from "./recorded.ts"
import { fails, type Finding, findingOf, type Referee } from "./referee.ts"
import { RefusingFile } from "./refusing-file.ts"
import { cutPower, Told } from "./told.ts"
import { tornMark } from "./torn-mark.ts"
import { twoTornRecords } from "./torn-records.ts"
import { youngFirstRecord } from "./young-volume.ts"

/** A sync that promises the removal would lose it on the very next mount. */
function lastGroup(): void {
  const file = numberedLog(LAST - 1)
  const store = storeOn(file)
  save(store, "/last", 7)
  if (store.unlink("/last") !== 0) throw new Error("cannot remove the saved file")
  const errno = store.sync()
  const next = tabOn(file.crashed(() => false))
  const value = look(next.store, "/last")
  if (errno !== -Errno.NOSPC || value !== 7 || next.disk.loss)
    fails(
      FixedCheck.SAVED,
      "a save went past the last log group",
      `sync ${errno}, /last = ${value}`,
    )
}

/** The last file's log arrived without its contents. Skipping it must leave the counter exhausted. */
function lastNumber(): void {
  const { file, store } = settled()
  store.w[Head.NEXT_FILE] = LAST_FILE
  const from = lastStep(file)
  save(store, "/last", 3)
  const next = storeOn(file.after((step, write) => step < from || isLog(write)))
  if (look(next, "/last") !== -Errno.NOENT) throw new Error("the last commit was not skipped")
  const number = next.w[Head.NEXT_FILE]
  if (number !== LAST_FILE + 1)
    fails(FixedCheck.ROOM, "a skip wraps the file number", String(number))
}

// ---- A commit that a mount has wiped ----

const Arrives = { NOTHING: "nothing", ALL: "all", LOG: "log" } as const
type Arrives = (typeof Arrives)[keyof typeof Arrives]
const isThere = (arrives: Arrives | undefined, write: Write): boolean =>
  arrives === Arrives.ALL || (arrives === Arrives.LOG && isLog(write))

/** `/old` is 1. The commit that made it 2 is on the disk without its contents. */
function withoutContents(): MemoryFile {
  const { file, store } = settled()
  const from = lastStep(file)
  save(store, "/old", 2)
  return file.after((step, write) => step < from || isLog(write))
}
/**
 * The first mount after a power cut leaves that commit out, and wipes it. It ends after some flushes, but the system goes on,
 * so the next mount does not see that anything was wiped. After two saves of that one the power is cut again.
 */
function wipedCommit(): void {
  const whole = new Recorder(withoutContents())
  const first = storeOn(whole)
  if (look(first, "/old") !== 1) throw new Error("the first mount does not leave the commit out")
  save(first, "/new", 30)
  for (let end = 1; end <= lastStep(whole); end++)
    for (const ahead of [0, APART - 1]) wipedUpTo(whole, end, ahead)
}
function wipedUpTo(whole: Recorder, end: number, ahead: number): void {
  const file = replayed(whole, whole.steps.slice(0, end))
  const tab = tabOn(file)
  const { store } = tab
  while (ahead > 0 && tab.disk.step());
  flushAhead(tab, ahead)
  save(store, "/new", 40)
  save(store, "/new", 41)
  const sure = firstLoose(lastStep(file))
  for (const row of rowsOf(Object.values(Arrives), lastStep(file) - sure)) {
    const left = file.after((step, write) => step < sure || isThere(row[step - sure], write))
    const old = look(storeOn(left), "/old")
    if (old !== 1)
      fails(
        FixedCheck.GONE,
        "a wiped commit comes back",
        `/old = ${old}, the first mount ended before flush ${end}, then came: ${row.join(", ")}`,
      )
  }
}

// ---- A commit whose flush never returned ----

/** By then everything of that commit is on the disk for sure. */
const QUIET_MOST = 2 * APART
/**
 * The Worker ends before the flush of its last commit returns. The next one finds that commit, but a power cut can still
 * take it back until some flushes more have returned. So long the block that it gave up has to stay as it is. It is the
 * first one of the volume, where a mount begins to look for room.
 */
function unflushedCommit(): void {
  const { file, store } = settled()
  const written = file.steps.length
  save(store, "/old", 2)
  for (let quiet = 0; quiet <= QUIET_MOST; quiet++)
    contentsAfter(quiet, replayed(file, file.steps.slice(0, written)))
}
/** So many saves without contents come before the first one with some. The power is cut before that one's flush returns. */
function contentsAfter(quiet: number, file: Recorder): void {
  const store = storeOn(file)
  for (let i = 0; i < quiet; i++) make(store, [`/empty${i}`])
  save(store, "/new", 30)
  const last = lastStep(file) - 1
  const sure = firstLoose(last)
  for (const row of rowsOf([true, false], last + 1 - sure)) {
    const left = file.after((step) => step < sure || row[step - sure] === true)
    const old = look(storeOn(left), "/old")
    if (old !== 1 && old !== 2)
      fails(
        FixedCheck.SAVED,
        "a saved file cannot be read",
        `/old = ${old}, after ${quiet} saves without contents, of the last flushes came: ${row.join(", ")}`,
      )
  }
}

// ---- A tree that is written once more ----

const Part = { NOTHING: "nothing", TREE: "the tree", ALL: "all" } as const
type Part = (typeof Part)[keyof typeof Part]
/**
 * The contents of a saved commit are missing, so a mount begins a new tree, with its own log. At the next power cut a node of
 * that tree is missing, so the mount after it goes back to the old tree and writes the same new one to the same blocks. If
 * that arrives, and its root record does not, the older record must not lead to the log of the first one again.
 */
function treeWrittenTwice(): void {
  const { file: start, tree } = withoutTree(Gap.CONTENTS)
  const file = new Recorder(start)
  const store = storeOn(file)
  const old = look(store, "/old")
  save(store, "/new", 30)
  const isPart = (part: Part | undefined, { at }: Write): boolean =>
    part === Part.ALL || (part === Part.TREE && at === tree)
  for (let end = 0; end < file.steps.length; end++) {
    const sure = firstLoose(end)
    for (const row of rowsOf(Object.values(Part), end + 1 - sure)) {
      const left = file.after((step, write) => step < sure || isPart(row[step - sure], write))
      const now = look(storeOn(left), "/old")
      if (now !== old)
        fails(
          FixedCheck.GONE,
          "commits that a mount left out come back",
          `/old = ${now} and was ${old}, after flush ${end} came: ${row.join(", ")}`,
        )
    }
  }
}

// ---- A new volume that has lost everything ----

/**
 * The first power cut leaves only contents of a new volume. The second one takes the contents of its next commit, so the
 * mount after it leaves that out. The third one leaves only the log of the last flushes.
 */
function lostBeginning(): void {
  const first = new Recorder()
  save(storeOn(first), "/first", 1)
  const second = new Recorder(first.after((_, write) => isContents(write)))
  save(storeOn(second), "/left-out", 2)
  const third = new Recorder(second.after((_, write) => !isContents(write)))
  const store = storeOn(third)
  const before = look(store, "/left-out")
  if (before !== -Errno.NOENT)
    fails(FixedCheck.GONE, "a commit without contents counts", `${before}`)
  save(store, "/last", 3)
  const sure = lastStep(third) - 1 - APART
  const left = third.after((step, write) => step <= sure || isLog(write))
  const now = look(storeOn(left), "/left-out")
  if (now !== -Errno.NOENT)
    fails(FixedCheck.GONE, "a left-out commit comes back", `it reads ${now}`)
}

// ---- A first save of some megabytes, of which only the end is left ----

const SMALL: StoreSizes = { inodes: 64, dentries: 128, handles: 8, pages: 128 }
interface FirstSave {
  readonly sizes: StoreSizes
  readonly pages: number
  readonly names: number
  /** The browser gives the file no more than that. */
  readonly segments: number
}
/** A new file is so much longer than most first saves need that its last segments stay empty. */
const WITH_ROOM: FirstSave = {
  sizes: { ...SMALL, pages: 1024 },
  pages: 600,
  names: 0,
  segments: Infinity,
}
/** The log of this one goes on to the end of the file. */
const TO_THE_END: FirstSave = {
  sizes: { ...SMALL, inodes: 12_000, dentries: 24_000 },
  pages: 100,
  names: 4_700,
  segments: 5,
}
/**
 * The first power cut takes both root records and all but one write, or all but the last page of one. From then on every mount
 * has to tell the page of it.
 */
function bigFirstSave(): void {
  lostFirstSave(WITH_ROOM)
  const file = lostFirstSave(TO_THE_END)
  if (!file.steps.flat().some((write) => write.at >= file.getSize() - SEGMENT))
    throw new Error("the last segment is empty")
}
function lostFirstSave({ sizes, pages, names, segments }: FirstSave): Recorder {
  const whole = new Recorder()
  whole.limit = segments * SEGMENT
  const { store } = tabOn(whole, sizes)
  const isWritten = new Told().put(store, "/first", 1, pages)
  make(store, longNames(names))
  if (!isWritten || store.sync() !== 0) throw new Error("the first save fails")
  if (isTold(tabOn(whole.after(() => false))))
    fails(FixedCheck.TOLD, "the page hears of a loss, and nothing was there")
  for (const write of whole.steps.flat().filter((one) => !isRoot(one)))
    for (const only of [write, lastPageOf(write)]) {
      const left = new MemoryFile()
      left.truncate(whole.getSize())
      left.write(only.bytes, only)
      left.flush()
      goOnWithout(new Recorder(left), only.at)
    }
  return whole
}
const lastPageOf = ({ at, bytes }: Write): Write => ({
  at: at + bytes.length - PAGE,
  bytes: bytes.subarray(-PAGE),
})
/** Save something else, and cut the power again. */
function goOnWithout(file: Recorder, only: number): void {
  const told = new Told()
  const { store } = tabOn(file)
  if (!told.put(store, "/next", 2, 1) || store.sync() !== 0) throw new Error("not saved")
  told.saved(lastStep(file))
  cutPower(file, SMALL, told, {
    from: 0,
    look: (tab, when) => {
      if (!isTold(tab))
        fails(FixedCheck.TOLD, "a lost first save is not told", `only ${only} is left, ${when}`)
    },
  })
}

// ---- A commit that is longer than a segment of the log ----

const MANY: StoreSizes = { inodes: 40_000, dentries: 80_000, handles: 8, pages: 128 }
const LONG_NAME = "n".repeat(200)
const longNames = (count: number): readonly string[] =>
  Array.from({ length: count }, (_, i) => `/${LONG_NAME}${i}`)
/** With names this long, that is more than 1 MiB of log. */
const [BIG, BIG_AGAIN] = [9_000, 8_900] as const
/** Small commits before the big one, and after it: as many as can be there without it. */
const [BEFORE, AFTER] = [9, 3] as const
/** Without a new tree, whose own log would begin elsewhere. */
function withoutTrees(file: MemoryFile): Mounted {
  const tab = tabOn(file, MANY)
  tab.disk.checkpointAt = Infinity
  return tab
}
function make(store: SearchStore, names: readonly string[]): void {
  for (const name of names) {
    const h = store.open(name, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
    if (h < 0) throw new Error(`${name}: ${h}`)
    store.close(h)
  }
  const errno = store.sync()
  if (errno !== 0) throw new Error(`not saved: ${errno}`)
}
const isTold = ({ store }: Mounted): boolean => lostSince(store.w) !== undefined
/**
 * Only such a commit itself says where the log goes on after it. The power is cut as late as its flush can still be missing, and
 * all flushes after that one are there. Then the same is done again and saved, and the volume is opened once more, without a power cut. If
 * there was a commit that the second mount could not find, the third one finds it, and says that something is missing.
 */
function bigCommit(): void {
  const file = new Recorder()
  const { store } = withoutTrees(file)
  const before = Array.from({ length: BEFORE }, (_, i) => `/before${i}`)
  for (const name of before) make(store, [name])
  const from = lastStep(file)
  make(store, longNames(BIG))
  const to = lastStep(file)
  for (let i = 0; i < AFTER; i++) make(store, [`/after${i}`])

  const last = replayed(file, file.steps.slice(0, from + APART + 1))
  const left = new Recorder(last.after((step) => step < from || step >= to))
  const second = withoutTrees(left)
  const again = longNames(BIG_AGAIN)
  make(second.store, again)
  const third = withoutTrees(left)
  const lost = before.concat(again).filter((name) => look(third.store, name) < 0)
  if (lost.length > 0)
    fails(FixedCheck.SAVED, "a saved file is gone", `${lost.length} files, the first is ${lost[0]}`)
  if (isTold(third)) fails(FixedCheck.TOLD, "the page hears of a loss, though nothing is missing")
}

// ---- A tab that only looks ----

/**
 * After two such power cuts a tab has opened the volume and saved nothing yet. Another one opens it too, only looks, and is
 * left. A page that is left saves, although it has nothing to save. The first tab has to be able to go on.
 */
function onlyLooks(): void {
  const file = new Recorder(withoutTree(Gap.COMMIT).file)
  const waits = tabOn(file)
  const looks = tabOn(file)
  look(looks.store, "/old")
  looks.disk.save()
  if (!waits.disk.isStillMine()) fails(FixedCheck.LOOKS, "a tab that only looked takes the volume")
}

// ---- A sync whose mark is refused ----

/** The disk Worker tries again by itself, once or some times. */
const REFUSALS = [1, 3] as const
/** When the sync is answered: while the disk refuses, or once it takes everything again. */
const Answered = { AT_ONCE: "at once", LATER: "later" } as const
type Answered = (typeof Answered)[keyof typeof Answered]
/**
 * All of a tab's commit arrives, but its file ends before the tab knows. Another tab finds the commit, and its sync is
 * saved only once that tab has written a root record of its own. Otherwise the first one comes back and writes over it.
 */
function syncWithoutRoom(): void {
  for (const refusals of REFUSALS)
    for (const told of Object.values(Answered)) refusedMark(refusals, told)
}
function refusedMark(refusals: number, told: Answered): void {
  const medium = new MemoryFile()
  const file = new RefusingFile(medium)
  const first = tabOn(file)
  save(first.store, "/old", 1)
  write(first.store, "/new", 2)
  file.endsAfterLog = true
  first.disk.save()
  if (!file.isLost) throw new Error("the first tab writes no commit")
  file.isLost = false

  const refusing = new RefusingFile(medium)
  const second = tabOn(refusing)
  second.disk.save()
  const ticket = second.store.askSync()
  refusing.isRefusing = true
  for (let i = 0; i < refusals; i++) second.disk.save(i === 0)
  if (told === Answered.AT_ONCE) second.disk.answer(ticket)
  refusing.isRefusing = false
  second.disk.save()
  if (told === Answered.LATER) second.disk.answer(ticket)
  const errno = second.store.saved(ticket)
  const detail = `it hears ${errno}, ${told}, after ${refusals} refusals`
  if (told === Answered.LATER && errno !== 0)
    fails(FixedCheck.SAVED, "a sync fails although there is room again", detail)
  if (told === Answered.AT_ONCE && errno === 0)
    fails(FixedCheck.SAVED, "a sync does not hear that the disk refuses", detail)
  if (errno === 0 && first.disk.isStillMine())
    fails(FixedCheck.SAVED, "a sync is called saved without a mark", detail)
}

interface FixedHistory {
  readonly checks: readonly string[]
  run(referee: Referee): void | Promise<void>
}
const SEARCHES: Readonly<Record<FixedSearch, FixedHistory>> = {
  [FixedSearch.LAST_GROUP]: { checks: [FixedCheck.SAVED], run: lastGroup },
  [FixedSearch.LAST_NUMBER]: { checks: [FixedCheck.ROOM], run: lastNumber },
  [FixedSearch.WIPED_COMMIT]: { checks: [FixedCheck.GONE], run: wipedCommit },
  [FixedSearch.UNFLUSHED_COMMIT]: { checks: [FixedCheck.SAVED], run: unflushedCommit },
  [FixedSearch.TREE_WRITTEN_TWICE]: { checks: [FixedCheck.GONE], run: treeWrittenTwice },
  [FixedSearch.LOST_BEGINNING]: { checks: [FixedCheck.GONE], run: lostBeginning },
  [FixedSearch.BIG_COMMIT]: { checks: [FixedCheck.SAVED, FixedCheck.TOLD], run: bigCommit },
  [FixedSearch.ONLY_LOOKS]: { checks: [FixedCheck.LOOKS], run: onlyLooks },
  [FixedSearch.SYNC_WITHOUT_ROOM]: { checks: [FixedCheck.SAVED], run: syncWithoutRoom },
  [FixedSearch.BIG_FIRST_SAVE]: {
    checks: [FixedCheck.SAVED, FixedCheck.TOLD],
    run: bigFirstSave,
  },
  [FixedSearch.YOUNG_FIRST_RECORD]: { checks: [FixedCheck.SAVED], run: youngFirstRecord },
  [FixedSearch.TORN_MARK]: { checks: [FixedCheck.SAVED], run: tornMark },
  [FixedSearch.DISMISSED_LOSS]: { checks: [FixedCheck.SAVED], run: dismissedLoss },
  [FixedSearch.FLUSHES_AHEAD]: { checks: [FixedCheck.SAVED], run: flushesAhead },
  [FixedSearch.AHEAD_WITHOUT_MARK]: {
    checks: [FixedCheck.LOOKS, FixedCheck.SOON],
    run: aheadWithoutMark,
  },
  [FixedSearch.TWO_TORN_RECORDS]: { checks: [FixedCheck.SAVED], run: twoTornRecords },
  [FixedSearch.CHANGE_DURING_SYNC]: {
    checks: [FixedCheck.SAVED, FixedCheck.ROOM],
    run: changeDuringSync,
  },
  [FixedSearch.LAST_SAVE_WITHOUT_ROOM]: {
    checks: [FixedCheck.SAVED, FixedCheck.ROOM],
    run: lastSaveWithoutRoom,
  },
  [FixedSearch.ROOM_AFTER_DELETION]: {
    checks: [FixedCheck.SAVED, FixedCheck.SOON],
    run: roomAfterDeletion,
  },
  [FixedSearch.IDLE_FLUSHES]: {
    checks: [FixedCheck.SAVED, FixedCheck.ROOM, FixedCheck.SOON],
    run: idleFlushes,
  },
  [FixedSearch.ONE_MORE_TREE]: { checks: [FixedCheck.SAVED, FixedCheck.ROOM], run: oneMoreTree },
  [FixedSearch.PAGE_WITHOUT_TIME]: {
    checks: [FixedCheck.SAVED, FixedCheck.ROOM, FixedCheck.SOON, FixedCheck.TRUST],
    run: pageWithoutTime,
  },
}
export function play({ search }: FixedInput, referee: Referee): Promise<Finding | undefined> {
  const { checks, run } = SEARCHES[search]
  return findingOf(async () => {
    await run(referee)
    for (const check of checks) referee.checked(check)
  })
}
