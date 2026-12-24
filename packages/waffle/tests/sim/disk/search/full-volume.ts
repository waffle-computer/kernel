import {
  DiskHold,
  FileState,
  Head,
  OpenFlag,
  PAGE,
  ROOT_INO,
  type SharedStore,
  StoreErrno as Errno,
  type StoreSizes,
} from "../../../kernel/core.ts"
import { fileState, letGo, takeBack } from "../../../../store/disk/disk-hold.ts"
import { SEGMENT, SEGMENT_BLOCKS } from "../../../../store/disk/space.ts"
import type { MemoryFile } from "../../../store/memory-file.ts"
import { isLog, Recorder } from "../../../store/recorder.ts"
import { FixedCheck } from "./checks.ts"
import { live, synced } from "./day.ts"
import type { Mounted } from "./mounted.ts"
import { firstLoose, lastStep, look, put, remove, rowsOf, settled, tabOn } from "./recorded.ts"
import { fails } from "./referee.ts"
import { RefusingFile } from "./refusing-file.ts"

/** Histories on a volume that has little room left, or none. */

const SIZES: StoreSizes = { inodes: 256, dentries: 512, handles: 8, pages: 256 }
/** Files that a volume is filled with. Each has its number, from 1 on, in every byte. */
const FILE_PAGES = 64
const FULL_MIB = 12
const old = (value: number): string => `/old${value}`

/** What fills each file, or the error. More than one answer is right for a file that the last flushes have changed. */
type Allowed = ReadonlyMap<string, readonly number[]>
const { NOENT, NOSPC, IO } = Errno

/** What a mount finds. */
function opened(file: MemoryFile, when: string, sizes = SIZES): Mounted {
  try {
    return tabOn(file, sizes)
  } catch (error) {
    return fails(FixedCheck.SAVED, "a full volume does not open", `${when}: ${String(error)}`)
  }
}
function compare(store: SharedStore, allowed: Allowed, when: string): void {
  for (const [path, values] of allowed) {
    const found = look(store, path, FILE_PAGES)
    if (!values.includes(found))
      fails(FixedCheck.SAVED, "a full volume shows what it must not", `${path} = ${found}, ${when}`)
  }
}
/** Cut the power after each flush from the `from`th on, with every choice of the last ones missing. */
function cutPower(
  file: Recorder,
  from: number,
  judge: (left: MemoryFile, when: string) => void,
): void {
  for (let end = from; end <= lastStep(file); end++) {
    const sure = firstLoose(end)
    for (const row of rowsOf([true, false], end + 1 - sure)) {
      const left = file.after((step) => step < sure || row[step - sure] === true)
      judge(left, `after flush ${end}, of the last ones came: ${row.join(", ")}`)
    }
  }
}

/** Write files until nothing more is taken, and answer how many there are. */
function fill(file: MemoryFile): number {
  file.limit = FULL_MIB * SEGMENT
  const { store } = tabOn(file, SIZES)
  let made = 0
  while (put(store, old(made + 1), made + 1, FILE_PAGES) === 0) made++
  remove(store, old(made + 1))
  const errno = store.sync()
  if (errno !== 0) throw new Error(`a full volume is not saved: ${errno}`)
  return made
}
/** The same volume with nothing left to lose, to go on from. */
function goOnFrom(file: MemoryFile): Recorder {
  const next = new Recorder(file)
  next.limit = file.limit
  return next
}
const numbers = (count: number): readonly number[] => Array.from({ length: count }, (_, i) => i + 1)

// ---- A change while the sync of another program leads away from a gap ----

/** The log of the third deletion is missing, so a mount shows the volume as it was after two of them. */
const DELETED = 4
const MISSING = 3
/** Another program deletes this one meanwhile. */
const MEANWHILE = 8

interface Start {
  readonly file: MemoryFile
  /** What a mount of it shows. */
  readonly shows: Allowed
}
function fullWithGap(): Start {
  const file = new Recorder()
  const made = fill(file)
  const { store } = tabOn(file, SIZES)
  let missing = 0
  for (let i = 1; i <= DELETED; i++) {
    if (i === MISSING) missing = lastStep(file)
    remove(store, old(i))
    if (store.sync() !== 0) throw new Error("a deletion is not saved")
  }
  const left = file.after((step, write) => step !== missing || !isLog(write))
  left.limit = file.limit
  const mount = tabOn(left, SIZES)
  if (!mount.disk.volume.hasGap || mount.store.w[Head.FULL] !== NOSPC)
    throw new Error("no gap, or not full")
  const shows = new Map(numbers(made).map((i) => [old(i), [look(mount.store, old(i), FILE_PAGES)]]))
  return { file: left, shows }
}
/**
 * The sync of one program flushes some times before the log goes on behind the gap. Another program deletes a file during one
 * of these flushes, whichever it is, and its own sync is answered. After that the file is gone.
 */
export function changeDuringSync(): void {
  const start = fullWithGap()
  let moment = 1
  while (deletedAt(moment, start)) moment++
  if (moment === 1) throw new Error("a sync after a gap does not flush")
}
/** False when the first sync flushes less often than that. */
function deletedAt(moment: number, start: Start): boolean {
  const file = goOnFrom(start.file)
  const { store } = tabOn(file, SIZES)
  let flushes = 0
  file.flush = () => {
    Recorder.prototype.flush.call(file)
    if (++flushes === moment) remove(store, old(MEANWHILE))
  }
  store.sync()
  if (flushes < moment) return false
  const errno = store.sync()
  if (errno !== 0) fails(FixedCheck.SAVED, "a deletion on a full volume is not saved", `${errno}`)
  const when = `deleted during flush ${moment} of a sync`
  const after = new Map(start.shows).set(old(MEANWHILE), [-NOENT])
  compare(opened(file, when).store, after, when)
  const either = new Map(start.shows).set(old(MEANWHILE), [-NOENT, MEANWHILE])
  cutPower(file, lastStep(file), (left, cut) =>
    compare(opened(left, `${when}, ${cut}`).store, either, `${when}, ${cut}`),
  )
  return true
}

// ---- A last save that leaves less room than programs could fill ----

/** The contents of four segments fit into memory, so one save can take much more than what is always kept free. */
const WIDE: StoreSizes = { ...SIZES, pages: 1024 }
const LAST_MIB = 16
const SMALL_PAGES = 40
const small = (i: number): string => `/small${i}`
/** These are deleted once the file is back. */
const AFTERWARDS = 16

/** Just what fits into memory still finds room in it, and it may not grow. */
function nearlyFull(): MemoryFile {
  const file = new Recorder()
  file.limit = LAST_MIB * SEGMENT
  const { store, disk } = tabOn(file, WIDE)
  for (let i = 0; file.getSize() < file.limit || disk.space.free > WIDE.pages + SMALL_PAGES; i++)
    if (put(store, small(i), 1, SMALL_PAGES) || store.sync()) throw new Error("full too early")
  return file
}
/** Another program goes on during the last flush, or while the file is closed. */
const Then = { LAST_FLUSH: "during the last flush", CLOSED: "while the file is closed" } as const
type Then = (typeof Then)[keyof typeof Then]

/**
 * A page that is hidden saves a last time, and its file is closed. The file does not grow in that save. Whatever programs
 * write then, once the file is back files can be deleted, and that is saved.
 */
export async function lastSaveWithoutRoom(): Promise<void> {
  for (const then of Object.values(Then)) await deletedAfterLastSave(then)
}
async function deletedAfterLastSave(then: Then): Promise<void> {
  const medium = goOnFrom(nearlyFull())
  const file = new RefusingFile(medium)
  await live(file, WIDE, function* ({ store }) {
    const { w } = store
    const waitFor = function* (state: FileState): Generator<number, void> {
      while (fileState(w) !== state) yield 1
    }
    // The names are in memory after that.
    if (look(store, small(0), SMALL_PAGES) !== 1) throw new Error("the first file is not there")
    letGo(w)
    // Before the disk Worker hears of that, as much as memory takes.
    put(store, "/new", 1, WIDE.pages)
    remove(store, small(AFTERWARDS))
    if (then === Then.LAST_FLUSH)
      file.flushed = () => {
        if (Atomics.load(w, Head.DISK_HOLD) === DiskHold.LET_GO) put(store, "/new", 2, WIDE.pages)
      }
    yield* waitFor(FileState.CLOSED)
    if (then === Then.CLOSED) for (let i = 0; put(store, `/more${i}`, 1, SMALL_PAGES) === 0; i++);
    takeBack(w)
    yield* waitFor(FileState.OPEN)
    for (let i = 0; i < AFTERWARDS; i++) remove(store, small(i))
    const errno = yield* synced(store)
    if (errno !== 0)
      fails(FixedCheck.ROOM, "a deletion cannot be saved", `${errno}, written ${then}`)
  })
  const { store } = opened(medium, `written ${then}`, WIDE)
  for (let i = 0; i <= AFTERWARDS; i++)
    if (look(store, small(i), SMALL_PAGES) !== -NOENT)
      fails(FixedCheck.SAVED, "a deleted file comes back", `${small(i)}, written ${then}`)
}

// ---- A deletion that gives a full disk room ----

/** By then the disk is asked only every half a minute. */
const FULL_FOR_S = 100
const SECOND_MS = 1000
/** Programs have to be quiet for 40 ms before anything is saved without a sync. */
const SOON_MS = 60

/** The disk takes nothing for a long time, then a file is deleted, and there is room. No program asks for a sync. */
export async function roomAfterDeletion(): Promise<void> {
  const { file: medium } = settled()
  const file = new RefusingFile(medium)
  await live(file, SIZES, function* ({ store }) {
    file.isRefusing = true
    put(store, "/new", 30)
    for (let i = 0; i < FULL_FOR_S; i++) yield SECOND_MS
    cutPower(medium, lastStep(medium), (left, when) => {
      const now = tabOn(left).store
      if (look(now, "/old") !== 1) fails(FixedCheck.SAVED, "a full disk loses a saved file", when)
    })
    remove(store, "/old")
    file.isRefusing = false
    yield SOON_MS
    const now = tabOn(medium.crashed(() => false)).store
    const found = look(now, "/new")
    if (found !== 30 || look(now, "/old") !== -NOENT)
      fails(FixedCheck.SOON, "what a full disk did not take still waits", `/new = ${found}`)
  })
}

// ---- Flushes that the disk Worker makes while nobody waits ----

/** The first files stay as they are. The last ones are deleted before the others, so that the volume is not full any more. */
const [STAY, EARLY] = [2, 4] as const
/** New ones go to the first room that is free, which belonged to the files behind those that stay. */
const NEW_FILES = 3
const fresh = (i: number): string => `/fresh${i}`

/**
 * Most files of a nearly full volume are deleted at once. Older commits still name their blocks, so the disk Worker makes
 * the flushes that they wait for by itself. New files go there afterwards, and the power is cut.
 */
export async function idleFlushes(): Promise<void> {
  const full = new Recorder()
  const made = fill(full)
  const medium = goOnFrom(full)
  const file = new RefusingFile(medium)
  const after = new Map(numbers(made).map((i) => [old(i), i <= STAY ? [i] : [-NOENT]]))
  const isEarly = (i: number): boolean => i > made - EARLY
  const before = new Map(numbers(made).map((i) => [old(i), isEarly(i) ? [i, -NOENT] : [i]]))
  let deleted = 0
  await live(file, SIZES, function* ({ store, disk }) {
    for (let i = made; i > STAY; i--) {
      remove(store, old(i))
      if (i === made - EARLY + 1) yield SECOND_MS
    }
    if ((yield* synced(store)) !== 0) throw new Error("a deletion is not saved")
    deleted = lastStep(medium)
    const isShort = disk.volume.held.count > disk.space.unused
    if (!isShort)
      throw new Error(`${disk.volume.held.count} blocks wait, ${disk.space.unused} are free`)
    yield SECOND_MS
    if (lastStep(medium) === deleted)
      fails(FixedCheck.SOON, "the blocks of deleted files wait for a program")
    for (let i = 0; i < NEW_FILES; i++) {
      put(store, fresh(i), made + 1 + i, FILE_PAGES)
      if ((yield* synced(store)) !== 0) throw new Error("a new file is not saved")
    }
  })
  cutPower(medium, deleted, (left, when) => {
    const { store } = opened(left, when)
    const isLost = look(store, old(made - EARLY), FILE_PAGES) !== -NOENT
    compare(store, isLost ? before : after, when)
    for (let i = 0; i < NEW_FILES; i++)
      compare(store, new Map([[fresh(i), [made + 1 + i, -NOENT, -IO]]]), when)
  })
}

// ---- One more tree for the log since the one on its way ----

const MANY: StoreSizes = { inodes: 4096, dentries: 8192, handles: 8, pages: 256 }
const TREE_MIB = 24
const FILES = 1500
/** With names this long, renaming all files makes the log longer by more than a segment. */
const named = (round: number, i: number): string => `/${round}-${i}-`.padEnd(200, "x")
/** After so many saves with a tree each, the names are in one that both root records lead to. */
const TREES = 6
/** Single blocks that are left at the end, beside all that the volume keeps for itself. */
const [LEFT_BEFORE, LEFT_AFTER] = [250, 200] as const

/**
 * A tree is on its way when many files are renamed. It gives back only the log before its own place. On a full volume one
 * more has to give back the rest, or a page is refused although there is room for it.
 */
export function oneMoreTree(): void {
  const file = new Recorder()
  file.limit = TREE_MIB * SEGMENT
  const { store, disk } = tabOn(file, MANY)
  const { space, index } = disk.volume
  /** Blocks for contents, beside four segments, the pages in memory and a new tree with its map. */
  const left = (): number =>
    (space.segments - 4) * SEGMENT_BLOCKS - space.contents - MANY.pages - index.tree.nodes - 8
  const isSaved = (): boolean => store.sync() === 0
  for (let i = 0; i < FILES; i++) put(store, named(0, i), 0, 0)
  if (!isSaved()) throw new Error("the names are not saved")
  const big = store.open(ROOT_INO, "/big", OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  let pages = 0
  const add = (count: number): boolean => {
    const bytes = new Uint8Array(count * PAGE).fill(1)
    const wrote = store.write(big, bytes, pages * PAGE)
    pages += count
    return wrote === bytes.length && isSaved()
  }
  disk.checkpointAt = 0
  for (let i = 0; i < TREES; i++) {
    while (disk.step());
    add(1)
  }
  disk.checkpointAt = Infinity
  while (space.segments < TREE_MIB || left() > LEFT_BEFORE)
    if (!add(32)) throw new Error("full too early")
  disk.checkpointAt = 0
  disk.step()
  disk.checkpointAt = Infinity
  for (let i = 0; i < FILES; i++) store.rename(ROOT_INO, named(0, i), ROOT_INO, named(1, i))
  if (!isSaved() || left() < LEFT_AFTER) throw new Error("no room is left")
  if (!add(1)) fails(FixedCheck.ROOM, "a page is refused although there is room")
}
